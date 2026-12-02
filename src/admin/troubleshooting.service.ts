import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';
import { SessionService } from '../auth/services/session.service.js';
import { hashPhoneForLookup, maskPhone } from '../auth/permissions.js';
import { RemoteConfigService } from '../remote-config/remote-config.service.js';
import { AuditService } from './audit.service.js';
import { IntegrationsHealthService } from './integrations-health.service.js';
import { MuxService } from '../mux/mux.service.js';
import { ZoomService } from '../zoom/zoom.service.js';
import { FirebaseAdminService } from '../notifications/firebase-admin.service.js';
import { inspectRazorpayConfiguration } from '../payments/razorpay-config.js';
import { inspectDistributionConfiguration } from '../payments/distribution-config.js';
import type { ExecuteRepairActionDto, PreviewRepairActionDto } from './admin.dto.js';

export interface RepairActionDefinition {
  key: string;
  title: string;
  explanation: string;
  requiresTargetId: boolean;
  requiresIncidentSelection?: boolean;
  targetLabel?: string;
  requiresConfirmation: boolean;
  rollbackSupported: boolean;
}

export const REPAIR_ACTION_CATALOG: RepairActionDefinition[] = [
  {
    key: 'refresh_catalogue_cache',
    title: 'Refresh Server Catalogue & Config Cache',
    explanation: 'Clears in-memory remote configuration and catalogue caches so fresh database state is served immediately.',
    requiresTargetId: false,
    requiresConfirmation: false,
    rollbackSupported: false,
  },
  {
    key: 'invalidate_app_config_cache',
    title: 'Invalidate Stale Application Configuration',
    explanation: 'Forces immediate reload of published remote configuration and feature flags on next API request.',
    requiresTargetId: false,
    requiresConfirmation: false,
    rollbackSupported: false,
  },
  {
    key: 'retry_failed_background_jobs',
    title: 'Retry Eligible Failed Background Operations',
    explanation: 'Finds failed background job events with fewer than 5 retries and transitions them for retry processing.',
    requiresTargetId: false,
    requiresConfirmation: true,
    rollbackSupported: false,
  },
  {
    key: 'reconcile_verified_enrollments',
    title: 'Reconcile Verified Course Enrollments',
    explanation: 'Grants missing ACTIVE course enrollments only for orders with server-verified CAPTURED payment status.',
    requiresTargetId: false,
    requiresConfirmation: true,
    rollbackSupported: true,
  },
  {
    key: 'expire_stale_booking_reservations',
    title: 'Expire Stale Unpaid Booking Reservations',
    explanation: 'Marks expired PENDING_PAYMENT bookings as EXPIRED and cancels their pending reminders to release calendar slots.',
    requiresTargetId: false,
    requiresConfirmation: true,
    rollbackSupported: true,
  },
  {
    key: 'revoke_user_sessions',
    title: 'Revoke Selected User Sessions',
    explanation: 'Revokes all active sessions for a specific user ID to recover from invalid or compromised session state.',
    requiresTargetId: true,
    targetLabel: 'Target User UUID',
    requiresConfirmation: true,
    rollbackSupported: false,
  },
  {
    key: 'revalidate_course_publication',
    title: 'Revalidate Course Duration & Publication Consistency',
    explanation: 'Recalculates course duration from non-archived lessons and unpublishes courses that have zero published lessons.',
    requiresTargetId: true,
    targetLabel: 'Target Course UUID',
    requiresConfirmation: true,
    rollbackSupported: true,
  },
  {
    key: 'restore_previous_remote_config',
    title: 'Restore Previous Remote Configuration',
    explanation: 'Restores the most recent archived remote configuration version as the active published configuration.',
    requiresTargetId: false,
    requiresConfirmation: true,
    rollbackSupported: true,
  },
  {
    key: 'refresh_mux_video_status',
    title: 'Refresh Video Processing Status',
    explanation: 'Queries the video streaming service for the latest upload or processing status of a lesson and synchronizes database state.',
    requiresTargetId: true,
    targetLabel: 'Target Lesson UUID',
    requiresConfirmation: false,
    rollbackSupported: false,
  },
  {
    key: 'reconcile_mux_asset_metadata',
    title: 'Reconcile Video Asset Metadata',
    explanation: 'Synchronizes duration, signed playback ID, and protection policy metadata for a lesson video.',
    requiresTargetId: true,
    targetLabel: 'Target Lesson UUID',
    requiresConfirmation: false,
    rollbackSupported: false,
  },
  {
    key: 'recheck_mux_playback_availability',
    title: 'Recheck Video Playback Availability',
    explanation: 'Verifies whether a lesson has a ready video with a valid protected playback policy and active access token.',
    requiresTargetId: true,
    targetLabel: 'Target Lesson UUID',
    requiresConfirmation: false,
    rollbackSupported: false,
  },
  {
    key: 'retry_failed_mux_sync',
    title: 'Retry Pending or Failed Video Sync',
    explanation: 'Re-polls the video streaming service for up to 20 lessons stuck in UPLOADING, PROCESSING, or FAILED states.',
    requiresTargetId: false,
    requiresConfirmation: true,
    rollbackSupported: false,
  },
  {
    key: 'resolve_acknowledged_incidents',
    title: 'Resolve Selected Error Incidents',
    explanation: 'Requires explicitly selected incident IDs and an audit reason to record manual acknowledgment or verified technical recovery while preserving all historical and unselected open failures.',
    requiresTargetId: false,
    requiresIncidentSelection: true,
    requiresConfirmation: true,
    rollbackSupported: false,
  },
];

