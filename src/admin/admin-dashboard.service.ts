import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service.js';
import { AuditService } from './audit.service.js';
import { IntegrationsHealthService } from './integrations-health.service.js';

@Injectable()
export class AdminDashboardService {
  private readonly startedAt = Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly integrations: IntegrationsHealthService,
    private readonly audit: AuditService,
  ) {}

  async getOverview() {
    const now = new Date();
    const dbStart = performance.now();
    const dbAvailable = await this.prisma.isAvailable();
    const dbLatencyMs = Math.round(performance.now() - dbStart);

    const [
      totalUsers,
      activeUsers,
      suspendedUsers,
      totalCourses,
      publishedCourses,
      activeEnrollments,
      upcomingBookings,
      upcomingLiveSessions,
      totalOrders,
      capturedOrders,
      failedOrders,
      reconciliationOrders,
      capturedSum,
      recentActivity,
    ] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.user.count({ where: { status: 'ACTIVE' } }),
      this.prisma.user.count({ where: { status: 'SUSPENDED' } }),
      this.prisma.course.count(),
      this.prisma.course.count({ where: { publicationStatus: 'PUBLISHED' } }),
      this.prisma.enrollment.count({
        where: {
          enrollmentStatus: 'ACTIVE',
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      }),
      this.prisma.booking.count({
        where: {
          startAt: { gte: now },
          status: { in: ['CONFIRMED', 'PENDING_PAYMENT'] },
        },
      }),
      this.prisma.liveSession.count({
        where: {
          startAt: { gte: now },
          publicationStatus: 'PUBLISHED',
          sessionStatus: { in: ['SCHEDULED', 'LIVE'] },
        },
      }),
      this.prisma.paymentOrder.count(),
      this.prisma.paymentOrder.count({
        where: {
          status: 'CAPTURED',
          verifiedAt: { not: null },
          fulfilledAt: { not: null },
          transactions: { none: { refunds: { some: { status: 'PROCESSED' } } } },
        },
      }),
      this.prisma.paymentOrder.count({ where: { status: 'FAILED' } }),
      this.prisma.paymentOrder.count({ where: { status: 'RECONCILIATION_REQUIRED' } }),
      this.prisma.paymentOrder.groupBy({
        by: ['currency'],
        where: {
          status: 'CAPTURED',
          verifiedAt: { not: null },
          fulfilledAt: { not: null },
          transactions: { none: { refunds: { some: { status: 'PROCESSED' } } } },
        },
        _sum: { amountMinor: true },
      }),
      this.audit.list({ page: 1, pageSize: 10 }),
    ]);

    const integrationItems = this.integrations.getIntegrationsHealth();
    const degradedCount = integrationItems.filter((i) => i.status === 'Degraded' || i.status === 'Unavailable').length;
    const configuredCount = integrationItems.filter((i) => i.configured).length;

    return {
      metrics: {
        users: {
          total: totalUsers,
          active: activeUsers,
          suspended: suspendedUsers,
        },
        courses: {
          total: totalCourses,
          published: publishedCourses,
          activeEnrollments,
        },
        bookings: {
          upcoming: upcomingBookings,
        },
        liveSessions: {
          upcoming: upcomingLiveSessions,
        },
        transactions: {
          totalOrders,
          capturedOrders,
          failedOrders,
          reconciliationRequiredOrders: reconciliationOrders,
          capturedVolumeMinor:
            capturedSum.find((entry) => entry.currency === 'INR')?._sum.amountMinor ?? 0,
          currency: 'INR',
          volumeByCurrency: capturedSum.map((entry) => ({
            currency: entry.currency,
            amountMinor: entry._sum.amountMinor ?? 0,
          })),
        },
      },
      health: {
        backend: {
          status: 'Healthy' as const,
          environment: this.config.get<string>('NODE_ENV') ?? 'development',
          appVersion: this.config.get<string>('APP_VERSION') ?? '0.1.0',
          uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
        },
        database: {
          status: dbAvailable ? ('Healthy' as const) : ('Unavailable' as const),
          latencyMs: dbLatencyMs,
        },
        integrations: {
          status: degradedCount > 0 ? ('Degraded' as const) : configuredCount > 0 ? ('Healthy' as const) : ('Not Configured' as const),
          items: integrationItems,
        },
      },
      recentActivity: recentActivity.items,
      generatedAt: new Date().toISOString(),
    };
  }
}
