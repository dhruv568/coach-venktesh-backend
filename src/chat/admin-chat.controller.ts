import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import type { User } from '../generated/prisma/client.js';
import { AuthGuard } from '../auth/guards/auth.guard.js';
import { PermissionsGuard } from '../auth/guards/permissions.guard.js';
import { RecentAuthGuard } from '../auth/guards/recent-auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequirePermissions } from '../auth/decorators/permissions.decorator.js';
import {
  AdminChatConversationsQueryDto,
  AdminChatReportsQueryDto,
  AdminUpdateChatReportDto,
  AdminUpdateConversationStatusDto,
  ChatMessagesQueryDto,
  SendChatMessageDto,
} from './chat.dto.js';
import { ChatService, type ChatActor } from './chat.service.js';

@Controller('admin/chat')
@UseGuards(AuthGuard, PermissionsGuard, RecentAuthGuard)
export class AdminChatController {
  constructor(private readonly chatService: ChatService) {}

  private requestId(req: Request): string {
    return (req.res?.locals['requestId'] as string | undefined) ?? 'unknown';
  }

  @Get('conversations')
  @RequirePermissions('chat:read')
  listConversations(@Query() query: AdminChatConversationsQueryDto) {
    return this.chatService.adminListConversations(query);
  }

  @Get('conversations/:id')
  @RequirePermissions('chat:read')
  getConversation(@Param('id', ParseUUIDPipe) id: string) {
    return this.chatService.adminGetConversation(id);
  }

  @Get('conversations/:id/messages')
  @RequirePermissions('chat:read')
  listConversationMessages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ChatMessagesQueryDto,
  ) {
    return this.chatService.adminListMessages(id, query);
  }

  @Post('conversations/:id/messages')
  @RequirePermissions('chat:reply')
  @HttpCode(HttpStatus.CREATED)
  sendAdminReply(
    @CurrentUser() actor: ChatActor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendChatMessageDto,
    @Req() req: Request,
  ) {
    return this.chatService.sendMessage({
      actor,
      senderRole: 'SUPPORT_ADMIN',
      conversationId: id,
      dto,
      requestId: this.requestId(req),
    });
  }

  @Post('conversations/:id/read')
  @RequirePermissions('chat:read')
  @HttpCode(HttpStatus.OK)
  markConversationRead(
    @CurrentUser() actor: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
  ) {
    return this.chatService.adminMarkConversationRead(actor, id, this.requestId(req));
  }

  @Patch('conversations/:id/status')
  @RequirePermissions('chat:moderate')
  updateConversationStatus(
    @CurrentUser() actor: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminUpdateConversationStatusDto,
    @Req() req: Request,
  ) {
    return this.chatService.adminUpdateConversationStatus(actor, id, dto, this.requestId(req));
  }

  @Get('reports')
  @RequirePermissions('chat:read')
  listReports(@Query() query: AdminChatReportsQueryDto) {
    return this.chatService.adminListReports(query);
  }

  @Patch('reports/:id')
  @RequirePermissions('chat:moderate')
  updateReport(
    @CurrentUser() actor: User,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminUpdateChatReportDto,
    @Req() req: Request,
  ) {
    return this.chatService.adminUpdateReport(actor, id, dto, this.requestId(req));
  }
}