@Injectable()
export class TroubleshootingService {
  private readonly startedAt = Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly integrations: IntegrationsHealthService,
    private readonly sessions: SessionService,
    private readonly remoteConfig: RemoteConfigService,
    private readonly audit: AuditService,
    private readonly mux: MuxService,
    private readonly zoom: ZoomService,
    private readonly firebaseAdmin: FirebaseAdminService,
  ) {}

  async getSystemDiagnostics() {
    const dbStart = performance.now();
    const dbUp = await this.prisma.isAvailable();
    const dbLatencyMs = Math.round(performance.now() - dbStart);
    const nowMs = Date.now();
    const activeWindowMs = 24 * 60 * 60 * 1000;
    const activeCutoff = new Date(nowMs - activeWindowMs);
    const openCategories = ['API_ERROR', 'BACKGROUND_JOB', 'INTEGRATION'] as const;

    const [
      recentErrors,
      openApiIncidents,
      failedBackgroundJobs,
      recentErrorsCount,
      activeRecentCount,
      unresolvedHistoricalCount,
      totalOpenIncidents,
      resolvedHistoricalCount,
      manualAcknowledgmentCount,
      verifiedRecoveryCount,
      failedBackgroundCount,
      recentOperations,
    ] = await Promise.all([
      this.prisma.systemOperationEvent.findMany({
        where: { category: 'API_ERROR' },
        orderBy: { createdAt: 'desc' },
        take: 40,
      }),
      this.prisma.systemOperationEvent.findMany({
        where: {
          category: { in: [...openCategories] },
          status: { in: ['FAILED', 'RETRYING'] },
        },
        orderBy: { createdAt: 'desc' },
        take: 40,
      }),
      this.prisma.systemOperationEvent.findMany({
        where: { category: 'BACKGROUND_JOB', status: { in: ['FAILED', 'RETRYING'] } },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      this.prisma.systemOperationEvent.count({
        where: {
          category: { in: [...openCategories] },
          createdAt: { gte: activeCutoff },
        },
      }),
      this.prisma.systemOperationEvent.count({
        where: {
          category: { in: [...openCategories] },
          status: { in: ['FAILED', 'RETRYING'] },
          createdAt: { gte: activeCutoff },
        },
      }),
      this.prisma.systemOperationEvent.count({
        where: {
          category: { in: [...openCategories] },
          status: { in: ['FAILED', 'RETRYING'] },
          createdAt: { lt: activeCutoff },
        },
      }),
      this.prisma.systemOperationEvent.count({
        where: {
          category: { in: [...openCategories] },
          status: { in: ['FAILED', 'RETRYING'] },
        },
      }),
      this.prisma.systemOperationEvent.count({
        where: { status: 'RESOLVED' },
      }),
      this.prisma.systemOperationEvent.count({
        where: {
          status: 'RESOLVED',
          metadata: { path: ['resolutionType'], equals: 'MANUAL_ACKNOWLEDGMENT' },
        },
      }),
      this.prisma.systemOperationEvent.count({
        where: {
          status: 'RESOLVED',
          metadata: { path: ['resolutionType'], equals: 'VERIFIED_TECHNICAL_RECOVERY' },
        },
      }),
      this.prisma.systemOperationEvent.count({
        where: { category: 'BACKGROUND_JOB', status: { in: ['FAILED', 'RETRYING'] } },
      }),
      this.prisma.troubleshootingOperation.findMany({
        orderBy: { createdAt: 'desc' },
        take: 20,
        include: { actor: { select: { id: true, profile: { select: { name: true } } } } },
      }),
    ]);

    const annotateEvent = <
      T extends {
        id: string;
        category: string;
        operationName: string;
        status: string;
        sanitizedMessage: string;
        metadata: unknown;
        requestId: string | null;
        resolvedAt: Date | null;
        createdAt: Date;
      },
    >(
      event: T,
    ) => {
      const ageMs = Math.max(0, nowMs - event.createdAt.getTime());
      const ageHours = Math.round((ageMs / 3_600_000) * 10) / 10;
      const isOpen = event.status === 'FAILED' || event.status === 'RETRYING';
      const isRecent = event.createdAt >= activeCutoff;
      const lifecycle = !isOpen
        ? 'RESOLVED_HISTORICAL'
        : isRecent
          ? 'ACTIVE_INCIDENT'
          : 'HISTORICAL_UNRESOLVED';
      const metaObj =
        event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
          ? (event.metadata as Record<string, unknown>)
          : null;
      const resolutionType =
        typeof metaObj?.['resolutionType'] === 'string' ? metaObj['resolutionType'] : null;
      const resolutionReason =
        typeof metaObj?.['resolutionReason'] === 'string' ? metaObj['resolutionReason'] : null;
      return {
        ...event,
        lifecycle,
        isHistorical: !isRecent || !isOpen,
        ageHours,
        resolutionType,
        resolutionReason,
      };
    };

    const annotatedOpenIncidents = openApiIncidents.map(annotateEvent);
    const annotatedHistoricalErrors = recentErrors.map(annotateEvent);

    return {
      backend: {
        status: 'Healthy' as const,
        environment: this.config.get<string>('NODE_ENV') ?? 'development',
        appVersion: this.config.get<string>('APP_VERSION') ?? '0.1.0',
        uptimeSeconds: Math.floor((nowMs - this.startedAt) / 1000),
      },
      database: {
        status: dbUp ? ('Healthy' as const) : ('Unavailable' as const),
        latencyMs: dbLatencyMs,
      },
      integrations: this.integrations.getIntegrationsHealth(),
      activeIncidents: annotatedOpenIncidents,
      historicalErrors: annotatedHistoricalErrors,
      errorSummary: {
        recentErrorsCount,
        activeRecentCount,
        unresolvedHistoricalCount,
        confirmedOngoingCount: totalOpenIncidents,
        resolvedHistoricalCount,
        manualAcknowledgmentCount,
        verifiedRecoveryCount,
        totalOpenIncidents,
        failedBackgroundCount,
        windowHours: 24,
        displayLimits: {
          activeIncidentsLimit: 40,
          historicalErrorsLimit: 40,
          backgroundJobsLimit: 20,
          activeTruncated: totalOpenIncidents > annotatedOpenIncidents.length,
        },
      },
      recentApiErrors: annotatedHistoricalErrors,
      failedBackgroundOperations: failedBackgroundJobs,
      recentRepairOperations: recentOperations.map((op) => ({
        id: op.id,
        actionKey: op.actionKey,
        targetType: op.targetType,
        targetId: op.targetId,
        status: op.status,
        executionResult: op.executionResult,
        canRollback: Boolean(op.rollbackData) && !op.rolledBackAt,
        rolledBackAt: op.rolledBackAt,
        actorName: op.actor?.profile?.name ?? 'Admin',
        createdAt: op.createdAt,
      })),
    };
  }

  async diagnoseUser(userIdOrQuery: string) {
    const trimmed = userIdOrQuery.trim();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
    const now = new Date();

    const user = await this.prisma.user.findFirst({
      where: isUuid
        ? { id: trimmed }
        : {
            OR: [
              { phone: { contains: trimmed, mode: 'insensitive' } },
              { profile: { is: { name: { contains: trimmed, mode: 'insensitive' } } } },
            ],
          },
      include: {
        profile: true,
        sessions: {
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: { id: true, createdAt: true, expiresAt: true, revokedAt: true, revokedReason: true },
        },
        enrollments: {
          include: { course: { select: { id: true, title: true, publicationStatus: true } } },
        },
        paymentOrders: {
          where: { purpose: 'COURSE', status: 'CAPTURED' },
          select: { id: true, courseId: true, status: true, verifiedAt: true },
        },
      },
    });

    if (!user) throw new NotFoundException('Matching user not found');

    const phoneHash = hashPhoneForLookup(user.phone);
    const [failures, latestOtp, hourlyOtpCount] = await Promise.all([
      this.prisma.authFailureLog.findMany({
        where: { OR: [{ userId: user.id }, { phoneHash }] },
        orderBy: { createdAt: 'desc' },
        take: 15,
      }),
      this.prisma.otpChallenge.findFirst({
        where: { phone: user.phone },
        orderBy: { createdAt: 'desc' },
        select: { resendAt: true, expiresAt: true, attempts: true, maxAttempts: true, consumedAt: true, createdAt: true },
      }),
      this.prisma.otpChallenge.count({
        where: { phone: user.phone, createdAt: { gt: new Date(now.getTime() - 3600_000) } },
      }),
    ]);

    const activeSessions = user.sessions.filter((s) => !s.revokedAt && s.expiresAt > now);
    const activeEnrolledCourseIds = new Set(
      user.enrollments.filter((e) => e.enrollmentStatus === 'ACTIVE').map((e) => e.courseId),
    );
    const missingCapturedCourses = user.paymentOrders.filter(
      (o) => o.courseId && !activeEnrolledCourseIds.has(o.courseId),
    );

    const issues: string[] = [];
    if (user.status !== 'ACTIVE') {
      issues.push(`Account status is ${user.status}; user cannot sign in or use active sessions.`);
    }
    if (activeSessions.length === 0) {
      issues.push('No active device session; user will be prompted to sign in again.');
    }
    if (latestOtp && latestOtp.resendAt > now) {
      issues.push(`OTP resend cooldown is active until ${latestOtp.resendAt.toISOString()}.`);
    }
    if (hourlyOtpCount >= 5) {
      issues.push('Hourly OTP request limit (5/hour) has been reached.');
    }
    if (missingCapturedCourses.length > 0) {
      issues.push(
        `${missingCapturedCourses.length} captured course payment(s) do not have an active enrollment record; eligible for reconciliation.`,
      );
    }

    return {
      user: {
        id: user.id,
        name: user.profile?.name ?? 'Guest',
        phoneMasked: maskPhone(user.phone),
        role: user.role,
        status: user.status,
        createdAt: user.createdAt,
      },
      sessions: user.sessions,
      activeSessionCount: activeSessions.length,
      otpCooldown: {
        isInCooldown: Boolean(latestOtp && latestOtp.resendAt > now),
        resendAt: latestOtp?.resendAt ?? null,
        hourlyOtpCount,
        hourlyLimit: 5,
      },
      authFailures: failures.map((f) => ({
        id: f.id,
        reason: f.reason,
        phoneMasked: f.phoneMasked,
        createdAt: f.createdAt,
      })),
      enrollments: user.enrollments,
      inconsistentVerifiedCourseOrders: missingCapturedCourses,
      diagnosedIssues: issues,
    };
  }

  async diagnoseCourses() {
    const courses = await this.prisma.course.findMany({
      include: {
        category: { select: { id: true, name: true, isActive: true } },
        lessons: {
          select: {
            id: true,
            title: true,
            description: true,
            durationSeconds: true,
            publicationStatus: true,
            videoProcessingStatus: true,
            muxPlaybackId: true,
          },
        },
      },
    });

    const capturedCourseOrders = await this.prisma.paymentOrder.findMany({
      where: { purpose: 'COURSE', status: 'CAPTURED', verifiedAt: { not: null }, fulfilledAt: { not: null }, courseId: { not: null } },
      select: { id: true, userId: true, courseId: true },
    });
    const enrollments = await this.prisma.enrollment.findMany({
      where: { enrollmentStatus: 'ACTIVE' },
      select: { userId: true, courseId: true },
    });
    const activePairSet = new Set(enrollments.map((e) => `${e.userId}:${e.courseId}`));
    const inconsistentEnrollments = capturedCourseOrders.filter(
      (o) => !activePairSet.has(`${o.userId}:${o.courseId}`),
    );

    const unpublishedCourses = courses
      .filter((c) => c.publicationStatus !== 'PUBLISHED' || !c.category.isActive)
      .map((c) => ({
        id: c.id,
        title: c.title,
        publicationStatus: c.publicationStatus,
        categoryActive: c.category.isActive,
      }));

    const missingLessonMetadata: Array<{ courseId: string; courseTitle: string; lessonId: string; lessonTitle: string; issue: string }> = [];
    const unavailableVideoAssets: Array<{ courseId: string; courseTitle: string; lessonId: string; lessonTitle: string; videoStatus: string }> = [];
    const configurationIssues: Array<{ courseId: string; courseTitle: string; issue: string }> = [];

    for (const c of courses) {
      const publishedLessons = c.lessons.filter((l) => l.publicationStatus === 'PUBLISHED');
      if (c.publicationStatus === 'PUBLISHED' && publishedLessons.length === 0) {
        configurationIssues.push({
          courseId: c.id,
          courseTitle: c.title,
          issue: 'Published course has zero published lessons',
        });
      }
      for (const l of c.lessons) {
        if (!l.description.trim() || l.durationSeconds <= 0) {
          missingLessonMetadata.push({
            courseId: c.id,
            courseTitle: c.title,
            lessonId: l.id,
            lessonTitle: l.title,
            issue: !l.description.trim() ? 'Missing description' : 'Duration is zero',
          });
        }
        if (l.videoProcessingStatus === 'FAILED' || (l.publicationStatus === 'PUBLISHED' && l.videoProcessingStatus === 'NOT_UPLOADED')) {
          unavailableVideoAssets.push({
            courseId: c.id,
            courseTitle: c.title,
            lessonId: l.id,
            lessonTitle: l.title,
            videoStatus: l.videoProcessingStatus,
          });
        }
      }
    }

    return {
      summary: {
        totalCourses: courses.length,
        unpublishedCount: unpublishedCourses.length,
        missingMetadataCount: missingLessonMetadata.length,
        unavailableVideoCount: unavailableVideoAssets.length,
        inconsistentEnrollmentCount: inconsistentEnrollments.length,
        configurationIssueCount: configurationIssues.length,
      },
      unpublishedCourses,
      missingLessonMetadata,
      unavailableVideoAssets,
      inconsistentEnrollments,
      configurationIssues,
    };
  }

  async diagnoseBookings() {
    const now = new Date();
    const [expiredReservations, inconsistentBookings, failedPaymentOrders] = await Promise.all([
      this.prisma.booking.findMany({
        where: { status: 'PENDING_PAYMENT', expiresAt: { lte: now } },
        select: { id: true, startAt: true, expiresAt: true, paymentStatus: true, consultationServiceId: true },
        take: 50,
      }),
      this.prisma.booking.findMany({
        where: {
          OR: [
            { status: 'CONFIRMED', priceMinorSnapshot: { gt: 0 }, paymentStatus: { in: ['PENDING', 'FAILED'] } },
            { status: 'PENDING_PAYMENT', paymentStatus: 'PAID' },
          ],
        },
        select: { id: true, status: true, paymentStatus: true, priceMinorSnapshot: true, startAt: true },
        take: 50,
      }),
      this.prisma.paymentOrder.findMany({
        where: { purpose: 'BOOKING', status: { in: ['FAILED', 'RECONCILIATION_REQUIRED'] } },
        select: { id: true, bookingId: true, status: true, amountMinor: true, createdAt: true },
        take: 50,
      }),
    ]);

    return {
      summary: {
        expiredReservationsCount: expiredReservations.length,
        inconsistentStatusesCount: inconsistentBookings.length,
        failedBookingOperationsCount: failedPaymentOrders.length,
      },
      expiredReservations,
      inconsistentBookings,
      failedPaymentOrders,
    };
  }

  async diagnoseMux() {
    const configuration = this.mux.getConfigInspection();
    const connectivity = await this.mux.checkApiConnectivity();

    const [
      statusCounts,
      failedLessons,
      missingAssets,
      playbackConfigErrors,
      lastSyncedLesson,
      recentWebhooks,
      webhookTotals,
    ] = await Promise.all([
      this.prisma.lesson.groupBy({
        by: ['videoProcessingStatus'],
        where: { publicationStatus: { not: 'ARCHIVED' } },
        _count: { _all: true },
      }),
      this.prisma.lesson.findMany({
        where: { videoProcessingStatus: 'FAILED', publicationStatus: { not: 'ARCHIVED' } },
        select: {
          id: true,
          courseId: true,
          title: true,
          muxUploadId: true,
          muxAssetId: true,
          videoErrorSummary: true,
          videoLastSyncedAt: true,
        },
        orderBy: { updatedAt: 'desc' },
        take: 25,
      }),
      this.prisma.lesson.findMany({
        where: {
          publicationStatus: { not: 'ARCHIVED' },
          OR: [
            { videoProcessingStatus: 'READY', muxAssetId: null },
            { videoProcessingStatus: 'READY', muxPlaybackId: null },
            { videoProcessingStatus: 'READY', mediaProvider: { not: 'mux' } },
          ],
        },
        select: {
          id: true,
          courseId: true,
          title: true,
          mediaProvider: true,
          muxAssetId: true,
          muxPlaybackId: true,
          videoProcessingStatus: true,
        },
        take: 25,
      }),
      this.prisma.lesson.findMany({
        where: {
          publicationStatus: { not: 'ARCHIVED' },
          muxPlaybackId: { not: null },
          muxPlaybackPolicy: { not: 'signed' },
        },
        select: {
          id: true,
          courseId: true,
          title: true,
          muxPlaybackPolicy: true,
        },
        take: 25,
      }),
      this.prisma.lesson.findFirst({
        where: { videoLastSyncedAt: { not: null } },
        orderBy: { videoLastSyncedAt: 'desc' },
        select: { videoLastSyncedAt: true },
      }),
      this.prisma.muxWebhookEvent.findMany({
        orderBy: { processedAt: 'desc' },
        take: 20,
        select: {
          id: true,
          eventId: true,
          eventType: true,
          status: true,
          errorSummary: true,
          processedAt: true,
        },
      }),
      this.prisma.muxWebhookEvent.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);

    const counts: Record<string, number> = {};
    for (const row of statusCounts) {
      counts[row.videoProcessingStatus] = row._count._all;
    }

    const webhookCounts: Record<string, number> = {};
    for (const row of webhookTotals) {
      webhookCounts[row.status] = row._count._all;
    }

    return {
      configuration,
      connectivity,
      summary: {
        uploadingCount: counts['UPLOADING'] ?? 0,
        processingCount: counts['PROCESSING'] ?? 0,
        readyCount: counts['READY'] ?? 0,
        failedCount: counts['FAILED'] ?? 0,
        cancelledCount: counts['CANCELLED'] ?? 0,
        archivedCount: counts['ARCHIVED'] ?? 0,
        missingAssetsCount: missingAssets.length,
        playbackConfigErrorsCount: playbackConfigErrors.length,
        lastSuccessfulSyncAt: lastSyncedLesson?.videoLastSyncedAt?.toISOString() ?? null,
      },
      failedLessons,
      missingAssets,
      playbackConfigErrors,
      webhooks: {
        configured: configuration.webhookSecretConfigured,
        processedCount: webhookCounts['PROCESSED'] ?? 0,
        ignoredCount: webhookCounts['IGNORED'] ?? 0,
        failedCount: webhookCounts['FAILED'] ?? 0,
        recentEvents: recentWebhooks,
      },
    };
  }

  async diagnoseZoom() {
    const configuration = this.zoom.getConfigInspection();
    const connectivity = await this.zoom.checkApiConnectivity();
    const now = new Date();

    const [
      totalSessions,
      linkedSessions,
      syncErrorSessions,
      upcomingUnlinkedSessions,
      recentWebhooks,
      webhookTotals,
    ] = await Promise.all([
      this.prisma.liveSession.count(),
      this.prisma.liveSession.count({ where: { zoomMeetingId: { not: null } } }),
      this.prisma.liveSession.findMany({
        where: { zoomSyncError: { not: null } },
        select: {
          id: true,
          title: true,
          sessionStatus: true,
          zoomMeetingId: true,
          zoomMeetingStatus: true,
          zoomSyncError: true,
          zoomLastSyncedAt: true,
        },
        orderBy: { updatedAt: 'desc' },
        take: 25,
      }),
      this.prisma.liveSession.count({
        where: {
          mediaProvider: 'zoom',
          zoomMeetingId: null,
          sessionStatus: { in: ['SCHEDULED', 'LIVE'] },
          endAt: { gte: now },
        },
      }),
      this.prisma.zoomWebhookEvent.findMany({
        orderBy: [{ receivedAt: 'desc' }, { processedAt: 'desc' }],
        take: 20,
        select: {
          id: true,
          eventId: true,
          eventType: true,
          zoomMeetingId: true,
          status: true,
          attemptCount: true,
          errorSummary: true,
          receivedAt: true,
          processedAt: true,
        },
      }),
      this.prisma.zoomWebhookEvent.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);

    const webhookCounts: Record<string, number> = {};
    for (const row of webhookTotals) {
      webhookCounts[row.status] = row._count._all;
    }

    return {
      configuration,
      connectivity,
      summary: {
        totalSessions,
        linkedSessions,
        syncErrorCount: syncErrorSessions.length,
        upcomingUnlinkedCount: upcomingUnlinkedSessions,
      },
      syncErrorSessions,
      webhooks: {
        configured: configuration.webhookSecretConfigured,
        processedCount: webhookCounts['PROCESSED'] ?? 0,
        ignoredCount: webhookCounts['IGNORED'] ?? 0,
        pendingCount:
          (webhookCounts['PENDING'] ?? 0) +
          (webhookCounts['PROCESSING'] ?? 0) +
          (webhookCounts['RETRY_SCHEDULED'] ?? 0),
        failedCount: webhookCounts['FAILED'] ?? 0,
        recentEvents: recentWebhooks,
      },
    };
  }

  async diagnoseFirebase() {
    const configuration = this.firebaseAdmin.getHealthDiagnostics();
    const [
      activeAndroidDevices,
      activeIosDevices,
      invalidatedDevices,
      jobTotals,
      recentFailedJobs,
      hookTotals,
    ] = await Promise.all([
      this.prisma.notificationDevice.count({
        where: { isActive: true, notificationsEnabled: true, platform: 'ANDROID' },
      }),
      this.prisma.notificationDevice.count({
        where: { isActive: true, notificationsEnabled: true, platform: 'IOS' },
      }),
      this.prisma.notificationDevice.count({ where: { isActive: false } }),
      this.prisma.notificationJob.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.notificationJob.findMany({
        where: { status: { in: ['FAILED', 'PARTIAL_FAILURE', 'RETRY_SCHEDULED'] } },
        orderBy: { updatedAt: 'desc' },
        take: 15,
        select: {
          id: true,
          campaignId: true,
          status: true,
          attemptCount: true,
          maxAttempts: true,
          lastErrorCode: true,
          lastErrorSummary: true,
          nextRetryAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.notificationHookEvent.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);

    const jobCounts: Record<string, number> = {};
    for (const row of jobTotals) jobCounts[row.status] = row._count._all;
    const hookCounts: Record<string, number> = {};
    for (const row of hookTotals) hookCounts[row.status] = row._count._all;

    return {
      configuration,
      deliverySupported: this.firebaseAdmin.isConfiguredAndEnabled(),
      summary: {
        activeAndroidDevices,
        activeIosDevices,
        totalActiveDevices: activeAndroidDevices + activeIosDevices,
        invalidatedDevices,
        pendingJobs: (jobCounts['PENDING'] ?? 0) + (jobCounts['RETRY_SCHEDULED'] ?? 0),
        acceptedJobs: jobCounts['PROVIDER_ACCEPTED'] ?? 0,
        failedJobs: (jobCounts['FAILED'] ?? 0) + (jobCounts['PARTIAL_FAILURE'] ?? 0),
        hookEventsPrepared: hookCounts['PREPARED_NO_PROVIDER'] ?? 0,
        hookEventsQueued: (hookCounts['QUEUED'] ?? 0) + (hookCounts['SCHEDULED'] ?? 0),
      },
      recentFailedJobs,
    };
  }

  async diagnosePayments() {
    const configuration = inspectRazorpayConfiguration(this.config);
    const staleThreshold = new Date(Date.now() - 15 * 60_000);

    const [
      orderTotals,
      reconciliationOrders,
      stalePendingMissingGatewayOrder,
      recentWebhooks,
      webhookEventCount,
      duplicateCaptureEvents,
    ] = await Promise.all([
      this.prisma.paymentOrder.groupBy({
        by: ['status'],
        _count: { _all: true },
        _sum: { amountMinor: true },
      }),
      this.prisma.paymentOrder.findMany({
        where: { status: { in: ['RECONCILIATION_REQUIRED', 'FAILED'] } },
        orderBy: { updatedAt: 'desc' },
        take: 25,
        select: {
          id: true,
          purpose: true,
          provider: true,
          providerOrderId: true,
          amountMinor: true,
          currency: true,
          status: true,
          bookingId: true,
          courseId: true,
          verifiedAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.paymentOrder.findMany({
        where: {
          status: 'PENDING',
          providerOrderId: null,
          createdAt: { lt: staleThreshold },
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
        select: {
          id: true,
          purpose: true,
          provider: true,
          amountMinor: true,
          currency: true,
          bookingId: true,
          createdAt: true,
        },
      }),
      this.prisma.paymentWebhookEvent.findMany({
        orderBy: { receivedAt: 'desc' },
        take: 20,
        select: {
          id: true,
          provider: true,
          eventId: true,
          eventType: true,
          receivedAt: true,
          processedAt: true,
        },
      }),
      this.prisma.paymentWebhookEvent.count(),
      this.prisma.systemOperationEvent.findMany({
        where: { category: 'INTEGRATION', operationName: 'RAZORPAY_DUPLICATE_CAPTURE' },
        orderBy: { createdAt: 'desc' },
        take: 15,
        select: {
          id: true,
          operationName: true,
          sanitizedMessage: true,
          metadata: true,
          createdAt: true,
        },
      }),
    ]);

    const statusCounts: Record<string, number> = {};
    let capturedVolumeMinor = 0;
    for (const row of orderTotals) {
      statusCounts[row.status] = row._count._all;
      if (row.status === 'CAPTURED') {
        capturedVolumeMinor = row._sum.amountMinor ?? 0;
      }
    }

    return {
      configuration,
      distribution: inspectDistributionConfiguration(this.config),
      liveExecutionAllowed: configuration.liveExecutionAllowed,
      summary: {
        pendingCount: statusCounts['PENDING'] ?? 0,
        capturedCount: statusCounts['CAPTURED'] ?? 0,
        failedCount: statusCounts['FAILED'] ?? 0,
        reconciliationRequiredCount: statusCounts['RECONCILIATION_REQUIRED'] ?? 0,
        capturedVolumeMinor,
        currency: 'INR',
        staleUnlinkedPendingCount: stalePendingMissingGatewayOrder.length,
        duplicateCaptureAlertsCount: duplicateCaptureEvents.length,
        webhookEventsCount: webhookEventCount,
      },
      reconciliationOrders,
      stalePendingMissingGatewayOrder,
      duplicateCaptureEvents,
      webhooks: {
        configured: configuration.webhookSecretConfigured,
        totalEvents: webhookEventCount,
        recentEvents: recentWebhooks,
      },
    };
  }

  listRepairActions() {
    return { actions: REPAIR_ACTION_CATALOG };
  }

  async previewRepairAction(actionKey: string, targetOrDto?: string | PreviewRepairActionDto) {
    const def = REPAIR_ACTION_CATALOG.find((a) => a.key === actionKey);
    if (!def) throw new NotFoundException('Unknown repair action');
    const targetId = typeof targetOrDto === 'string' ? targetOrDto : targetOrDto?.targetId;
    const rawIncidentIds = typeof targetOrDto === 'object' && targetOrDto !== null ? targetOrDto.incidentIds : undefined;
    if (def.requiresTargetId && !targetId) {
      throw new BadRequestException(`${def.targetLabel ?? 'targetId'} is required for ${actionKey}`);
    }

    const now = new Date();
    switch (actionKey) {
      case 'refresh_catalogue_cache':
      case 'invalidate_app_config_cache':
        return { action: def, impactPreview: { affectedCount: 1, description: 'In-memory caches will be cleared immediately.' } };
      case 'retry_failed_background_jobs': {
        const count = await this.prisma.systemOperationEvent.count({
          where: { category: 'BACKGROUND_JOB', status: 'FAILED', retryCount: { lt: 5 } },
        });
        return { action: def, impactPreview: { affectedCount: count, description: `${count} failed background job(s) eligible for retry.` } };
      }
      case 'reconcile_verified_enrollments': {
        const orders = await this.prisma.paymentOrder.findMany({
          where: {
            purpose: 'COURSE',
            status: 'CAPTURED',
            verifiedAt: { not: null },
            fulfilledAt: { not: null },
            courseId: { not: null },
            transactions: { none: { refunds: { some: { status: 'PROCESSED' } } } },
          },
          select: { id: true, userId: true, courseId: true },
        });
        const active = await this.prisma.enrollment.findMany({
          where: { enrollmentStatus: 'ACTIVE' },
          select: { userId: true, courseId: true },
        });
        const set = new Set(active.map((e) => `${e.userId}:${e.courseId}`));
        const missing = orders.filter((o) => !set.has(`${o.userId}:${o.courseId}`));
        return {
          action: def,
          impactPreview: {
            affectedCount: missing.length,
            orderIds: missing.map((m) => m.id),
            description: `${missing.length} verified purchase(s) missing active enrollment.`,
          },
        };
      }
      case 'expire_stale_booking_reservations': {
        const count = await this.prisma.booking.count({
          where: { status: 'PENDING_PAYMENT', expiresAt: { lte: now } },
        });
        return {
          action: def,
          impactPreview: {
            affectedCount: count,
            description: `${count} expired PENDING_PAYMENT reservation(s) will transition to EXPIRED.`,
          },
        };
      }
      case 'revoke_user_sessions': {
        const count = await this.prisma.session.count({
          where: { userId: targetId!, revokedAt: null },
        });
        return {
          action: def,
          impactPreview: {
            affectedCount: count,
            targetUserId: targetId,
            description: `${count} active session(s) for user ${targetId} will be revoked.`,
          },
        };
      }
      case 'revalidate_course_publication': {
        const course = await this.prisma.course.findUnique({
          where: { id: targetId! },
          include: { lessons: { select: { publicationStatus: true, durationSeconds: true } } },
        });
        if (!course) throw new NotFoundException('Course not found');
        const publishedLessons = course.lessons.filter((l) => l.publicationStatus === 'PUBLISHED');
        const recalculatedDuration = course.lessons
          .filter((l) => l.publicationStatus !== 'ARCHIVED')
          .reduce((acc, l) => acc + l.durationSeconds, 0);
        const wouldUnpublish = course.publicationStatus === 'PUBLISHED' && publishedLessons.length === 0;
        return {
          action: def,
          impactPreview: {
            affectedCount: 1,
            courseId: course.id,
            currentDuration: course.durationSeconds,
            recalculatedDuration,
            wouldUnpublish,
            description: wouldUnpublish
              ? 'Course has 0 published lessons and will be unpublished to DRAFT; duration will be synced.'
              : `Course duration will sync from ${course.durationSeconds}s to ${recalculatedDuration}s.`,
          },
        };
      }
      case 'restore_previous_remote_config': {
        const previous = await this.prisma.remoteConfigVersion.findFirst({
          where: { status: 'ARCHIVED' },
          orderBy: { versionNumber: 'desc' },
          select: { id: true, versionNumber: true, changeSummary: true },
        });
        return {
          action: def,
          impactPreview: {
            affectedCount: previous ? 1 : 0,
            targetVersionNumber: previous?.versionNumber ?? null,
            description: previous
              ? `Will restore archived remote config v${previous.versionNumber} (${previous.changeSummary ?? 'No summary'}).`
              : 'No previous archived configuration version is available to restore.',
          },
        };
      }
      case 'refresh_mux_video_status':
      case 'reconcile_mux_asset_metadata': {
        const lesson = await this.prisma.lesson.findUnique({
          where: { id: targetId! },
          select: { id: true, title: true, muxUploadId: true, muxAssetId: true, videoProcessingStatus: true },
        });
        if (!lesson) throw new NotFoundException('Lesson not found');
        const hasRef = Boolean(lesson.muxUploadId || lesson.muxAssetId);
        return {
          action: def,
          impactPreview: {
            affectedCount: hasRef ? 1 : 0,
            lessonId: lesson.id,
            currentStatus: lesson.videoProcessingStatus,
            description: hasRef
              ? `Will query the video streaming service and reconcile lesson "${lesson.title}" (${lesson.videoProcessingStatus}).`
              : `Lesson "${lesson.title}" has no video upload or asset reference to sync.`,
          },
        };
      }
      case 'recheck_mux_playback_availability': {
        const lesson = await this.prisma.lesson.findUnique({
          where: { id: targetId! },
          select: {
            id: true,
            title: true,
            videoProcessingStatus: true,
            muxPlaybackId: true,
            muxPlaybackPolicy: true,
          },
        });
        if (!lesson) throw new NotFoundException('Lesson not found');
        const eligible =
          lesson.videoProcessingStatus === 'READY' &&
          Boolean(lesson.muxPlaybackId) &&
          lesson.muxPlaybackPolicy === 'signed';
        return {
          action: def,
          impactPreview: {
            affectedCount: 1,
            lessonId: lesson.id,
            eligibleForPlayback: eligible,
            description: eligible
              ? `Will verify signed playback token issuance for "${lesson.title}".`
              : `Lesson "${lesson.title}" is not yet READY with a signed playback ID (${lesson.videoProcessingStatus}).`,
          },
        };
      }
      case 'retry_failed_mux_sync': {
        const count = await this.prisma.lesson.count({
          where: {
            publicationStatus: { not: 'ARCHIVED' },
            videoProcessingStatus: { in: ['UPLOADING', 'PROCESSING', 'FAILED'] },
            OR: [{ muxUploadId: { not: null } }, { muxAssetId: { not: null } }],
          },
        });
        return {
          action: def,
          impactPreview: {
            affectedCount: Math.min(count, 20),
            description: `Will re-poll video processing status for up to ${Math.min(count, 20)} lesson(s) in UPLOADING/PROCESSING/FAILED state.`,
          },
        };
      }
      case 'resolve_acknowledged_incidents': {
        const selectedIds = Array.from(new Set((rawIncidentIds ?? []).map((id) => id.trim()).filter(Boolean)));
        if (selectedIds.length === 0) {
          throw new BadRequestException('Explicitly selected incidentIds are required.');
        }
        const [matchingOpen, totalOpen] = await Promise.all([
          this.prisma.systemOperationEvent.findMany({
            where: {
              id: { in: selectedIds },
              category: { in: ['API_ERROR', 'BACKGROUND_JOB', 'INTEGRATION'] },
              status: { in: ['FAILED', 'RETRYING'] },
            },
            select: { id: true, operationName: true, status: true },
          }),
          this.prisma.systemOperationEvent.count({
            where: {
              category: { in: ['API_ERROR', 'BACKGROUND_JOB', 'INTEGRATION'] },
              status: { in: ['FAILED', 'RETRYING'] },
            },
          }),
        ]);
        const remainingOpenCount = Math.max(0, totalOpen - matchingOpen.length);
        return {
          action: def,
          impactPreview: {
            affectedCount: matchingOpen.length,
            selectedIncidentIds: matchingOpen.map((m) => m.id),
            remainingOpenCount,
            description: `Will resolve ${matchingOpen.length} explicitly selected open incident(s) while preserving ${remainingOpenCount} unselected active incident(s) and full audit history.`,
          },
        };
      }
      default:
        throw new NotFoundException('Unknown repair action');
    }
  }

  async executeRepairAction(
    actor: User,
    actionKey: string,
    dto: ExecuteRepairActionDto,
    requestId: string,
  ) {
    const def = REPAIR_ACTION_CATALOG.find((a) => a.key === actionKey);
    if (!def) throw new NotFoundException('Unknown repair action');
    if (actionKey === 'resolve_acknowledged_incidents' && actor.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Super Admin authorization is required to resolve error incidents.');
    }
    if (def.requiresTargetId && !dto.targetId) {
      throw new BadRequestException(`${def.targetLabel ?? 'targetId'} is required`);
    }

    if (dto.idempotencyKey) {
      const existing = await this.prisma.troubleshootingOperation.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
      });
      if (existing) {
        return {
          operationId: existing.id,
          idempotentReplay: true,
          status: existing.status,
          executionResult: existing.executionResult,
          canRollback: Boolean(existing.rollbackData) && !existing.rolledBackAt,
        };
      }
    }

    const preview = await this.previewRepairAction(actionKey, {
      targetId: dto.targetId,
      incidentIds: dto.incidentIds,
    });
    const now = new Date();
    let executionResult: Record<string, unknown> = {};
    let rollbackData: Record<string, unknown> | null = null;
    let targetType: string | null = null;

    if (actionKey === 'refresh_catalogue_cache' || actionKey === 'invalidate_app_config_cache') {
      this.remoteConfig.invalidateCache();
      executionResult = { refreshedAt: now.toISOString(), cacheCleared: true };
    } else if (actionKey === 'retry_failed_background_jobs') {
      const updated = await this.prisma.systemOperationEvent.updateMany({
        where: { category: 'BACKGROUND_JOB', status: 'FAILED', retryCount: { lt: 5 } },
        data: { status: 'RETRYING', retriedAt: now, retryCount: { increment: 1 } },
      });
      executionResult = { retriedCount: updated.count };
    } else if (actionKey === 'reconcile_verified_enrollments') {
      const reconciled = await this.prisma.$transaction(async (tx) => {
        const orders = await tx.paymentOrder.findMany({
          where: {
            purpose: 'COURSE',
            status: 'CAPTURED',
            verifiedAt: { not: null },
            fulfilledAt: { not: null },
            courseId: { not: null },
            transactions: { none: { refunds: { some: { status: 'PROCESSED' } } } },
          },
          select: { id: true, userId: true, courseId: true, validityDaysSnapshot: true, fulfilledAt: true },
        });
        const createdIds: string[] = [];
        for (const order of orders) {
          const expiresAt = order.validityDaysSnapshot && order.fulfilledAt ? new Date(order.fulfilledAt.getTime() + order.validityDaysSnapshot * 86400000) : null;
          if (expiresAt && expiresAt <= new Date()) continue;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`enroll:${order.userId}:${order.courseId}`}, 0))`;
          const existing = await tx.enrollment.findUnique({
            where: { userId_courseId: { userId: order.userId, courseId: order.courseId! } },
          });
          if (!existing) {
            const created = await tx.enrollment.create({
              data: {
                userId: order.userId,
                courseId: order.courseId!,
                enrollmentStatus: 'ACTIVE',
                accessSource: 'VERIFIED_PURCHASE', purchaseOrderId: order.id, expiresAt,
              },
            });
            createdIds.push(created.id);
          }
        }
        return createdIds;
      });
      targetType = 'enrollment_batch';
      executionResult = { reconciledCount: reconciled.length, createdEnrollmentIds: reconciled };
      if (reconciled.length > 0) {
        rollbackData = { createdEnrollmentIds: reconciled };
      }
    } else if (actionKey === 'expire_stale_booking_reservations') {
      const expiredIds = await this.prisma.$transaction(async (tx) => {
        const stale = await tx.booking.findMany({
          where: { status: 'PENDING_PAYMENT', expiresAt: { lte: now } },
          select: { id: true, expiresAt: true },
        });
        if (stale.length > 0) {
          const ids = stale.map((s) => s.id);
          await tx.booking.updateMany({
            where: { id: { in: ids }, status: 'PENDING_PAYMENT' },
            data: { status: 'EXPIRED' },
          });
          await tx.reminderPreference.updateMany({
            where: { entityType: 'BOOKING', entityId: { in: ids }, status: 'PENDING' },
            data: { status: 'CANCELLED' },
          });
        }
        return stale;
      });
      targetType = 'booking_batch';
      executionResult = { expiredCount: expiredIds.length };
      if (expiredIds.length > 0) {
        rollbackData = {
          bookings: expiredIds.map((b) => ({ id: b.id, expiresAt: b.expiresAt?.toISOString() ?? null })),
        };
      }
    } else if (actionKey === 'revoke_user_sessions') {
      targetType = 'user';
      const revokedCount = await this.sessions.revokeAllUserSessions(dto.targetId!, 'REVOKED');
      executionResult = { userId: dto.targetId, revokedCount };
    } else if (actionKey === 'revalidate_course_publication') {
      targetType = 'course';
      const course = await this.prisma.course.findUnique({
        where: { id: dto.targetId! },
        include: { lessons: { select: { publicationStatus: true, durationSeconds: true } } },
      });
      if (!course) throw new NotFoundException('Course not found');
      const publishedLessons = course.lessons.filter((l) => l.publicationStatus === 'PUBLISHED');
      const recalculatedDuration = course.lessons
        .filter((l) => l.publicationStatus !== 'ARCHIVED')
        .reduce((acc, l) => acc + l.durationSeconds, 0);
      const nextStatus =
        course.publicationStatus === 'PUBLISHED' && publishedLessons.length === 0
          ? 'DRAFT'
          : course.publicationStatus;
      await this.prisma.course.update({
        where: { id: course.id },
        data: { durationSeconds: recalculatedDuration, publicationStatus: nextStatus },
      });
      rollbackData = {
        courseId: course.id,
        previousDurationSeconds: course.durationSeconds,
        previousPublicationStatus: course.publicationStatus,
      };
      executionResult = {
        courseId: course.id,
        durationSeconds: recalculatedDuration,
        publicationStatus: nextStatus,
      };
    } else if (actionKey === 'restore_previous_remote_config') {
      targetType = 'remote_config_version';
      const current = await this.remoteConfig.getActivePublished();
      const previous = await this.prisma.remoteConfigVersion.findFirst({
        where: { status: 'ARCHIVED' },
        orderBy: { versionNumber: 'desc' },
      });
      if (!previous) throw new BadRequestException('No previous archived configuration version exists');
      const restored = await this.remoteConfig.restoreVersion(actor, previous.id, requestId);
      if (current.versionId) {
        rollbackData = { previousVersionId: current.versionId };
      }
      executionResult = {
        restoredVersionId: restored.id,
        versionNumber: restored.versionNumber,
        fromVersionNumber: previous.versionNumber,
      };
    } else if (actionKey === 'refresh_mux_video_status' || actionKey === 'reconcile_mux_asset_metadata') {
      const lesson = await this.prisma.lesson.findUnique({
        where: { id: dto.targetId! },
        select: { id: true, courseId: true },
      });
      if (!lesson) throw new NotFoundException('Lesson not found');
      const synced = await this.mux.refreshLessonVideoStatus(actor, lesson.courseId, lesson.id, requestId);
      targetType = 'lesson';
      executionResult = {
        lessonId: synced.id,
        videoProcessingStatus: synced.videoProcessingStatus,
        muxAssetId: synced.muxAssetId,
        durationSeconds: synced.durationSeconds,
      };
    } else if (actionKey === 'recheck_mux_playback_availability') {
      const lesson = await this.prisma.lesson.findUnique({
        where: { id: dto.targetId! },
        select: {
          id: true,
          videoProcessingStatus: true,
          muxPlaybackId: true,
          muxPlaybackPolicy: true,
        },
      });
      if (!lesson) throw new NotFoundException('Lesson not found');
      targetType = 'lesson';
      const configInspection = this.mux.getConfigInspection();
      let tokenMintable = false;
      let detail = 'Lesson video is not READY with a signed playback ID.';
      if (
        lesson.videoProcessingStatus === 'READY' &&
        lesson.muxPlaybackId &&
        lesson.muxPlaybackPolicy === 'signed'
      ) {
        if (!configInspection.enabled) {
          detail = 'Playback assets exist locally, but the video streaming service is disabled.';
        } else if (!configInspection.signingKeyValid) {
          detail = 'Video playback signing key is invalid or unconfigured.';
        } else {
          await this.mux.createSignedPlaybackAccess(lesson.muxPlaybackId, 120);
          tokenMintable = true;
          detail = 'Signed playback token minted successfully.';
        }
      }
      executionResult = {
        lessonId: lesson.id,
        videoProcessingStatus: lesson.videoProcessingStatus,
        policy: lesson.muxPlaybackPolicy,
        tokenMintable,
        detail,
      };
    } else if (actionKey === 'retry_failed_mux_sync') {
      const candidates = await this.prisma.lesson.findMany({
        where: {
          publicationStatus: { not: 'ARCHIVED' },
          videoProcessingStatus: { in: ['UPLOADING', 'PROCESSING', 'FAILED'] },
          OR: [{ muxUploadId: { not: null } }, { muxAssetId: { not: null } }],
        },
        select: { id: true, courseId: true },
        take: 20,
      });
      let syncedCount = 0;
      let failedCount = 0;
      for (const item of candidates) {
        try {
          await this.mux.refreshLessonVideoStatus(actor, item.courseId, item.id, requestId);
          syncedCount += 1;
        } catch {
          failedCount += 1;
        }
      }
      targetType = 'lesson_batch';
      executionResult = {
        attemptedCount: candidates.length,
        syncedCount,
        failedCount,
      };
    } else if (actionKey === 'resolve_acknowledged_incidents') {
      const selectedIds = Array.from(new Set((dto.incidentIds ?? []).map((id) => id.trim()).filter(Boolean)));
      if (selectedIds.length === 0) {
        throw new BadRequestException('Explicitly selected incidentIds are required.');
      }
      const trimmedReason = dto.reason?.trim() ?? '';
      if (trimmedReason.length < 5) {
        throw new BadRequestException('A resolution reason of at least 5 characters is required.');
      }
      const resolutionType = dto.resolutionType ?? 'MANUAL_ACKNOWLEDGMENT';

      const atomicOutcome = await this.prisma.$transaction(async (tx) => {
        const openEvents = await tx.systemOperationEvent.findMany({
          where: {
            id: { in: selectedIds },
            category: { in: ['API_ERROR', 'BACKGROUND_JOB', 'INTEGRATION'] },
            status: { in: ['FAILED', 'RETRYING'] },
          },
          select: { id: true, status: true, metadata: true },
        });
        if (openEvents.length === 0) {
          throw new BadRequestException('No open FAILED or RETRYING incidents matched the selected IDs.');
        }

        const resolvedIds: string[] = [];
        for (const ev of openEvents) {
          const prevMeta =
            ev.metadata && typeof ev.metadata === 'object' && !Array.isArray(ev.metadata)
              ? (ev.metadata as Record<string, unknown>)
              : {};
          await tx.systemOperationEvent.update({
            where: { id: ev.id },
            data: {
              status: 'RESOLVED',
              resolvedAt: now,
              metadata: {
                ...prevMeta,
                resolutionType,
                resolutionReason: trimmedReason,
                acknowledgedByUserId: actor.id,
                resolvedAt: now.toISOString(),
              } as unknown as Prisma.InputJsonValue,
            },
          });
          resolvedIds.push(ev.id);
        }

        const resultSummary = {
          resolvedCount: resolvedIds.length,
          resolvedIncidentIds: resolvedIds,
          resolutionType,
          reason: trimmedReason,
          resolvedAt: now.toISOString(),
          historyPreserved: true,
        };

        const op = await tx.troubleshootingOperation.create({
          data: {
            actionKey,
            targetType: 'system_operation_events',
            targetId: resolvedIds.length === 1 ? resolvedIds[0] : null,
            idempotencyKey: dto.idempotencyKey ?? null,
            actorUserId: actor.id,
            status: 'COMPLETED',
            impactPreview: preview.impactPreview as unknown as Prisma.InputJsonValue,
            executionResult: resultSummary as unknown as Prisma.InputJsonValue,
            requestId,
          },
        });

        await this.audit.record(
          {
            actorUserId: actor.id,
            actorRole: actor.role,
            actionType: 'TROUBLESHOOT_RESOLVE_ACKNOWLEDGED_INCIDENTS',
            targetResource: 'system_operation_events',
            targetId: resolvedIds.length === 1 ? resolvedIds[0] : op.id,
            previousValues: openEvents.map((e) => ({ id: e.id, status: e.status })),
            updatedValues: resultSummary,
            result: 'SUCCESS',
            requestId,
          },
          tx,
        );

        return {
          operationId: op.id,
          idempotentReplay: false,
          status: op.status,
          executionResult: resultSummary,
          canRollback: false,
        };
      });

      return atomicOutcome;
    }

    const op = await this.prisma.troubleshootingOperation.create({
      data: {
        actionKey,
        targetType,
        targetId: dto.targetId ?? null,
        idempotencyKey: dto.idempotencyKey ?? null,
        actorUserId: actor.id,
        status: 'COMPLETED',
        impactPreview: preview.impactPreview as unknown as Prisma.InputJsonValue,
        executionResult: executionResult as unknown as Prisma.InputJsonValue,
        rollbackData: rollbackData ? (rollbackData as unknown as Prisma.InputJsonValue) : undefined,
        requestId,
      },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: `TROUBLESHOOT_${actionKey.toUpperCase()}`,
      targetResource: targetType ?? 'system',
      targetId: dto.targetId ?? op.id,
      updatedValues: executionResult,
      result: 'SUCCESS',
      requestId,
    });

    return {
      operationId: op.id,
      idempotentReplay: false,
      status: op.status,
      executionResult,
      canRollback: Boolean(rollbackData),
    };
  }

  async rollbackOperation(actor: User, operationId: string, requestId: string) {
    const op = await this.prisma.troubleshootingOperation.findUnique({ where: { id: operationId } });
    if (!op) throw new NotFoundException('Troubleshooting operation not found');
    if (op.rolledBackAt) throw new BadRequestException('Operation has already been rolled back');
    if (!op.rollbackData) throw new BadRequestException('Rollback is not supported for this operation');

    const data = op.rollbackData as Record<string, unknown>;
    if (op.actionKey === 'reconcile_verified_enrollments') {
      const ids = Array.isArray(data['createdEnrollmentIds']) ? (data['createdEnrollmentIds'] as string[]) : [];
      if (ids.length > 0) {
        await this.prisma.enrollment.updateMany({
          where: { id: { in: ids } },
          data: { enrollmentStatus: 'REVOKED' },
        });
      }
    } else if (op.actionKey === 'expire_stale_booking_reservations') {
      const bookings = Array.isArray(data['bookings'])
        ? (data['bookings'] as Array<{ id: string; expiresAt: string | null }>)
        : [];
      for (const b of bookings) {
        await this.prisma.booking.update({
          where: { id: b.id },
          data: {
            status: 'PENDING_PAYMENT',
            expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
          },
        });
      }
    } else if (op.actionKey === 'revalidate_course_publication') {
      await this.prisma.course.update({
        where: { id: String(data['courseId']) },
        data: {
          durationSeconds: Number(data['previousDurationSeconds']),
          publicationStatus: String(data['previousPublicationStatus']) as 'DRAFT' | 'PUBLISHED' | 'ARCHIVED',
        },
      });
    } else if (op.actionKey === 'restore_previous_remote_config') {
      const previousVersionId = String(data['previousVersionId']);
      await this.remoteConfig.restoreVersion(actor, previousVersionId, requestId);
    }

    const updated = await this.prisma.troubleshootingOperation.update({
      where: { id: operationId },
      data: { rolledBackAt: new Date(), status: 'ROLLED_BACK' },
    });

    await this.audit.record({
      actorUserId: actor.id,
      actorRole: actor.role,
      actionType: 'TROUBLESHOOT_ROLLBACK',
      targetResource: 'troubleshooting_operation',
      targetId: operationId,
      previousValues: { actionKey: op.actionKey },
      updatedValues: { status: 'ROLLED_BACK' },
      result: 'SUCCESS',
      requestId,
    });

    return { operationId: updated.id, status: updated.status, rolledBackAt: updated.rolledBackAt };
  }
}
