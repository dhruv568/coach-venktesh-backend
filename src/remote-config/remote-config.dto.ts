import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export type BannerActionType = 'route' | 'course' | 'booking' | 'live_session' | 'external_url';

export interface RemoteBanner {
  id: string;
  title: string;
  subtitle: string;
  description?: string;
  ctaLabel: string;
  ctaRoute: string;
  imageUrl?: string | null;
  active: boolean;
  order: number;
  actionType?: BannerActionType;
  actionTarget?: string | null;
  aspectRatio?: number | null;
  publishStartAt?: string | null;
  publishEndAt?: string | null;
}

export interface HomeCategory {
  id: string;
  title: string;
  subtitle: string;
  route: string;
  iconKey: string;
  order: number;
  visible: boolean;
}

export interface RemoteTestimonial {
  id: string;
  studentName: string;
  quote: string;
  testimonial?: string;
  rating: number;
  avatarUrl?: string | null;
  photoUrl?: string | null;
  active: boolean;
  order: number;
  consentGiven?: boolean;
}

export interface RemoteSocialLinks {
  instagramUrl: string;
  youtubeUrl: string;
  facebookUrl: string;
  websiteUrl: string;
}

export interface RemoteAnnouncement {
  id: string;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'highlight';
  active: boolean;
}

export interface PromotionalSection {
  id: string;
  title: string;
  subtitle: string;
  ctaLabel: string;
  ctaRoute: string;
  active: boolean;
}

export interface PlatformUpdateConfig {
  recommendedVersion: string;
  minimumSupportedVersion: string;
  updateMode: 'NONE' | 'OPTIONAL' | 'MANDATORY';
  releaseNotes: string;
  storeUrl: string;
}

export interface RemoteConfigPayload {
  banners: RemoteBanner[];
  announcements: RemoteAnnouncement[];
  homeCategories: HomeCategory[];
  featuredCourseIds: string[];
  testimonials: RemoteTestimonial[];
  socialLinks: RemoteSocialLinks;
  welcomeMessage: {
    title: string;
    subtitle: string;
    body: string;
  };
  supportContact: {
    email: string;
    phone: string;
    whatsapp: string;
    hours: string;
    helpText: string;
  };
  sections: {
    coursesVisible: boolean;
    consultationsVisible: boolean;
    liveClassesVisible: boolean;
    promotionalSections: PromotionalSection[];
  };
  maintenance: {
    enabled: boolean;
    title: string;
    message: string;
    estimatedReturnAt: string | null;
  };
  featureFlags: {
    courses_enabled: boolean;
    bookings_enabled: boolean;
    live_classes_enabled: boolean;
    notifications_enabled: boolean;
    maintenance_mode: boolean;
  };
  appUpdates: {
    android: PlatformUpdateConfig;
    ios: PlatformUpdateConfig;
    updateMessage: string;
  };
}

export const DEFAULT_HOME_CATEGORIES: HomeCategory[] = [
  {
    id: 'my_learning',
    title: 'My Learning',
    subtitle: 'Continue your spiritual path',
    route: '/courses/learning',
    iconKey: 'learning',
    order: 0,
    visible: true,
  },
  {
    id: 'live_sessions',
    title: 'Live Sessions',
    subtitle: 'Join guided Zoom healing',
    route: '/live',
    iconKey: 'live',
    order: 1,
    visible: true,
  },
  {
    id: 'all_courses',
    title: 'All Courses',
    subtitle: 'Explore guided programs',
    route: '/courses',
    iconKey: 'courses',
    order: 2,
    visible: true,
  },
  {
    id: 'book_session',
    title: 'Book Session',
    subtitle: '1-on-1 spiritual guidance',
    route: '/bookings/services',
    iconKey: 'book',
    order: 3,
    visible: true,
  },
  {
    id: 'meditation',
    title: 'Meditation',
    subtitle: 'Stillness & inner calm',
    route: '/courses?category=Meditation',
    iconKey: 'meditation',
    order: 4,
    visible: true,
  },
  {
    id: 'my_bookings',
    title: 'My Bookings',
    subtitle: 'Manage scheduled sessions',
    route: '/bookings',
    iconKey: 'bookings',
    order: 5,
    visible: true,
  },
];

