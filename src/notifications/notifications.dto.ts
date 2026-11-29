import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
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
  NotificationAudienceType,
  NotificationCampaignStatus,
  NotificationCategory,
} from '../generated/prisma/client.js';

export class RegisterDeviceTokenDto {
  @IsString()
  @MinLength(20)
  @MaxLength(512)
  @Matches(/^[^\s\r\n]+$/)
  token!: string;

  @IsIn(['android', 'ios', 'ANDROID', 'IOS'])
  platform!: 'android' | 'ios' | 'ANDROID' | 'IOS';

  @IsOptional()
  @IsBoolean()
  notificationsEnabled?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  appVersion?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  deviceLabel?: string;
}

export class UnregisterDeviceTokenDto {
  @IsString()
  @MinLength(20)
  @MaxLength(512)
  @Matches(/^[^\s\r\n]+$/)
  token!: string;

  @IsOptional()
  @IsIn(['android', 'ios', 'ANDROID', 'IOS'])
  platform?: 'android' | 'ios' | 'ANDROID' | 'IOS';
}

export class UserNotificationFeedQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  pageSize = 20;
}

export class AdminNotificationCampaignInputDto {
  @IsEnum(NotificationCategory)
  category!: NotificationCategory;

  @IsEnum(NotificationAudienceType)
  audienceType!: NotificationAudienceType;

  @IsOptional()
  @IsIn(['COURSE', 'LIVE_SESSION', 'BOOKING'])
  entityType?: 'COURSE' | 'LIVE_SESSION' | 'BOOKING' | null;

  @IsOptional()
  @IsUUID()
  entityId?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsUUID('4', { each: true })
  userIds?: string[];

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  title!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(500)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  body!: string;

  @IsOptional()
  @IsIn(['live_classes', 'courses', 'bookings', 'announcements'])
  channelId?: 'live_classes' | 'courses' | 'bookings' | 'announcements';

  @IsOptional()
  @IsString()
  @MaxLength(200)
  @Matches(/^\/[a-zA-Z0-9/_-]*$/)
  route?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  scheduledFor?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^[a-zA-Z0-9:_-]{8,128}$/)
  idempotencyKey?: string;
}

export class AdminNotificationsQueryDto {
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
  @IsEnum(NotificationCampaignStatus)
  status?: NotificationCampaignStatus;

  @IsOptional()
  @IsEnum(NotificationCategory)
  category?: NotificationCategory;

  @IsOptional()
  @IsEnum(NotificationAudienceType)
  audienceType?: NotificationAudienceType;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;
}
