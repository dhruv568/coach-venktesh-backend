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
  BookingStatus,
  CourseVisibility,
  DifficultyLevel,
  EnrollmentStatus,
  LiveSessionAccessType,
  LiveSessionStatus,
  PaymentPurpose,
  PublicationStatus,
  UserRole,
  UserStatus,
} from '../generated/prisma/client.js';

export class AdminPageQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page = 1;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  pageSize = 20;
}

export class AdminUsersQueryDto extends AdminPageQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;

  @IsOptional()
  @IsEnum(UserRole)
  role?: UserRole;

  @IsOptional()
  @IsEnum(UserStatus)
  status?: UserStatus;
}

export class UpdateUserStatusDto {
  @IsEnum(UserStatus)
  status!: UserStatus;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class UpdateUserRoleDto {
  @IsEnum(UserRole)
  role!: UserRole;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class AdminAuthFailuresQueryDto extends AdminPageQueryDto {
  @IsOptional()
  @IsUUID()
  userId?: string;
}

export class AdminCoursesQueryDto extends AdminPageQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @IsEnum(PublicationStatus)
  publicationStatus?: PublicationStatus;

  @IsOptional()
  @IsEnum(CourseVisibility)
  visibility?: CourseVisibility;
}

export class CreateCategoryDto {
  @IsString() @MinLength(2) @MaxLength(100) name!: string;
  @IsString() @MinLength(2) @MaxLength(120) @Matches(/^[a-z0-9-]+$/) slug!: string;
  @IsString() @MinLength(2) @MaxLength(1000) description!: string;
  @IsOptional() @IsInt() @Min(0) @Max(10000) displayOrder?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class UpdateCategoryDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(100) name?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(1000) description?: string;
  @IsOptional() @IsInt() @Min(0) @Max(10000) displayOrder?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class CreateCourseDto {
  @IsUUID() categoryId!: string;
  @IsString() @MinLength(2) @MaxLength(200) title!: string;
  @IsString() @MinLength(2) @MaxLength(220) @Matches(/^[a-z0-9-]+$/) slug!: string;
  @IsString() @MinLength(2) @MaxLength(500) shortDescription!: string;
  @IsString() @MinLength(2) @MaxLength(20000) fullDescription!: string;
  @IsOptional() @IsString() @MaxLength(500) thumbnailReference?: string | null;
  @IsOptional() @IsString() @MaxLength(500) thumbnailUrl?: string | null;
  @IsString() @MinLength(2) @MaxLength(100) instructorName!: string;
  @IsInt() @Min(0) @Max(100000000) priceMinor!: number;
  @IsOptional() @IsInt() @Min(0) @Max(100000000) originalPriceMinor?: number | null;
  @IsOptional() @IsString() @Matches(/^[A-Z]{3}$/) currency?: string;
  @IsOptional() @IsString() @MaxLength(80) validityLabel?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(36500) validityDays?: number | null;
  @IsOptional() @IsString() @MaxLength(80) deliveryLabel?: string | null;
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(['RECORDED', 'LIVE', 'HYBRID', 'SELF_PACED'])
  deliveryMode?: 'RECORDED' | 'LIVE' | 'HYBRID' | 'SELF_PACED' | null;
  @IsOptional() @IsEnum(DifficultyLevel) difficultyLevel?: DifficultyLevel;
  @IsOptional() @IsEnum(CourseVisibility) visibility?: CourseVisibility;
  @IsOptional() @IsBoolean() isFeatured?: boolean;
  @IsOptional() @IsBoolean() isNew?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(25) @IsString({ each: true }) @MaxLength(240, { each: true })
  outcomes?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(25) @IsString({ each: true }) @MaxLength(240, { each: true })
  benefits?: string[];
}

export class UpdateCourseDto {
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(500) shortDescription?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(20000) fullDescription?: string;
  @IsOptional() @IsString() @MaxLength(500) thumbnailReference?: string | null;
  @IsOptional() @IsString() @MaxLength(500) thumbnailUrl?: string | null;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(100) instructorName?: string;
  @IsOptional() @IsInt() @Min(0) @Max(100000000) priceMinor?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100000000) originalPriceMinor?: number | null;
  @IsOptional() @IsString() @Matches(/^[A-Z]{3}$/) currency?: string;
  @IsOptional() @IsString() @MaxLength(80) validityLabel?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(36500) validityDays?: number | null;
  @IsOptional() @IsString() @MaxLength(80) deliveryLabel?: string | null;
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsIn(['RECORDED', 'LIVE', 'HYBRID', 'SELF_PACED'])
  deliveryMode?: 'RECORDED' | 'LIVE' | 'HYBRID' | 'SELF_PACED' | null;
  @IsOptional() @IsEnum(DifficultyLevel) difficultyLevel?: DifficultyLevel;
  @IsOptional() @IsEnum(CourseVisibility) visibility?: CourseVisibility;
  @IsOptional() @IsBoolean() isFeatured?: boolean;
  @IsOptional() @IsBoolean() isNew?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(25) @IsString({ each: true }) @MaxLength(240, { each: true })
  outcomes?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(25) @IsString({ each: true }) @MaxLength(240, { each: true })
  benefits?: string[];
}

export class UpdatePublicationDto {
  @IsIn(['DRAFT', 'PUBLISHED'])
  publicationStatus!: 'DRAFT' | 'PUBLISHED';
}

export class CreateCourseModuleDto {
  @IsString() @MinLength(2) @MaxLength(200) title!: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(10000) displayOrder?: number;
}

export class UpdateCourseModuleDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(10000) displayOrder?: number;
}

