import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { AuditService } from '../admin/audit.service.js';
import { maskEmail, maskPhone } from '../auth/permissions.js';
import { NotificationHooksService } from '../notifications/notification-hooks.service.js';
import {
  ChatConversationStatus,
  ChatMessageType,
  ChatSenderRole,
  type Prisma,
  type User,
  type UserProfile,
} from '../generated/prisma/client.js';
import type {
  AdminChatConversationsQueryDto,
  AdminChatReportsQueryDto,
  AdminUpdateChatReportDto,
  AdminUpdateConversationStatusDto,
  ChatMessagesQueryDto,
  CreateChatReportDto,
  SendChatMessageDto,
} from './chat.dto.js';
import {
  ChatRealtimePublisher,
  type ChatMessagePayload,
  type ConversationUpdatedPayload,
} from './chat-realtime.publisher.js';

const MAX_MESSAGE_TEXT_LENGTH = 2000;
const MESSAGE_RATE_WINDOW_MS = 60_000;
const MESSAGE_RATE_MAX_PER_WINDOW = 30;
const CONTROL_CHAR_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ChatActor = User & { profile?: UserProfile | null };

interface RateBucket {
  count: number;
  resetAt: number;
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private readonly messageRateBuckets = new Map<string, RateBucket>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly publisher: ChatRealtimePublisher,
    private readonly audit: AuditService,
    @Optional() private readonly notificationHooks?: NotificationHooksService,
  ) {}

  enforceMessageRateLimit(userId: string, maxPerWindow = MESSAGE_RATE_MAX_PER_WINDOW): void {
    const now = Date.now();
    if (this.messageRateBuckets.size > 5000) {
      for (const [k, b] of this.messageRateBuckets.entries()) {
        if (b.resetAt <= now) this.messageRateBuckets.delete(k);
      }
    }
    const existing = this.messageRateBuckets.get(userId);
    if (!existing || existing.resetAt <= now) {
      this.messageRateBuckets.set(userId, { count: 1, resetAt: now + MESSAGE_RATE_WINDOW_MS });
      return;
    }
    if (existing.count >= maxPerWindow) {
      throw new HttpException(
        'Too many messages sent. Please wait a moment before sending again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    existing.count += 1;
  }

  private sanitizeText(raw: string | undefined): string {
    if (typeof raw !== 'string') {
      throw new BadRequestException('Message text is required');
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new BadRequestException('Message text cannot be empty');
    }
    if (trimmed.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new BadRequestException(`Message text cannot exceed ${MAX_MESSAGE_TEXT_LENGTH} characters`);
    }
    if (CONTROL_CHAR_REGEX.test(trimmed)) {
      throw new BadRequestException('Message text contains invalid control characters');
    }
    return trimmed;
  }

  private formatMessage(row: {
    id: string;
    conversationId: string;
    senderUserId: string;
    senderRole: ChatSenderRole;
    clientMessageId: string;
    messageType: ChatMessageType;
    textContent: string | null;
    deliveredAt: Date | null;
    readAt: Date | null;
    createdAt: Date;
    sender?: { profile: { name: string } | null } | null;
    attachments?: Array<{
      id: string;
      originalFileName: string;
      mimeType: string;
      fileSizeBytes: number;
      durationSeconds: number | null;
      scanStatus: string;
    }>;
  }): ChatMessagePayload {
    const senderName =
      row.senderRole === 'SUPPORT_ADMIN'
        ? row.sender?.profile?.name || 'Coach Dr. Venktesh Support'
        : row.sender?.profile?.name || 'Student';

    return {
      id: row.id,
      conversationId: row.conversationId,
      senderUserId: row.senderUserId,
      senderRole: row.senderRole,
      senderName,
      clientMessageId: row.clientMessageId,
      messageType: row.messageType,
      textContent: row.textContent,
      attachments: (row.attachments ?? []).map((a) => ({
        id: a.id,
        fileName: a.originalFileName,
        mimeType: a.mimeType,
        fileSizeBytes: a.fileSizeBytes,
        durationSeconds: a.durationSeconds,
        scanStatus: a.scanStatus,
      })),
      deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
      readAt: row.readAt ? row.readAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private formatConversationUpdate(conv: {
    id: string;
    studentUserId: string;
    status: ChatConversationStatus;
    studentBlocked: boolean;
    assignedAdminId: string | null;
    lastMessageAt: Date | null;
    lastMessageSenderRole: ChatSenderRole | null;
    studentUnreadCount: number;
    adminUnreadCount: number;
    updatedAt: Date;
  }): ConversationUpdatedPayload {
    return {
      conversationId: conv.id,
      studentUserId: conv.studentUserId,
      status: conv.status,
      isBlocked: conv.studentBlocked,
      assignedAdminId: conv.assignedAdminId,
      lastMessageAt: conv.lastMessageAt ? conv.lastMessageAt.toISOString() : null,
      lastMessageSenderRole: conv.lastMessageSenderRole,
      studentUnreadCount: conv.studentUnreadCount,
      adminUnreadCount: conv.adminUnreadCount,
      updatedAt: conv.updatedAt.toISOString(),
    };
  }

  async ensureStudentConversation(studentUserId: string) {
    const existing = await this.prisma.chatConversation.findUnique({
      where: { studentUserId },
    });
    if (existing) return existing;

    try {
      return await this.prisma.chatConversation.create({
        data: { studentUserId },
      });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'P2002') {
        return this.prisma.chatConversation.findUniqueOrThrow({
          where: { studentUserId },
        });
      }
      throw error;
    }
  }

  private assertStudentActor(actor: ChatActor): void {
    if (actor.status !== 'ACTIVE') {
      throw new ForbiddenException('Account is inactive');
    }
    if (actor.role !== 'USER') {
      throw new ForbiddenException('Student chat endpoints are restricted to student accounts');
    }
  }

  private async resolveCursorAnchor(
    conversationId: string,
    rawCursor: string,
  ): Promise<{ createdAt: Date; id: string }> {
    const pipeIdx = rawCursor.indexOf('|');
    if (pipeIdx > 0) {
      const isoPart = rawCursor.slice(0, pipeIdx);
      const idPart = rawCursor.slice(pipeIdx + 1);
      const parsedDate = new Date(isoPart);
      if (Number.isNaN(parsedDate.getTime()) || !UUID_REGEX.test(idPart)) {
        throw new BadRequestException('Invalid pagination cursor');
      }
      return { createdAt: parsedDate, id: idPart };
    }

    if (!UUID_REGEX.test(rawCursor)) {
      throw new BadRequestException('Invalid pagination cursor');
    }
    const anchor = await this.prisma.chatMessage.findFirst({
      where: { id: rawCursor, conversationId },
      select: { id: true, createdAt: true },
    });
    if (!anchor) {
      throw new BadRequestException('Pagination cursor does not belong to this conversation');
    }
    return { createdAt: anchor.createdAt, id: anchor.id };
  }

  private async queryConversationMessages(
    conversationId: string,
    query: ChatMessagesQueryDto,
  ) {
    const limit = Math.min(100, Math.max(1, query.limit ?? 30));

    if (query.after) {
      const anchor = await this.resolveCursorAnchor(conversationId, query.after);
      const rows = await this.prisma.chatMessage.findMany({
        where: {
          conversationId,
          OR: [
            { createdAt: { gt: anchor.createdAt } },
            { createdAt: anchor.createdAt, id: { gt: anchor.id } },
          ],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        include: {
          sender: { select: { profile: { select: { name: true } } } },
          attachments: true,
        },
      });
      const hasMore = rows.length > limit;
      const sliced = rows.slice(0, limit);
      const last = sliced[sliced.length - 1];
      return {
        items: sliced.map((r) => this.formatMessage(r)),
        hasMore,
        nextCursor: hasMore && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
      };
    }

    let where: Prisma.ChatMessageWhereInput = { conversationId };
    if (query.cursor) {
      const anchor = await this.resolveCursorAnchor(conversationId, query.cursor);
      where = {
        conversationId,
        OR: [
          { createdAt: { lt: anchor.createdAt } },
          { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ],
      };
    }

    const rows = await this.prisma.chatMessage.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: {
        sender: { select: { profile: { select: { name: true } } } },
        attachments: true,
      },
    });
    const hasMore = rows.length > limit;
    const sliced = rows.slice(0, limit);
    const oldest = sliced[sliced.length - 1];
    const chronological = [...sliced].reverse();

    return {
      items: chronological.map((r) => this.formatMessage(r)),
      hasMore,
      nextCursor: hasMore && oldest ? `${oldest.createdAt.toISOString()}|${oldest.id}` : null,
    };
  }

  async getStudentConversation(actor: ChatActor, query: ChatMessagesQueryDto) {
    this.assertStudentActor(actor);
    const conv = await this.ensureStudentConversation(actor.id);
    const history = await this.queryConversationMessages(conv.id, query);

    return {
      conversation: {
        id: conv.id,
        status: conv.status,
        supportName: 'Coach Dr. Venktesh Support',
        supportAvatarUrl: null,
        isBlocked: conv.studentBlocked,
        unreadCount: conv.studentUnreadCount,
        lastMessageAt: conv.lastMessageAt ? conv.lastMessageAt.toISOString() : null,
        attachmentsEnabled: false,
        safetyNotice:
          'This is an official monitored support channel with Coach Dr. Venktesh Support. Never share passwords, OTPs, or payment PINs.',
        createdAt: conv.createdAt.toISOString(),
        updatedAt: conv.updatedAt.toISOString(),
      },
      messages: history.items,
      hasMore: history.hasMore,
      nextCursor: history.nextCursor,
    };
  }

  async listStudentMessages(actor: ChatActor, query: ChatMessagesQueryDto) {
    this.assertStudentActor(actor);
    const conv = await this.ensureStudentConversation(actor.id);
    const history = await this.queryConversationMessages(conv.id, query);
    return {
      conversationId: conv.id,
      ...history,
    };
  }

  async getStudentUnreadCount(actor: ChatActor) {
    this.assertStudentActor(actor);
    const conv = await this.ensureStudentConversation(actor.id);
    return {
      conversationId: conv.id,
      unreadCount: conv.studentUnreadCount,
    };
  }

  async sendMessage(params: {
    actor: ChatActor;
    senderRole: ChatSenderRole;
    conversationId?: string;
    dto: SendChatMessageDto;
    requestId?: string;
    skipRateLimit?: boolean;
  }): Promise<{
    message: ChatMessagePayload;
    conversation: ConversationUpdatedPayload;
    idempotentReplay: boolean;
  }> {
    const { actor, senderRole, dto } = params;
    if (actor.status !== 'ACTIVE') {
      throw new ForbiddenException('Account is inactive');
    }
    if (senderRole === 'STUDENT' && actor.role !== 'USER') {
      throw new ForbiddenException('Only student accounts can send student chat messages');
    }
    if (senderRole === 'SUPPORT_ADMIN' && actor.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Only authorized Super Admins can send support replies');
    }

    const messageType = (dto.messageType ?? 'TEXT') as ChatMessageType;
    if (messageType !== 'TEXT') {
      throw new ServiceUnavailableException(
        'Attachment and voice messages are disabled until private signed media storage and malware scanning are configured.',
      );
    }

    const sanitizedText = this.sanitizeText(dto.text);
    const clientMessageId = dto.clientMessageId?.trim() || `srv-${randomUUID()}`;

    if (!params.skipRateLimit) {
      this.enforceMessageRateLimit(actor.id);
    }

    let conversationId = params.conversationId;
    if (senderRole === 'STUDENT') {
      const conv = await this.ensureStudentConversation(actor.id);
      if (conversationId && conversationId !== conv.id) {
        throw new ForbiddenException('Students may only message their own support conversation');
      }
      if (conv.studentBlocked) {
        throw new ForbiddenException({
          code: 'CHAT_BLOCKED',
          message: 'Support chat is currently blocked. Unblock it to send a message.',
        });
      }
      conversationId = conv.id;
    } else if (!conversationId) {
      throw new BadRequestException('conversationId is required for support replies');
    }

    const existingPreCheck = await this.prisma.chatMessage.findUnique({
      where: {
        conversationId_senderUserId_clientMessageId: {
          conversationId,
          senderUserId: actor.id,
          clientMessageId,
        },
      },
      include: {
        sender: { select: { profile: { select: { name: true } } } },
        attachments: true,
        conversation: true,
      },
    });
    if (existingPreCheck) {
      return {
        message: this.formatMessage(existingPreCheck),
        conversation: this.formatConversationUpdate(existingPreCheck.conversation),
        idempotentReplay: true,
      };
    }

    let txResult: {
      created: Parameters<ChatService['formatMessage']>[0];
      updatedConv: Parameters<ChatService['formatConversationUpdate']>[0];
    };

    try {
      txResult = await this.prisma.$transaction(async (tx) => {
        const conv = await tx.chatConversation.findUnique({
          where: { id: conversationId },
        });
        if (!conv) {
          throw new NotFoundException('Support conversation not found');
        }
        if (senderRole === 'STUDENT' && conv.studentUserId !== actor.id) {
          throw new ForbiddenException('Students may only access their own conversation');
        }
        if (senderRole === 'STUDENT' && conv.studentBlocked) {
          throw new ForbiddenException({
            code: 'CHAT_BLOCKED',
            message: 'Support chat is currently blocked. Unblock it to send a message.',
          });
        }

        const created = await tx.chatMessage.create({
          data: {
            conversationId: conv.id,
            senderUserId: actor.id,
            senderRole,
            clientMessageId,
            messageType: 'TEXT',
            textContent: sanitizedText,
          },
          include: {
            sender: { select: { profile: { select: { name: true } } } },
            attachments: true,
          },
        });

        const nextStatus: ChatConversationStatus =
          senderRole === 'STUDENT'
            ? conv.status === 'RESOLVED' || conv.status === 'CLOSED'
              ? 'OPEN'
              : conv.status
            : conv.status === 'OPEN'
              ? 'IN_PROGRESS'
              : conv.status;

        const updatedConv = await tx.chatConversation.update({
          where: { id: conv.id },
          data: {
            status: nextStatus,
            lastMessageAt: created.createdAt,
            lastMessagePreview: sanitizedText.slice(0, 140),
            lastMessageSenderRole: senderRole,
            ...(senderRole === 'STUDENT'
              ? { adminUnreadCount: { increment: 1 } }
              : {
                  studentUnreadCount: { increment: 1 },
                  ...(conv.assignedAdminId ? {} : { assignedAdminId: actor.id }),
                }),
          },
        });

        if (senderRole === 'SUPPORT_ADMIN') {
          await this.audit.record(
            {
              actorUserId: actor.id,
              actorRole: actor.role,
              actionType: 'CHAT_ADMIN_REPLY',
              targetResource: 'chat_conversation',
              targetId: conv.id,
              updatedValues: {
                messageId: created.id,
                messageType: created.messageType,
                textLength: sanitizedText.length,
              },
              result: 'SUCCESS',
              requestId: params.requestId ?? 'ws',
            },
            tx,
          );
        }

        return { created, updatedConv };
      });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'P2002') {
        const replayed = await this.prisma.chatMessage.findUnique({
          where: {
            conversationId_senderUserId_clientMessageId: {
              conversationId,
              senderUserId: actor.id,
              clientMessageId,
            },
          },
          include: {
            sender: { select: { profile: { select: { name: true } } } },
            attachments: true,
            conversation: true,
          },
        });
        if (replayed) {
          return {
            message: this.formatMessage(replayed),
            conversation: this.formatConversationUpdate(replayed.conversation),
            idempotentReplay: true,
          };
        }
      }
      throw error;
    }

    const formattedMessage = this.formatMessage(txResult.created);
    const formattedConv = this.formatConversationUpdate(txResult.updatedConv);

    this.logger.log(
      JSON.stringify({
        event: 'chat_message_persisted',
        conversationId: formattedConv.conversationId,
        messageId: formattedMessage.id,
        senderRole,
      }),
    );

    this.publisher.emitMessageNew(formattedConv.studentUserId, formattedMessage);
    this.publisher.emitConversationUpdated(formattedConv);
    this.publisher.emitUnreadUpdated({
      conversationId: formattedConv.conversationId,
      studentUserId: formattedConv.studentUserId,
      studentUnreadCount: formattedConv.studentUnreadCount,
      adminUnreadCount: formattedConv.adminUnreadCount,
    });

    if (
      senderRole === 'SUPPORT_ADMIN' &&
      !formattedConv.isBlocked &&
      this.notificationHooks
    ) {
      try {
        await this.notificationHooks.prepareSupportChatReply({
          conversationId: formattedConv.conversationId,
          studentUserId: formattedConv.studentUserId,
          messageId: formattedMessage.id,
          unreadCount: formattedConv.studentUnreadCount,
        });
      } catch {
        this.logger.warn(
          JSON.stringify({
            event: 'chat_reply_notification_error',
            conversationId: formattedConv.conversationId,
          }),
        );
      }
    }

    return {
      message: formattedMessage,
      conversation: formattedConv,
      idempotentReplay: false,
    };
  }

  async markStudentMessageRead(actor: ChatActor, messageId: string) {
    this.assertStudentActor(actor);
    const target = await this.prisma.chatMessage.findUnique({
      where: { id: messageId },
      include: { conversation: { select: { id: true, studentUserId: true } } },
    });
    if (!target || target.conversation.studentUserId !== actor.id) {
      throw new NotFoundException('Message not found');
    }

    return this.markMessagesReadInternal({
      conversationId: target.conversationId,
      readerUserId: actor.id,
      readerRole: 'STUDENT',
      messageId,
    });
  }

  async markAllStudentMessagesRead(actor: ChatActor) {
    this.assertStudentActor(actor);
    const conv = await this.ensureStudentConversation(actor.id);
    return this.markMessagesReadInternal({
      conversationId: conv.id,
      readerUserId: actor.id,
      readerRole: 'STUDENT',
      readAll: true,
    });
  }

  async markMessagesReadInternal(params: {
    conversationId: string;
    readerUserId: string;
    readerRole: ChatSenderRole;
    messageId?: string;
    readAll?: boolean;
  }) {
    const oppositeRole: ChatSenderRole =
      params.readerRole === 'STUDENT' ? 'SUPPORT_ADMIN' : 'STUDENT';
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const conv = await tx.chatConversation.findUnique({
        where: { id: params.conversationId },
      });
      if (!conv) {
        throw new NotFoundException('Conversation not found');
      }

      let messageFilter: Prisma.ChatMessageWhereInput = {
        conversationId: conv.id,
        senderRole: oppositeRole,
        readAt: null,
      };

      if (params.messageId && !params.readAll) {
        const anchor = await tx.chatMessage.findFirst({
          where: { id: params.messageId, conversationId: conv.id },
          select: { id: true, senderRole: true, createdAt: true },
        });
        if (!anchor) {
          throw new NotFoundException('Message not found');
        }
        messageFilter = {
          id: anchor.id,
          conversationId: conv.id,
          senderRole: oppositeRole,
          readAt: null,
        };
      }

      const unreadTargets = await tx.chatMessage.findMany({
        where: messageFilter,
        select: { id: true },
      });
      const updatedIds = unreadTargets.map((m) => m.id);

      if (updatedIds.length > 0) {
        await tx.chatMessage.updateMany({
          where: { id: { in: updatedIds }, readAt: null },
          data: {
            readAt: now,
            readByUserId: params.readerUserId,
          },
        });
      }

      const remainingUnread = await tx.chatMessage.count({
        where: {
          conversationId: conv.id,
          senderRole: oppositeRole,
          readAt: null,
        },
      });

      const updatedConv = await tx.chatConversation.update({
        where: { id: conv.id },
        data:
          params.readerRole === 'STUDENT'
            ? { studentUnreadCount: remainingUnread }
            : { adminUnreadCount: remainingUnread },
      });

      return { updatedIds, updatedConv };
    });

    const formattedConv = this.formatConversationUpdate(result.updatedConv);
    if (result.updatedIds.length > 0) {
      this.publisher.emitMessageRead(formattedConv.studentUserId, {
        conversationId: formattedConv.conversationId,
        messageIds: result.updatedIds,
        readAt: now.toISOString(),
        readByUserId: params.readerUserId,
        readerRole: params.readerRole,
      });
      this.publisher.emitConversationUpdated(formattedConv);
      this.publisher.emitUnreadUpdated({
        conversationId: formattedConv.conversationId,
        studentUserId: formattedConv.studentUserId,
        studentUnreadCount: formattedConv.studentUnreadCount,
        adminUnreadCount: formattedConv.adminUnreadCount,
      });
    }

    return {
      conversationId: formattedConv.conversationId,
      markedCount: result.updatedIds.length,
      messageIds: result.updatedIds,
      readAt: result.updatedIds.length > 0 ? now.toISOString() : null,
      studentUnreadCount: formattedConv.studentUnreadCount,
      adminUnreadCount: formattedConv.adminUnreadCount,
      unreadCount:
        params.readerRole === 'STUDENT'
          ? formattedConv.studentUnreadCount
          : formattedConv.adminUnreadCount,
    };
  }

  async markMessagesDelivered(params: {
    conversationId: string;
    recipientUserId: string;
    recipientRole: ChatSenderRole;
    messageIds: string[];
  }): Promise<{ updatedIds: string[]; deliveredAt: string | null }> {
    const uniqueIds = Array.from(new Set(params.messageIds)).filter((id) => UUID_REGEX.test(id));
    if (uniqueIds.length === 0) return { updatedIds: [], deliveredAt: null };

    const conv = await this.prisma.chatConversation.findUnique({
      where: { id: params.conversationId },
      select: { id: true, studentUserId: true },
    });
    if (!conv) return { updatedIds: [], deliveredAt: null };
    if (params.recipientRole === 'STUDENT' && conv.studentUserId !== params.recipientUserId) {
      throw new ForbiddenException('Not authorized for this conversation');
    }

    const oppositeRole: ChatSenderRole =
      params.recipientRole === 'STUDENT' ? 'SUPPORT_ADMIN' : 'STUDENT';
    const now = new Date();

    const targets = await this.prisma.chatMessage.findMany({
      where: {
        id: { in: uniqueIds },
        conversationId: conv.id,
        senderRole: oppositeRole,
        deliveredAt: null,
      },
      select: { id: true },
    });
    if (targets.length === 0) return { updatedIds: [], deliveredAt: null };

    const targetIds = targets.map((t) => t.id);
    await this.prisma.chatMessage.updateMany({
      where: { id: { in: targetIds }, deliveredAt: null },
      data: { deliveredAt: now },
    });

    return { updatedIds: targetIds, deliveredAt: now.toISOString() };
  }

  async createStudentReport(actor: ChatActor, dto: CreateChatReportDto) {
    this.assertStudentActor(actor);
    const conv = await this.ensureStudentConversation(actor.id);

    if (dto.messageId) {
      const msg = await this.prisma.chatMessage.findFirst({
        where: { id: dto.messageId, conversationId: conv.id },
        select: { id: true },
      });
      if (!msg) {
        throw new NotFoundException('Reported message not found in your conversation');
      }
    }

    const report = await this.prisma.chatReport.create({
      data: {
        reporterUserId: actor.id,
        conversationId: conv.id,
        messageId: dto.messageId ?? null,
        reason: dto.reason.trim(),
        details: dto.details?.trim() || null,
      },
    });

    return {
      id: report.id,
      conversationId: report.conversationId,
      messageId: report.messageId,
      reason: report.reason,
      status: report.status,
      createdAt: report.createdAt.toISOString(),
    };
  }

  async setStudentBlock(actor: ChatActor, blocked: boolean) {
    this.assertStudentActor(actor);
    const conv = await this.ensureStudentConversation(actor.id);
    const now = new Date();

    const updated = await this.prisma.chatConversation.update({
      where: { id: conv.id },
      data: {
        studentBlocked: blocked,
        studentBlockedAt: blocked ? now : null,
      },
    });

    const formatted = this.formatConversationUpdate(updated);
    this.publisher.emitConversationUpdated(formatted);

    return {
      conversationId: updated.id,
      isBlocked: updated.studentBlocked,
      blockedAt: updated.studentBlockedAt ? updated.studentBlockedAt.toISOString() : null,
    };
  }

  async verifyAdminConversationAccess(actor: ChatActor, conversationId: string) {
    if (actor.role !== 'SUPER_ADMIN' || actor.status !== 'ACTIVE') {
      throw new ForbiddenException('Super Admin authorization required');
    }
    const conv = await this.prisma.chatConversation.findUnique({
      where: { id: conversationId },
    });
    if (!conv) {
      throw new NotFoundException('Support conversation not found');
    }
    return conv;
  }

  // --- Super Admin Website APIs ---

  async adminListConversations(query: AdminChatConversationsQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;

    const search = query.search?.trim();
    const where: Prisma.ChatConversationWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.unreadOnly ? { adminUnreadCount: { gt: 0 } } : {}),
      ...(query.assignedAdminId ? { assignedAdminId: query.assignedAdminId } : {}),
      ...(search
        ? {
            OR: [
              ...(UUID_REGEX.test(search) ? [{ id: search }, { studentUserId: search }] : []),
              { student: { phone: { contains: search, mode: 'insensitive' } } },
              {
                student: {
                  profile: { is: { name: { contains: search, mode: 'insensitive' } } },
                },
              },
              {
                student: {
                  profile: { is: { email: { contains: search, mode: 'insensitive' } } },
                },
              },
            ],
          }
        : {}),
    };

    const [items, total, totalUnreadConversations] = await Promise.all([
      this.prisma.chatConversation.findMany({
        where,
        orderBy: [
          { lastMessageAt: { sort: 'desc', nulls: 'last' } },
          { createdAt: 'desc' },
          { id: 'asc' },
        ],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          student: {
            select: {
              id: true,
              phone: true,
              status: true,
              profile: { select: { name: true, email: true } },
            },
          },
          assignedAdmin: {
            select: {
              id: true,
              profile: { select: { name: true } },
            },
          },
          _count: {
            select: {
              reports: { where: { status: { in: ['OPEN', 'UNDER_REVIEW'] } } },
            },
          },
        },
      }),
      this.prisma.chatConversation.count({ where }),
      this.prisma.chatConversation.count({ where: { adminUnreadCount: { gt: 0 } } }),
    ]);

    return {
      items: items.map((c) => ({
        id: c.id,
        studentUserId: c.studentUserId,
        studentName: c.student.profile?.name ?? 'Guest',
        studentPhoneMasked: maskPhone(c.student.phone),
        studentEmailMasked: maskEmail(c.student.profile?.email),
        studentStatus: c.student.status,
        status: c.status,
        assignedAdminId: c.assignedAdminId,
        assignedAdminName: c.assignedAdmin?.profile?.name ?? null,
        isBlockedByStudent: c.studentBlocked,
        lastMessageAt: c.lastMessageAt ? c.lastMessageAt.toISOString() : null,
        lastMessagePreview: c.lastMessagePreview,
        lastMessageSenderRole: c.lastMessageSenderRole,
        studentUnreadCount: c.studentUnreadCount,
        adminUnreadCount: c.adminUnreadCount,
        openReportCount: c._count.reports,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
      })),
      total,
      totalUnreadConversations,
      page,
      pageSize,
    };
  }

  async adminGetConversation(conversationId: string) {
    const conv = await this.prisma.chatConversation.findUnique({
      where: { id: conversationId },
      include: {
        student: {
          select: {
            id: true,
            phone: true,
            status: true,
            createdAt: true,
            profile: { select: { name: true, email: true } },
          },
        },
        assignedAdmin: {
          select: {
            id: true,
            profile: { select: { name: true } },
          },
        },
        _count: {
          select: {
            messages: true,
            reports: { where: { status: { in: ['OPEN', 'UNDER_REVIEW'] } } },
          },
        },
      },
    });
    if (!conv) {
      throw new NotFoundException('Support conversation not found');
    }

    return {
      id: conv.id,
      studentUserId: conv.studentUserId,
      student: {
        id: conv.student.id,
        name: conv.student.profile?.name ?? 'Guest',
        phoneMasked: maskPhone(conv.student.phone),
        emailMasked: maskEmail(conv.student.profile?.email),
        status: conv.student.status,
        joinedAt: conv.student.createdAt.toISOString(),
      },
      status: conv.status,
      assignedAdminId: conv.assignedAdminId,
      assignedAdminName: conv.assignedAdmin?.profile?.name ?? null,
      isBlockedByStudent: conv.studentBlocked,
      studentBlockedAt: conv.studentBlockedAt ? conv.studentBlockedAt.toISOString() : null,
      lastMessageAt: conv.lastMessageAt ? conv.lastMessageAt.toISOString() : null,
      lastMessagePreview: conv.lastMessagePreview,
      lastMessageSenderRole: conv.lastMessageSenderRole,
      studentUnreadCount: conv.studentUnreadCount,
      adminUnreadCount: conv.adminUnreadCount,
      messageCount: conv._count.messages,
      openReportCount: conv._count.reports,
      createdAt: conv.createdAt.toISOString(),
      updatedAt: conv.updatedAt.toISOString(),
    };
  }

  async adminListMessages(conversationId: string, query: ChatMessagesQueryDto) {
    const conv = await this.prisma.chatConversation.findUnique({
      where: { id: conversationId },
      select: { id: true },
    });
    if (!conv) {
      throw new NotFoundException('Support conversation not found');
    }
    const history = await this.queryConversationMessages(conversationId, query);
    return {
      conversationId,
      ...history,
    };
  }

  async adminMarkConversationRead(actor: User, conversationId: string, requestId: string) {
    const res = await this.markMessagesReadInternal({
      conversationId,
      readerUserId: actor.id,
      readerRole: 'SUPPORT_ADMIN',
      readAll: true,
    });
    if (res.markedCount > 0) {
      await this.audit.record({
        actorUserId: actor.id,
        actorRole: actor.role,
        actionType: 'CHAT_ADMIN_MARK_READ',
        targetResource: 'chat_conversation',
        targetId: conversationId,
        updatedValues: { markedCount: res.markedCount },
        result: 'SUCCESS',
        requestId,
      });
    }
    return res;
  }

  async adminUpdateConversationStatus(
    actor: User,
    conversationId: string,
    dto: AdminUpdateConversationStatusDto,
    requestId: string,
  ) {
    if (dto.status === undefined && dto.assignedAdminId === undefined) {
      throw new BadRequestException('Provide status or assignedAdminId to update');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.chatConversation.findUnique({
        where: { id: conversationId },
      });
      if (!existing) {
        throw new NotFoundException('Support conversation not found');
      }

      if (dto.assignedAdminId) {
        const assignee = await tx.user.findUnique({
          where: { id: dto.assignedAdminId },
          select: { id: true, role: true, status: true },
        });
        if (!assignee || assignee.status !== 'ACTIVE' || assignee.role !== 'SUPER_ADMIN') {
          throw new BadRequestException('Assigned admin must be an active Super Admin');
        }
      }

      const next = await tx.chatConversation.update({
        where: { id: conversationId },
        data: {
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          ...(dto.assignedAdminId !== undefined ? { assignedAdminId: dto.assignedAdminId } : {}),
        },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'CHAT_CONVERSATION_STATUS_UPDATE',
          targetResource: 'chat_conversation',
          targetId: conversationId,
          previousValues: {
            status: existing.status,
            assignedAdminId: existing.assignedAdminId,
          },
          updatedValues: {
            status: next.status,
            assignedAdminId: next.assignedAdminId,
            reason: dto.reason ?? null,
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return next;
    });

    const formatted = this.formatConversationUpdate(updated);
    this.publisher.emitConversationUpdated(formatted);

    return {
      id: updated.id,
      status: updated.status,
      assignedAdminId: updated.assignedAdminId,
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  async adminListReports(query: AdminChatReportsQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const where: Prisma.ChatReportWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.conversationId ? { conversationId: query.conversationId } : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.chatReport.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          reporter: {
            select: {
              id: true,
              phone: true,
              profile: { select: { name: true } },
            },
          },
          reviewedBy: {
            select: {
              id: true,
              profile: { select: { name: true } },
            },
          },
          message: {
            select: {
              id: true,
              senderRole: true,
              messageType: true,
              createdAt: true,
            },
          },
        },
      }),
      this.prisma.chatReport.count({ where }),
    ]);

    return {
      items: items.map((r) => ({
        id: r.id,
        conversationId: r.conversationId,
        messageId: r.messageId,
        reporterUserId: r.reporterUserId,
        reporterName: r.reporter.profile?.name ?? 'Student',
        reporterPhoneMasked: maskPhone(r.reporter.phone),
        reason: r.reason,
        details: r.details,
        status: r.status,
        reviewedByUserId: r.reviewedByUserId,
        reviewedByName: r.reviewedBy?.profile?.name ?? null,
        reviewedAt: r.reviewedAt ? r.reviewedAt.toISOString() : null,
        moderationNotes: r.moderationNotes,
        messageMeta: r.message
          ? {
              id: r.message.id,
              senderRole: r.message.senderRole,
              messageType: r.message.messageType,
              createdAt: r.message.createdAt.toISOString(),
            }
          : null,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
      total,
      page,
      pageSize,
    };
  }

  async adminUpdateReport(
    actor: User,
    reportId: string,
    dto: AdminUpdateChatReportDto,
    requestId: string,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.chatReport.findUnique({ where: { id: reportId } });
      if (!existing) {
        throw new NotFoundException('Chat report not found');
      }

      const next = await tx.chatReport.update({
        where: { id: reportId },
        data: {
          status: dto.status,
          reviewedByUserId: actor.id,
          reviewedAt: new Date(),
          ...(dto.moderationNotes !== undefined ? { moderationNotes: dto.moderationNotes } : {}),
        },
      });

      await this.audit.record(
        {
          actorUserId: actor.id,
          actorRole: actor.role,
          actionType: 'CHAT_REPORT_MODERATE',
          targetResource: 'chat_report',
          targetId: reportId,
          previousValues: { status: existing.status },
          updatedValues: {
            status: next.status,
            hasModerationNotes: Boolean(next.moderationNotes),
          },
          result: 'SUCCESS',
          requestId,
        },
        tx,
      );

      return next;
    });

    return {
      id: updated.id,
      conversationId: updated.conversationId,
      messageId: updated.messageId,
      status: updated.status,
      reviewedByUserId: updated.reviewedByUserId,
      reviewedAt: updated.reviewedAt ? updated.reviewedAt.toISOString() : null,
      moderationNotes: updated.moderationNotes,
      updatedAt: updated.updatedAt.toISOString(),
    };
  }
}