export const DEFAULT_REMOTE_CONFIG: RemoteConfigPayload = {
  banners: [
    {
      id: 'hero-default',
      title: 'Begin Your Spiritual Journey',
      subtitle: 'Discover healing sessions, guided courses and divine transformation.',
      description: 'Discover healing sessions, guided courses and divine transformation.',
      ctaLabel: 'Explore Courses',
      ctaRoute: '/courses',
      imageUrl: null,
      active: true,
      order: 0,
      actionType: 'route',
      actionTarget: '/courses',
      aspectRatio: 16 / 9,
      publishStartAt: null,
      publishEndAt: null,
    },
  ],
  announcements: [],
  homeCategories: DEFAULT_HOME_CATEGORIES,
  featuredCourseIds: [],
  testimonials: [],
  socialLinks: {
    instagramUrl: '',
    youtubeUrl: '',
    facebookUrl: '',
    websiteUrl: '',
  },
  welcomeMessage: {
    title: 'Welcome to Divine Healing',
    subtitle: 'Spiritual Angel Healer',
    body: 'A calm space for guided courses, personal reflection, and spiritual consultations.',
  },
  supportContact: {
    email: '',
    phone: '',
    whatsapp: '',
    hours: 'Mon-Sat, 9:00 AM - 6:00 PM IST',
    helpText: 'Support contact details will appear here once configured.',
  },
  sections: {
    coursesVisible: true,
    consultationsVisible: true,
    liveClassesVisible: true,
    promotionalSections: [],
  },
  maintenance: {
    enabled: false,
    title: 'Scheduled Maintenance',
    message: 'We are performing brief system maintenance. Please check back shortly.',
    estimatedReturnAt: null,
  },
  featureFlags: {
    courses_enabled: true,
    bookings_enabled: true,
    live_classes_enabled: true,
    notifications_enabled: false,
    maintenance_mode: false,
  },
  appUpdates: {
    android: {
      recommendedVersion: '1.0.0',
      minimumSupportedVersion: '1.0.0',
      updateMode: 'NONE',
      releaseNotes: '',
      storeUrl: '',
    },
    ios: {
      recommendedVersion: '1.0.0',
      minimumSupportedVersion: '1.0.0',
      updateMode: 'NONE',
      releaseNotes: '',
      storeUrl: '',
    },
    updateMessage: 'A new version of Coach Dr. Venktesh is available.',
  },
};

const APPROVED_INTERNAL_ROUTE_REGEX =
  /^\/(home(\/(live(\/[a-zA-Z0-9_-]{1,64})?|downloads|notifications|courses?|service\/[a-zA-Z0-9_-]{1,64}|course\/[a-zA-Z0-9_-]{1,64}|session\/[a-zA-Z0-9_-]{1,64}))?|courses(\?(category=[a-zA-Z0-9 %._-]{1,80})|\/(learning|course\/[a-zA-Z0-9_-]{1,64}(\/lessons(\/[a-zA-Z0-9_-]{1,64})?)?))?|bookings(\/(services(\/[a-zA-Z0-9_-]{1,64})?|confirmation\/[a-zA-Z0-9_-]{1,64}|details\/[a-zA-Z0-9_-]{1,64}))?|profile(\/(edit|settings|schedule|info\/(about|help|privacy|terms)))?|live|chat)$/;

export function isApprovedInternalRoute(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160) return false;
  if (trimmed.includes('..') || trimmed.includes('//') || /[\r\n<>]/.test(trimmed)) return false;
  return APPROVED_INTERNAL_ROUTE_REGEX.test(trimmed);
}

const trimString = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class RemoteBannerDto implements RemoteBanner {
  @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[a-zA-Z0-9_-]+$/) id!: string;
  @IsString() @MaxLength(120) @Transform(trimString) title!: string;
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) subtitle = '';
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) description?: string;
  @IsOptional() @IsString() @MaxLength(60) @Transform(trimString) ctaLabel = 'Explore Courses';
  @IsOptional() @IsString() @MaxLength(160) @Transform(trimString) ctaRoute = '/courses';
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) imageUrl?: string | null;
  @IsBoolean() active!: boolean;
  @IsInt() @Min(0) @Max(100) order!: number;
  @IsOptional()
  @IsIn(['route', 'course', 'booking', 'live_session', 'external_url'])
  actionType?: BannerActionType;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) actionTarget?: string | null;
  @IsOptional() @IsNumber() @Min(0.2) @Max(5) aspectRatio?: number | null;
  @IsOptional() @IsString() @MaxLength(64) publishStartAt?: string | null;
  @IsOptional() @IsString() @MaxLength(64) publishEndAt?: string | null;
}

