import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Subscription } from 'rxjs';
import type { Namespace, Socket } from 'socket.io';
import { SessionService, type SessionRevocationEvent } from '../auth/services/session.service.js';
import type { ChatConversationStatus, ChatSenderRole } from '../generated/prisma/client.js';

export interface SocketUserContext {
  userId: string;
  sessionId: string;
  role: 'USER' | 'ADMIN' | 'SUPER_ADMIN';
  displayName: string;
  conversationId?: string;
}

export interface ChatMessagePayload {
  id: string;
  conversationId: string;
  senderUserId: string;
  senderRole: ChatSenderRole;
  senderName: string;
  clientMessageId: string;
  messageType: string;
  textContent: string | null;
  attachments: unknown[];
  deliveredAt: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface ConversationUpdatedPayload {
  conversationId: string;
  studentUserId: string;
  status: ChatConversationStatus;
  isBlocked: boolean;
  assignedAdminId: string | null;
  lastMessageAt: string | null;
  lastMessageSenderRole: ChatSenderRole | null;
  studentUnreadCount: number;
  adminUnreadCount: number;
  updatedAt: string;
}

@Injectable()
export class ChatRealtimePublisher implements OnModuleInit, OnModuleDestroy {
  private namespace: Namespace | null = null;
  private readonly socketsBySession = new Map<string, Set<Socket>>();
  private readonly socketsByUser = new Map<string, Set<Socket>>();
  private revocationSub: Subscription | null = null;

  constructor(private readonly sessionService: SessionService) {}

  onModuleInit(): void {
    this.revocationSub = this.sessionService.revocationEvents$.subscribe((event) => {
      this.handleSessionRevoked(event);
    });
  }

  onModuleDestroy(): void {
    this.revocationSub?.unsubscribe();
    this.revocationSub = null;
    this.socketsBySession.clear();
    this.socketsByUser.clear();
    this.namespace = null;
  }

  attachNamespace(namespace: Namespace): void {
    this.namespace = namespace;
  }

  registerSocket(socket: Socket, ctx: SocketUserContext): void {
    socket.data['user'] = ctx;
    let bySession = this.socketsBySession.get(ctx.sessionId);
    if (!bySession) {
      bySession = new Set();
      this.socketsBySession.set(ctx.sessionId, bySession);
    }
    bySession.add(socket);

    let byUser = this.socketsByUser.get(ctx.userId);
    if (!byUser) {
      byUser = new Set();
      this.socketsByUser.set(ctx.userId, byUser);
    }
    byUser.add(socket);
  }

  unregisterSocket(socket: Socket): void {
    const ctx = socket.data['user'] as SocketUserContext | undefined;
    if (!ctx) return;

    const bySession = this.socketsBySession.get(ctx.sessionId);
    if (bySession) {
      bySession.delete(socket);
      if (bySession.size === 0) this.socketsBySession.delete(ctx.sessionId);
    }

    const byUser = this.socketsByUser.get(ctx.userId);
    if (byUser) {
      byUser.delete(socket);
      if (byUser.size === 0) this.socketsByUser.delete(ctx.userId);
    }
  }

  handleSessionRevoked(event: SessionRevocationEvent): void {
    const code =
      event.reason === 'REPLACED'
        ? 'SESSION_REPLACED'
        : event.reason === 'LOGOUT'
          ? 'SESSION_LOGGED_OUT'
          : 'SESSION_REVOKED';

    const targets: Socket[] = [];
    if (event.sessionId) {
      const set = this.socketsBySession.get(event.sessionId);
      if (set) targets.push(...set);
    } else {
      const set = this.socketsByUser.get(event.userId);
      if (set) targets.push(...set);
    }

    for (const socket of targets) {
      socket.emit('auth:error', {
        code,
        message: 'Your session is no longer active.',
      });
      socket.disconnect(true);
    }
  }

  emitMessageNew(studentUserId: string, message: ChatMessagePayload): void {
    if (!this.namespace) return;
    this.namespace
      .to([
        `conversation:${message.conversationId}`,
        `user:${studentUserId}`,
        'admin:support',
      ])
      .emit('message:new', message);
  }

  emitMessageRead(
    studentUserId: string,
    payload: {
      conversationId: string;
      messageIds: string[];
      readAt: string;
      readByUserId: string;
      readerRole: ChatSenderRole;
    },
  ): void {
    if (!this.namespace) return;
    this.namespace
      .to([
        `conversation:${payload.conversationId}`,
        `user:${studentUserId}`,
        'admin:support',
      ])
      .emit('message:read', payload);
  }

  emitConversationUpdated(payload: ConversationUpdatedPayload): void {
    if (!this.namespace) return;
    this.namespace
      .to([
        `conversation:${payload.conversationId}`,
        `user:${payload.studentUserId}`,
        'admin:support',
      ])
      .emit('conversation:updated', payload);
  }

  emitUnreadUpdated(payload: {
    conversationId: string;
    studentUserId: string;
    studentUnreadCount: number;
    adminUnreadCount: number;
  }): void {
    if (!this.namespace) return;
    this.namespace.to(`user:${payload.studentUserId}`).emit('unread:updated', {
      conversationId: payload.conversationId,
      unreadCount: payload.studentUnreadCount,
    });
    this.namespace.to('admin:support').emit('unread:updated', {
      conversationId: payload.conversationId,
      adminUnreadCount: payload.adminUnreadCount,
    });
  }
}