export class CreateLessonDto {
  @IsOptional() @IsUUID() moduleId?: string | null;
  @IsString() @MinLength(2) @MaxLength(200) title!: string;
  @IsString() @MinLength(1) @MaxLength(10000) description!: string;
  @IsInt() @Min(0) @Max(86400) durationSeconds!: number;
  @IsOptional() @IsString() @MaxLength(500) thumbnailReference?: string | null;
  @IsOptional() @IsString() @MaxLength(500) thumbnailUrl?: string | null;
  @IsOptional() @IsBoolean() isPreview?: boolean;
  @IsOptional() @IsEnum(PublicationStatus) publicationStatus?: PublicationStatus;
}

export class UpdateLessonDto {
  @IsOptional() @IsUUID() moduleId?: string | null;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(10000) description?: string;
  @IsOptional() @IsInt() @Min(0) @Max(86400) durationSeconds?: number;
  @IsOptional() @IsString() @MaxLength(500) thumbnailReference?: string | null;
  @IsOptional() @IsString() @MaxLength(500) thumbnailUrl?: string | null;
  @IsOptional() @IsBoolean() isPreview?: boolean;
  @IsOptional() @IsEnum(PublicationStatus) publicationStatus?: PublicationStatus;
  @IsOptional() @IsString() @MaxLength(200) videoTitle?: string | null;
  @IsOptional() @IsString() @MaxLength(5000) videoDescription?: string | null;
}

export class CreateMuxUploadDto {
  @IsOptional() @IsString() @MaxLength(200) fileName?: string;
  @IsOptional() @IsString() @MaxLength(100) mimeType?: string;
  @IsOptional() @IsInt() @Min(1) @Max(5368709120) fileSizeBytes?: number;
  @IsOptional() @IsString() @MaxLength(200) videoTitle?: string;
  @IsOptional() @IsString() @MaxLength(5000) videoDescription?: string;
  @IsOptional() @IsBoolean() replaceExisting?: boolean;
  @IsOptional() @IsString() @MaxLength(200) corsOrigin?: string;
}

export class AdminGrantEnrollmentDto {
  @IsUUID() userId!: string;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class AdminUpdateEnrollmentStatusDto {
  @IsEnum(EnrollmentStatus) enrollmentStatus!: EnrollmentStatus;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

export class ArchiveLessonVideoDto {
  @IsOptional() @IsBoolean() deleteRemoteAsset?: boolean;
}

export class ReorderLessonsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsUUID('4', { each: true })
  lessonIds!: string[];
}

export class AdminBookingsQueryDto extends AdminPageQueryDto {
  @IsOptional() @IsEnum(BookingStatus) status?: BookingStatus;
  @IsOptional() @IsUUID() consultationServiceId?: string;
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;
  @IsOptional() @IsString() @MaxLength(40) from?: string;
  @IsOptional() @IsString() @MaxLength(40) to?: string;
}

export class AdminRescheduleBookingDto {
  @IsString() @MaxLength(64) newStartAt!: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

export class AdminUpdateBookingStatusDto {
  @IsIn(['CONFIRMED', 'CANCELLED', 'COMPLETED'])
  status!: 'CONFIRMED' | 'CANCELLED' | 'COMPLETED';