export class CreateBannerDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[a-zA-Z0-9_-]+$/) id?: string;
  @IsString() @MaxLength(120) @Transform(trimString) title!: string;
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) subtitle?: string;
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) description?: string;
  @IsOptional() @IsString() @MaxLength(60) @Transform(trimString) ctaLabel?: string;
  @IsOptional() @IsString() @MaxLength(160) @Transform(trimString) ctaRoute?: string;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) imageUrl?: string | null;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(100) order?: number;
  @IsOptional()
  @IsIn(['route', 'course', 'booking', 'live_session', 'external_url'])
  actionType?: BannerActionType;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) actionTarget?: string | null;
  @IsOptional() @IsNumber() @Min(0.2) @Max(5) aspectRatio?: number | null;
  @IsOptional() @IsString() @MaxLength(64) publishStartAt?: string | null;
  @IsOptional() @IsString() @MaxLength(64) publishEndAt?: string | null;
  @IsOptional() @IsString() @MaxLength(500) changeSummary?: string;
}

export class UpdateBannerDto {
  @IsOptional() @IsString() @MaxLength(120) @Transform(trimString) title?: string;
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) subtitle?: string;
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) description?: string;
  @IsOptional() @IsString() @MaxLength(60) @Transform(trimString) ctaLabel?: string;
  @IsOptional() @IsString() @MaxLength(160) @Transform(trimString) ctaRoute?: string;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) imageUrl?: string | null;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(100) order?: number;
  @IsOptional()
  @IsIn(['route', 'course', 'booking', 'live_session', 'external_url'])
  actionType?: BannerActionType;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) actionTarget?: string | null;
  @IsOptional() @IsNumber() @Min(0.2) @Max(5) aspectRatio?: number | null;
  @IsOptional() @IsString() @MaxLength(64) publishStartAt?: string | null;
  @IsOptional() @IsString() @MaxLength(64) publishEndAt?: string | null;
  @IsOptional() @IsString() @MaxLength(500) changeSummary?: string;
}

export class ReplaceBannersDto {
  @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => RemoteBannerDto)
  banners!: RemoteBannerDto[];
  @IsOptional() @IsString() @MaxLength(500) changeSummary?: string;
}

export class HomeCategoryDto implements HomeCategory {
  @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[a-zA-Z0-9_-]+$/) id!: string;
  @IsString() @MinLength(1) @MaxLength(60) @Transform(trimString) title!: string;
  @IsString() @MaxLength(120) @Transform(trimString) subtitle!: string;
  @IsString() @MaxLength(160) @Transform(trimString) route!: string;
  @IsString() @MinLength(1) @MaxLength(40) @Matches(/^[a-z0-9_-]+$/) iconKey!: string;
  @IsInt() @Min(0) @Max(100) order!: number;
  @IsBoolean() visible!: boolean;
}

export class ReplaceHomeCategoriesDto {
  @IsArray() @ArrayMaxSize(24) @ValidateNested({ each: true }) @Type(() => HomeCategoryDto)
  homeCategories!: HomeCategoryDto[];
  @IsOptional() @IsString() @MaxLength(500) changeSummary?: string;
}

export class UpdateFeaturedCoursesDto {
  @IsArray() @ArrayMaxSize(50) @IsUUID('4', { each: true })
  featuredCourseIds!: string[];
  @IsOptional() @IsString() @MaxLength(500) changeSummary?: string;
}

