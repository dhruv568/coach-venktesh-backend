import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export interface RemoteBanner {
  id: string;
  title: string;
  subtitle: string;
  ctaLabel: string;
  ctaRoute: string;
  imageUrl?: string | null;
  active: boolean;
  order: number;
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

export const DEFAULT_REMOTE_CONFIG: RemoteConfigPayload = {
  banners: [
    {
      id: 'hero-default',
      title: 'Begin Your Spiritual Journey',
      subtitle: 'Discover healing sessions, guided courses and divine transformation.',
      ctaLabel: 'Explore Courses',
      ctaRoute: '/courses',
      imageUrl: null,
      active: true,
      order: 0,
    },
  ],
  announcements: [],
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

export class RemoteBannerDto implements RemoteBanner {
  @IsString() @MaxLength(64) id!: string;
  @IsString() @MaxLength(120) title!: string;
  @IsString() @MaxLength(300) subtitle!: string;
  @IsString() @MaxLength(60) ctaLabel!: string;
  @IsString() @MaxLength(120) @Matches(/^\/[a-zA-Z0-9/_-]*$/) ctaRoute!: string;
  @IsOptional() @IsString() @MaxLength(500) imageUrl?: string | null;
  @IsBoolean() active!: boolean;
  @IsInt() @Min(0) @Max(100) order!: number;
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
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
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