  @IsOptional() @IsString() @MaxLength(500)
  reason?: string;
}

export class AdminCreateConsultationDto {
  @IsString() @MinLength(2) @MaxLength(200) title!: string;
  @IsString() @MinLength(2) @MaxLength(220) @Matches(/^[a-z0-9-]+$/) slug!: string;
  @IsString() @MinLength(2) @MaxLength(5000) description!: string;
  @IsInt() @Min(5) @Max(480) durationMinutes!: number;
  @IsInt() @Min(0) @Max(100000000) priceMinor!: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class AdminUpdateConsultationDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(5000) description?: string;
  @IsOptional() @IsInt() @Min(5) @Max(480) durationMinutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100000000) priceMinor?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class AdminLiveSessionsQueryDto extends AdminPageQueryDto {
  @IsOptional()
  @IsIn(['upcoming', 'completed', 'cancelled', 'all'])
  filter?: 'upcoming' | 'completed' | 'cancelled' | 'all';

  @IsOptional()
  @IsEnum(LiveSessionStatus)
  sessionStatus?: LiveSessionStatus;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;
}

export class AdminCreateLiveSessionDto {
  @IsString() @MinLength(2) @MaxLength(200) title!: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(220) @Matches(/^[a-z0-9-]+$/) slug?: string;
  @IsString() @MinLength(2) @MaxLength(10000) description!: string;
  @IsOptional() @IsString() @MaxLength(500) thumbnailReference?: string | null;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(100) instructorName?: string;
  @IsOptional() @IsString() @MaxLength(160) coachSubtitle?: string | null;
  @IsOptional() @IsString() @MaxLength(200) joiningNote?: string | null;
  @IsString() startAt!: string;
  @IsOptional() @IsString() @MaxLength(64) timezone?: string;
  @IsInt() @Min(5) @Max(480) durationMinutes!: number;
  @IsInt() @Min(1) @Max(100000) capacity!: number;
  @IsEnum(LiveSessionAccessType) accessType!: LiveSessionAccessType;
  @IsOptional() @IsUUID() courseId?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(100000000) priceMinor?: number;
  @IsOptional() @IsEnum(PublicationStatus) publicationStatus?: PublicationStatus;
  @IsOptional() @IsIn(['zoom', 'custom']) mediaProvider?: 'zoom' | 'custom' | null;
  @IsOptional() @IsBoolean() createZoomMeeting?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsUUID('4', { each: true }) eligibleUserIds?: string[];
}

export class AdminUpdateLiveSessionDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(10000) description?: string;
  @IsOptional() @IsString() @MaxLength(500) thumbnailReference?: string | null;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(100) instructorName?: string;
  @IsOptional() @IsString() @MaxLength(160) coachSubtitle?: string | null;
  @IsOptional() @IsString() @MaxLength(200) joiningNote?: string | null;
  @IsOptional() @IsString() startAt?: string;
  @IsOptional() @IsString() @MaxLength(64) timezone?: string;
  @IsOptional() @IsInt() @Min(5) @Max(480) durationMinutes?: number;
  @IsOptional() @IsInt() @Min(1) @Max(100000) capacity?: number;
  @IsOptional() @IsEnum(LiveSessionAccessType) accessType?: LiveSessionAccessType;
  @IsOptional() @IsUUID() courseId?: string | null;
  @IsOptional() @IsEnum(LiveSessionStatus) sessionStatus?: LiveSessionStatus;
  @IsOptional() @IsEnum(PublicationStatus) publicationStatus?: PublicationStatus;
  @IsOptional() @IsInt() @Min(0) @Max(100000000) priceMinor?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsUUID('4', { each: true }) eligibleUserIds?: string[];
}

export class AdminCancelLiveSessionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class AdminConfigureParticipantsDto {
  @IsOptional()
  @IsEnum(LiveSessionAccessType)
  accessType?: LiveSessionAccessType;

  @IsOptional()
  @IsUUID()
  courseId?: string | null;

  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('4', { each: true })
  userIds!: string[];
}

export class AdminZoomMeetingsQueryDto {
  @IsOptional()
  @IsIn(['scheduled', 'live', 'upcoming', 'upcoming_meetings', 'previous_meetings'])
  type?: 'scheduled' | 'live' | 'upcoming' | 'upcoming_meetings' | 'previous_meetings';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  nextPageToken?: string;
}

export class AdminPaymentsQueryDto extends AdminPageQueryDto {
  @IsOptional() @IsIn(['PENDING', 'FAILED', 'CAPTURED', 'RECONCILIATION_REQUIRED'])
  status?: 'PENDING' | 'FAILED' | 'CAPTURED' | 'RECONCILIATION_REQUIRED';
  @IsOptional() @IsEnum(PaymentPurpose) purpose?: PaymentPurpose;
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;
}

export class ExecuteRepairActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  targetId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('4', { each: true })
  incidentIds?: string[];

  @IsOptional()
  @IsString()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @MinLength(5)
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsIn(['MANUAL_ACKNOWLEDGMENT', 'VERIFIED_TECHNICAL_RECOVERY'])
  resolutionType?: 'MANUAL_ACKNOWLEDGMENT' | 'VERIFIED_TECHNICAL_RECOVERY';

  @IsOptional()
  @IsString()
  @Matches(/^[a-zA-Z0-9_-]{8,128}$/)
  idempotencyKey?: string;
}

export class PreviewRepairActionDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  targetId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('4', { each: true })
  incidentIds?: string[];
}

export class AdminAuditLogsQueryDto extends AdminPageQueryDto {
  @IsOptional() @IsString() @MaxLength(100) actionType?: string;
  @IsOptional() @IsString() @MaxLength(100) targetResource?: string;
  @IsOptional() @IsIn(['SUCCESS', 'FAILURE', 'DENIED']) result?: 'SUCCESS' | 'FAILURE' | 'DENIED';
}