export class RemoteTestimonialDto implements RemoteTestimonial {
  @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[a-zA-Z0-9_-]+$/) id!: string;
  @IsString() @MinLength(1) @MaxLength(80) @Transform(trimString) studentName!: string;
  @IsOptional() @IsString() @MaxLength(600) @Transform(trimString) quote = '';
  @IsOptional() @IsString() @MaxLength(600) @Transform(trimString) testimonial?: string;
  @IsInt() @Min(1) @Max(5) rating!: number;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) avatarUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) photoUrl?: string | null;
  @IsBoolean() active!: boolean;
  @IsInt() @Min(0) @Max(100) order!: number;
  @IsOptional() @IsBoolean() consentGiven?: boolean;
}

export class CreateTestimonialDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[a-zA-Z0-9_-]+$/) id?: string;
  @IsString() @MinLength(1) @MaxLength(80) @Transform(trimString) studentName!: string;
  @IsOptional() @IsString() @MaxLength(600) @Transform(trimString) quote?: string;
  @IsOptional() @IsString() @MaxLength(600) @Transform(trimString) testimonial?: string;
  @IsOptional() @IsInt() @Min(1) @Max(5) rating?: number;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) avatarUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) photoUrl?: string | null;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(100) order?: number;
  @IsBoolean() consentGiven!: boolean;
  @IsOptional() @IsString() @MaxLength(500) changeSummary?: string;
}

export class UpdateTestimonialDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(80) @Transform(trimString) studentName?: string;
  @IsOptional() @IsString() @MaxLength(600) @Transform(trimString) quote?: string;
  @IsOptional() @IsString() @MaxLength(600) @Transform(trimString) testimonial?: string;
  @IsOptional() @IsInt() @Min(1) @Max(5) rating?: number;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) avatarUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(500) @Transform(trimString) photoUrl?: string | null;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(100) order?: number;
  @IsOptional() @IsBoolean() consentGiven?: boolean;
  @IsOptional() @IsString() @MaxLength(500) changeSummary?: string;
}

export class ReplaceTestimonialsDto {
  @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => RemoteTestimonialDto)
  testimonials!: RemoteTestimonialDto[];
  @IsOptional() @IsString() @MaxLength(500) changeSummary?: string;
}

export class RemoteSocialLinksDto implements RemoteSocialLinks {
  @IsString() @MaxLength(300) @Transform(trimString) instagramUrl = '';
  @IsString() @MaxLength(300) @Transform(trimString) youtubeUrl = '';
  @IsString() @MaxLength(300) @Transform(trimString) facebookUrl = '';
  @IsString() @MaxLength(300) @Transform(trimString) websiteUrl = '';
}

export class UpdateSocialLinksDto {
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) instagramUrl?: string;
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) youtubeUrl?: string;
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) facebookUrl?: string;
  @IsOptional() @IsString() @MaxLength(300) @Transform(trimString) websiteUrl?: string;
  @IsOptional() @IsString() @MaxLength(500) changeSummary?: string;
}

export class RemoteAnnouncementDto implements RemoteAnnouncement {
  @IsString() @MaxLength(64) id!: string;
  @IsString() @MaxLength(120) title!: string;
  @IsString() @MaxLength(500) body!: string;
  @IsIn(['info', 'warning', 'highlight']) severity!: 'info' | 'warning' | 'highlight';
  @IsBoolean() active!: boolean;
}

export class PromotionalSectionDto implements PromotionalSection {
  @IsString() @MaxLength(64) id!: string;
  @IsString() @MaxLength(120) title!: string;
  @IsString() @MaxLength(300) subtitle!: string;
  @IsString() @MaxLength(60) ctaLabel!: string;
  @IsString() @MaxLength(120) @Matches(/^\/[a-zA-Z0-9/_-]*$/) ctaRoute!: string;
  @IsBoolean() active!: boolean;
}

export class WelcomeMessageDto {
  @IsString() @MaxLength(120) title!: string;
  @IsString() @MaxLength(120) subtitle!: string;
  @IsString() @MaxLength(500) body!: string;
}

export class SupportContactDto {
  @IsString() @MaxLength(200) email!: string;
  @IsString() @MaxLength(40) phone!: string;
  @IsString() @MaxLength(40) whatsapp!: string;
  @IsString() @MaxLength(120) hours!: string;
  @IsString() @MaxLength(500) helpText!: string;
}

