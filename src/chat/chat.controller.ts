import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard, type AuthenticatedRequest } from '../auth/guards/auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import {
  BlockChatDto,
  ChatMessagesQueryDto,
  CreateChatReportDto,
  PrepareChatAttachmentUploadDto,
  SendChatMessageDto,
} from './chat.dto.js';
import { ChatAttachmentsService } from './chat-attachments.service.js';
import { ChatService, type ChatActor } from './chat.service.js';

@Controller('chat')
@UseGuards(AuthGuard)
export class ChatController {
  constructor(
    private readonly chatService: ChatService,
    private readonly attachments: ChatAttachmentsService,
  ) {}

  private requestId(req: Request): string {
    return (req.res?.locals['requestId'] as string | undefined) ?? 'unknown';
  }

  @Get('conversation')
  getConversation(
    @CurrentUser() user: ChatActor,
    @Query() query: ChatMessagesQueryDto,
  ) {
    return this.chatService.getStudentConversation(user, query);
  }

  @Get('messages')
  listMessages(
    @CurrentUser() user: ChatActor,
    @Query() query: ChatMessagesQueryDto,
  ) {
    return this.chatService.listStudentMessages(user, query);
  }

  @Post('messages')
  @HttpCode(HttpStatus.CREATED)
  sendMessage(
    @CurrentUser() user: ChatActor,
    @Body() dto: SendChatMessageDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.chatService.sendMessage({
      actor: user,
      senderRole: 'STUDENT',
      dto,
      requestId: this.requestId(req),
    });
  }

  @Post('messages/:messageId/read')
  @HttpCode(HttpStatus.OK)
  markMessageRead(
    @CurrentUser() user: ChatActor,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ) {
    return this.chatService.markStudentMessageRead(user, messageId);
  }

  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  markAllRead(@CurrentUser() user: ChatActor) {
    return this.chatService.markAllStudentMessagesRead(user);
  }

  @Get('unread-count')
  getUnreadCount(@CurrentUser() user: ChatActor) {
    return this.chatService.getStudentUnreadCount(user);
  }

  @Post('report')
  @HttpCode(HttpStatus.CREATED)
  report(
    @CurrentUser() user: ChatActor,
    @Body() dto: CreateChatReportDto,
  ) {
    return this.chatService.createStudentReport(user, dto);
  }

  @Put('block')
  @HttpCode(HttpStatus.OK)
  block(
    @CurrentUser() user: ChatActor,
    @Body() dto: BlockChatDto,
  ) {
    return this.chatService.setStudentBlock(user, dto.blocked ?? true);
  }

  @Get('attachments/capabilities')
  getAttachmentCapabilities() {
    return this.attachments.getCapabilities();
  }

  @Post('attachments/upload-url')
  prepareAttachmentUpload(@Body() dto: PrepareChatAttachmentUploadDto) {
    return this.attachments.prepareUpload(dto);
  }

  @Get('attachments/:attachmentId/download')
  downloadAttachment(
    @CurrentUser() user: ChatActor,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
  ) {
    return this.attachments.authorizeDownload(attachmentId, user);
  }
}
