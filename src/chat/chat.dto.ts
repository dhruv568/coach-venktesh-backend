import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  ChatConversationStatus,
  ChatReportStatus,
} from '../generated/prisma/client.js';

export class ChatMessagesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(160)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  cursor?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  after?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 30;
}

export class SendChatMessageDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  @Matches(/^[a-zA-Z0-9:._-]+$/)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  clientMessageId?: string;

  @IsOptional()
  @IsIn(['TEXT', 'IMAGE', 'DOCUMENT', 'VOICE'])
  messageType?: 'TEXT' | 'IMAGE' | 'DOCUMENT' | 'VOICE';

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  text?: string;
}

export class CreateChatReportDto {
  @IsOptional()
  @IsUUID()
  messageId?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  details?: string;
}

export class BlockChatDto {
  @IsOptional()
  @IsBoolean()
  blocked?: boolean;
}

export class PrepareChatAttachmentUploadDto {
  @IsIn(['IMAGE', 'DOCUMENT', 'VOICE'])
  kind!: 'IMAGE' | 'DOCUMENT' | 'VOICE';

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  fileName!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  mimeType!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50 * 1024 * 1024)
  fileSizeBytes!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(300)
  durationSeconds?: number;
}

export class AdminChatConversationsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  pageSize = 20;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;

  @IsOptional()
  @IsEnum(ChatConversationStatus)
  status?: ChatConversationStatus;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === true || value === 'true' ? true : value === false || value === 'false' ? false : value,
  )
  @IsBoolean()
  unreadOnly?: boolean;

  @IsOptional()
  @IsUUID()
  assignedAdminId?: string;
}

export class AdminUpdateConversationStatusDto {
  @IsOptional()
  @IsEnum(ChatConversationStatus)
  status?: ChatConversationStatus;

  @IsOptional()
  @IsUUID()
  assignedAdminId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  reason?: string;
}

export class AdminChatReportsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  pageSize = 20;

  @IsOptional()
  @IsEnum(ChatReportStatus)
  status?: ChatReportStatus;

  @IsOptional()
  @IsUUID()
  conversationId?: string;
}

export class AdminUpdateChatReportDto {
  @IsEnum(ChatReportStatus)
  status!: ChatReportStatus;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  moderationNotes?: string;
}