export class SectionsConfigDto {
  @IsBoolean() coursesVisible!: boolean;
  @IsBoolean() consultationsVisible!: boolean;
  @IsBoolean() liveClassesVisible!: boolean;
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PromotionalSectionDto)
  promotionalSections!: PromotionalSectionDto[];
}

export class MaintenanceConfigDto {
  @IsBoolean() enabled!: boolean;
  @IsString() @MaxLength(120) title!: string;
  @IsString() @MaxLength(500) message!: string;
  @IsOptional() @IsString() @MaxLength(64) estimatedReturnAt!: string | null;
}

export class FeatureFlagsDto {
  @IsBoolean() courses_enabled!: boolean;
  @IsBoolean() bookings_enabled!: boolean;
  @IsBoolean() live_classes_enabled!: boolean;
  @IsBoolean() notifications_enabled!: boolean;
  @IsBoolean() maintenance_mode!: boolean;
}

export class PlatformUpdateConfigDto implements PlatformUpdateConfig {
  @IsString() @Matches(/^\d+\.\d+\.\d+$/) recommendedVersion!: string;
  @IsString() @Matches(/^\d+\.\d+\.\d+$/) minimumSupportedVersion!: string;
  @IsIn(['NONE', 'OPTIONAL', 'MANDATORY']) updateMode!: 'NONE' | 'OPTIONAL' | 'MANDATORY';
  @IsString() @MaxLength(1000) releaseNotes!: string;
  @IsString()
  @MaxLength(300)
  @Transform(trimString)
  storeUrl!: string;
}

export class AppUpdatesConfigDto {
  @ValidateNested() @Type(() => PlatformUpdateConfigDto) android!: PlatformUpdateConfigDto;
  @ValidateNested() @Type(() => PlatformUpdateConfigDto) ios!: PlatformUpdateConfigDto;
  @IsString() @MaxLength(300) updateMessage!: string;
}

export class RemoteConfigPayloadDto implements RemoteConfigPayload {
  @IsArray() @ValidateNested({ each: true }) @Type(() => RemoteBannerDto) banners!: RemoteBannerDto[];
  @IsArray() @ValidateNested({ each: true }) @Type(() => RemoteAnnouncementDto) announcements!: RemoteAnnouncementDto[];
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => HomeCategoryDto)
  homeCategories: HomeCategoryDto[] = DEFAULT_HOME_CATEGORIES;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @IsUUID('4', { each: true })
  featuredCourseIds: string[] = [];
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => RemoteTestimonialDto)
  testimonials: RemoteTestimonialDto[] = [];
  @IsOptional() @ValidateNested() @Type(() => RemoteSocialLinksDto)
  socialLinks: RemoteSocialLinksDto = { ...DEFAULT_REMOTE_CONFIG.socialLinks };
  @ValidateNested() @Type(() => WelcomeMessageDto) welcomeMessage!: WelcomeMessageDto;
  @ValidateNested() @Type(() => SupportContactDto) supportContact!: SupportContactDto;
  @ValidateNested() @Type(() => SectionsConfigDto) sections!: SectionsConfigDto;
  @ValidateNested() @Type(() => MaintenanceConfigDto) maintenance!: MaintenanceConfigDto;
  @ValidateNested() @Type(() => FeatureFlagsDto) featureFlags!: FeatureFlagsDto;
  @ValidateNested() @Type(() => AppUpdatesConfigDto) appUpdates!: AppUpdatesConfigDto;
}

export class SaveRemoteConfigDraftDto {
  @ValidateNested() @Type(() => RemoteConfigPayloadDto)
  configPayload!: RemoteConfigPayloadDto;

  @IsOptional() @IsString() @MaxLength(500)
  changeSummary?: string;
}

export class UpdateAppUpdatesDto {
  @ValidateNested() @Type(() => AppUpdatesConfigDto)
  appUpdates!: AppUpdatesConfigDto;

  @IsOptional() @IsString() @MaxLength(500)
  changeSummary?: string;
}

export class AppConfigQueryDto {
  @IsOptional() @IsIn(['android', 'ios', 'web'])
  platform?: 'android' | 'ios' | 'web';

  @IsOptional() @IsString() @Matches(/^\d+\.\d+\.\d+$/)
  appVersion?: string;
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}
