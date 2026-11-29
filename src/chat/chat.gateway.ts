import { HttpException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  type OnGatewayInit,
} from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { SessionService } from '../auth/services/session.service.js';
import { allowedOrigins } from '../config/environment.js';
import { ChatService, type ChatActor } from './chat.service.js';
import {
  ChatRealtimePublisher,
  type SocketUserContext,
} from './chat-realtime.publisher.js';

interface RateBucket {
  count: number;
  resetAt: number;
}

const CONNECT_RATE_WINDOW_MS = 60_000;
const CONNECT_RATE_MAX = 40;
const TYPING_RATE_WINDOW_MS = 60_000;
const TYPING_RATE_MAX = 30;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function extractHandshakeToken(client: Socket): string | null {
  const authObj = client.handshake.auth as Record<string, unknown> | undefined;
  if (authObj && typeof authObj['token'] === 'string' && authObj['token'].trim()) {
    return authObj['token'].trim();
  }
  const authHeader = client.handshake.headers['authorization'];
  if (typeof authHeader === 'string') {
    const parts = authHeader.split(' ');
    if (parts.length === 2 && parts[0]?.toLowerCase() === 'bearer' && parts[1]?.trim()) {
      return parts[1].trim();
    }
  }
  return null;
}

@WebSocketGateway({
  namespace: '/chat',
  cors: {
    origin: true,
    credentials: false,
  },
})
export class ChatGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(ChatGateway.name);
  private readonly connectBuckets = new Map<string, RateBucket>();
  private readonly typingBuckets = new Map<string, RateBucket>();

  constructor(
    private readonly config: ConfigService,
    private readonly sessions: SessionService,
    private readonly chatService: ChatService,
    private readonly publisher: ChatRealtimePublisher,
  ) {}

  afterInit(namespace: Namespace): void {
    this.publisher.attachNamespace(namespace);
  }

  private checkRateBucket(
    map: Map<string, RateBucket>,
    key: string,
    windowMs: number,
    max: number,
  ): boolean {
    const now = Date.now();
    if (map.size > 5000) {
      for (const [k, b] of map.entries()) {
        if (b.resetAt <= now) map.delete(k);
      }
    }
    const bucket = map.get(key);
    if (!bucket || bucket.resetAt <= now) {
      map.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (bucket.count >= max) {
      return false;
    }
    bucket.count += 1;
    return true;
  }

  async handleConnection(client: Socket): Promise<void> {
    const originsRaw = this.config.get<string>('CORS_ALLOWED_ORIGINS') ?? '';
    const origins = allowedOrigins(originsRaw);
    const originHeader = client.handshake.headers['origin'];
    if (typeof originHeader === 'string' && originHeader.length > 0 && !origins.includes(originHeader)) {
      client.emit('auth:error', { code: 'FORBIDDEN_ORIGIN', message: 'Origin not allowed' });
      client.disconnect(true);
      return;
    }

    const clientIp = client.handshake.address || 'unknown';
    if (!this.checkRateBucket(this.connectBuckets, clientIp, CONNECT_RATE_WINDOW_MS, CONNECT_RATE_MAX)) {
      client.emit('auth:error', { code: 'RATE_LIMITED', message: 'Too many connections' });
      client.disconnect(true);
      return;
    }

    const token = extractHandshakeToken(client);
    if (!token) {
      client.emit('auth:error', { code: 'UNAUTHORIZED', message: 'Missing session token' });
      client.disconnect(true);
      return;
    }

    const validated = await this.sessions.validateSessionStatus(token);
    if (!validated.valid) {
      client.emit('auth:error', {
        code: validated.reason,
        message: 'Session is invalid, expired, or revoked',
      });
      client.disconnect(true);
      return;
    }

    const user = validated.user;
    if (user.role !== 'USER' && user.role !== 'SUPER_ADMIN') {
      client.emit('auth:error', {
        code: 'FORBIDDEN',
        message: 'Chat access is restricted to student and Super Admin accounts',
      });
      client.disconnect(true);
      return;
    }

    const ctx: SocketUserContext = {
      userId: user.id,
      sessionId: validated.session.id,
      role: user.role,
      displayName: user.profile?.name ?? (user.role === 'SUPER_ADMIN' ? 'Support Admin' : 'Student'),
    };

    await client.join(`user:${user.id}`);

    if (user.role === 'USER') {
      const conv = await this.chatService.ensureStudentConversation(user.id);
      ctx.conversationId = conv.id;
      await client.join(`conversation:${conv.id}`);
    } else if (user.role === 'SUPER_ADMIN') {
      await client.join('admin:support');
    }

    this.publisher.registerSocket(client, ctx);
    client.emit('chat:connected', {
      userId: ctx.userId,
      role: ctx.role,
      conversationId: ctx.conversationId ?? null,
    });
  }

  handleDisconnect(client: Socket): void {
    this.publisher.unregisterSocket(client);
  }

  private async revalidateActor(client: Socket): Promise<{ ctx: SocketUserContext; actor: ChatActor } | null> {
    const ctx = client.data['user'] as SocketUserContext | undefined;
    const token = extractHandshakeToken(client);
    if (!ctx || !token) {
      client.emit('auth:error', { code: 'UNAUTHORIZED', message: 'Unauthenticated socket' });
      client.disconnect(true);
      return null;
    }

    const validated = await this.sessions.validateSessionStatus(token);
    if (!validated.valid || validated.session.id !== ctx.sessionId) {
      client.emit('auth:error', {
        code: validated.valid ? 'SESSION_REVOKED' : validated.reason,
        message: 'Session is no longer active',
      });
      client.disconnect(true);
      return null;
    }

    if (validated.user.role !== 'USER' && validated.user.role !== 'SUPER_ADMIN') {
      client.emit('auth:error', { code: 'FORBIDDEN', message: 'Insufficient permissions' });
      client.disconnect(true);
      return null;
    }

    return { ctx, actor: validated.user };
  }

  private safeSocketError(error: unknown): { ok: false; code: string; message: string } {
    if (error instanceof HttpException) {
      const status = error.getStatus();
      const resp = error.getResponse();
      const code =
        typeof resp === 'object' && resp !== null && 'code' in resp && typeof resp.code === 'string'
          ? resp.code
          : status === 429
            ? 'RATE_LIMITED'
            : status === 403
              ? 'FORBIDDEN'
              : status === 404
                ? 'NOT_FOUND'
                : status === 503
                  ? 'ATTACHMENTS_DISABLED'
                  : 'BAD_REQUEST';
      const msg =
        typeof resp === 'object' && resp !== null && 'message' in resp && typeof resp.message === 'string'
          ? resp.message
          : error.message;
      return { ok: false, code, message: msg };
    }
    return { ok: false, code: 'INTERNAL_ERROR', message: 'Unable to process chat request' };
  }

  @SubscribeMessage('conversation:join')
  async handleJoinConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: string } | undefined,
  ) {
    const auth = await this.revalidateActor(client);
    if (!auth) return { ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' };

    if (auth.ctx.role === 'USER') {
      const ownId = auth.ctx.conversationId;
      if (body?.conversationId && body.conversationId !== ownId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Cannot access another student conversation' };
      }
      if (ownId) await client.join(`conversation:${ownId}`);
      return { ok: true, conversationId: ownId ?? null };
    }

    const targetId = body?.conversationId?.trim();
    if (!targetId || !UUID_REGEX.test(targetId)) {
      return { ok: false, code: 'BAD_REQUEST', message: 'Valid conversationId is required' };
    }

    try {
      await this.chatService.verifyAdminConversationAccess(auth.actor, targetId);
      await client.join(`conversation:${targetId}`);
      return { ok: true, conversationId: targetId };
    } catch (error) {
      return this.safeSocketError(error);
    }
  }

  @SubscribeMessage('message:send')
  async handleMessageSend(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    body: {
      conversationId?: string;
      clientMessageId?: string;
      text?: string;
      messageType?: 'TEXT' | 'IMAGE' | 'DOCUMENT' | 'VOICE';
    },
  ) {
    const auth = await this.revalidateActor(client);
    if (!auth) return { ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' };

    const senderRole = auth.ctx.role === 'SUPER_ADMIN' ? 'SUPPORT_ADMIN' : 'STUDENT';
    const conversationId =
      senderRole === 'STUDENT' ? body?.conversationId : body?.conversationId?.trim();

    if (senderRole === 'SUPPORT_ADMIN' && (!conversationId || !UUID_REGEX.test(conversationId))) {
      return { ok: false, code: 'BAD_REQUEST', message: 'Valid conversationId is required' };
    }

    try {
      const result = await this.chatService.sendMessage({
        actor: auth.actor,
        senderRole,
        conversationId,
        dto: {
          clientMessageId: body?.clientMessageId,
          text: body?.text,
          messageType: body?.messageType,
        },
        requestId: `ws:${client.id}`,
      });

      const ackPayload = {
        ok: true,
        clientMessageId: result.message.clientMessageId,
        messageId: result.message.id,
        conversationId: result.message.conversationId,
        createdAt: result.message.createdAt,
        deliveredAt: result.message.deliveredAt,
        readAt: result.message.readAt,
        idempotentReplay: result.idempotentReplay,
      };
      client.emit('message:ack', ackPayload);
      return ackPayload;
    } catch (error) {
      const errPayload = this.safeSocketError(error);
      this.logger.warn(
        JSON.stringify({
          event: 'ws_message_send_rejected',
          userId: auth.ctx.userId,
          code: errPayload.code,
        }),
      );
      return errPayload;
    }
  }

  @SubscribeMessage('message:read')
  async handleMessageRead(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    body: { conversationId?: string; messageId?: string; readAll?: boolean } | undefined,
  ) {
    const auth = await this.revalidateActor(client);
    if (!auth) return { ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' };

    const readerRole = auth.ctx.role === 'SUPER_ADMIN' ? 'SUPPORT_ADMIN' : 'STUDENT';
    let conversationId = auth.ctx.conversationId;

    if (readerRole === 'STUDENT') {
      if (body?.conversationId && body.conversationId !== conversationId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Cannot access another student conversation' };
      }
      if (!conversationId) {
        const conv = await this.chatService.ensureStudentConversation(auth.ctx.userId);
        conversationId = conv.id;
      }
    } else {
      conversationId = body?.conversationId?.trim();
      if (!conversationId || !UUID_REGEX.test(conversationId)) {
        return { ok: false, code: 'BAD_REQUEST', message: 'Valid conversationId is required' };
      }
    }

    if (body?.messageId && !UUID_REGEX.test(body.messageId)) {
      return { ok: false, code: 'BAD_REQUEST', message: 'Invalid messageId' };
    }

    try {
      const res = await this.chatService.markMessagesReadInternal({
        conversationId,
        readerUserId: auth.ctx.userId,
        readerRole,
        messageId: body?.messageId,
        readAll: body?.readAll ?? !body?.messageId,
      });
      return { ok: true, ...res };
    } catch (error) {
      return this.safeSocketError(error);
    }
  }

  @SubscribeMessage('message:delivered')
  async handleMessageDelivered(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: string; messageIds?: string[] } | undefined,
  ) {
    const auth = await this.revalidateActor(client);
    if (!auth) return { ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' };

    const recipientRole = auth.ctx.role === 'SUPER_ADMIN' ? 'SUPPORT_ADMIN' : 'STUDENT';
    const conversationId =
      recipientRole === 'STUDENT' ? auth.ctx.conversationId : body?.conversationId?.trim();
    if (!conversationId || !UUID_REGEX.test(conversationId)) {
      return { ok: false, code: 'BAD_REQUEST', message: 'Valid conversationId is required' };
    }
    if (!Array.isArray(body?.messageIds) || body.messageIds.length === 0) {
      return { ok: true, updatedIds: [] };
    }

    try {
      const res = await this.chatService.markMessagesDelivered({
        conversationId,
        recipientUserId: auth.ctx.userId,
        recipientRole,
        messageIds: body.messageIds.slice(0, 100),
      });
      return { ok: true, ...res };
    } catch (error) {
      return this.safeSocketError(error);
    }
  }

  private async handleTyping(
    client: Socket,
    isTyping: boolean,
    body: { conversationId?: string } | undefined,
  ) {
    const auth = await this.revalidateActor(client);
    if (!auth) return { ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' };

    if (!this.checkRateBucket(this.typingBuckets, auth.ctx.userId, TYPING_RATE_WINDOW_MS, TYPING_RATE_MAX)) {
      return { ok: false, code: 'RATE_LIMITED', message: 'Typing indicator rate limit exceeded' };
    }

    const senderRole = auth.ctx.role === 'SUPER_ADMIN' ? 'SUPPORT_ADMIN' : 'STUDENT';
    let conversationId = auth.ctx.conversationId;

    if (senderRole === 'STUDENT') {
      if (body?.conversationId && body.conversationId !== conversationId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Cannot access another student conversation' };
      }
    } else {
      conversationId = body?.conversationId?.trim();
      if (!conversationId || !UUID_REGEX.test(conversationId)) {
        return { ok: false, code: 'BAD_REQUEST', message: 'Valid conversationId is required' };
      }
      try {
        await this.chatService.verifyAdminConversationAccess(auth.actor, conversationId);
      } catch (error) {
        return this.safeSocketError(error);
      }
    }

    if (!conversationId) {
      return { ok: false, code: 'NOT_FOUND', message: 'Conversation not found' };
    }

    const payload = {
      conversationId,
      userId: auth.ctx.userId,
      senderRole,
      isTyping,
      at: new Date().toISOString(),
    };
    if (senderRole === 'STUDENT') {
      client
        .to([`conversation:${conversationId}`, 'admin:support'])
        .emit(isTyping ? 'typing:start' : 'typing:stop', payload);
    } else {
      const conv = await this.chatService.verifyAdminConversationAccess(auth.actor, conversationId);
      client
        .to([`conversation:${conversationId}`, `user:${conv.studentUserId}`])
        .emit(isTyping ? 'typing:start' : 'typing:stop', payload);
    }

    return { ok: true };
  }

  @SubscribeMessage('typing:start')
  handleTypingStart(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: string } | undefined,
  ) {
    return this.handleTyping(client, true, body);
  }

  @SubscribeMessage('typing:stop')
  handleTypingStop(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId?: string } | undefined,
  ) {
    return this.handleTyping(client, false, body);
  }
}
