import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

export interface MediaUploadPrepareInput {
  purpose: 'banner' | 'course_thumbnail' | 'lesson_thumbnail' | 'testimonial_avatar' | 'general';
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
}

export interface MediaUploadPrepareResult {
  provider: string;
  uploadUrl: string;
  reference: string;
  publicUrl: string;
  expiresAt: string;
}

/**
 * Reusable media storage provider interface.
 * Currently backed by validated HTTPS image references; future S3/R2/GCS signed-upload
 * providers can implement this interface without changing domain services.
 */
export abstract class MediaStorageProvider {
  abstract readonly providerKey: string;
  abstract validateImageReference(reference: string, fieldName?: string): string;
  abstract resolvePublicUrl(reference: string | null | undefined): string | null;
  abstract prepareUpload(input: MediaUploadPrepareInput): Promise<MediaUploadPrepareResult>;
}

const PRIVATE_OR_LOCAL_IPV4 =
  /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/;

export function isValidPublicHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || /[\s\r\n\u0000-\u001F]/.test(trimmed)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    host === '[::1]' ||
    PRIVATE_OR_LOCAL_IPV4.test(host)
  ) {
    return false;
  }
  if (!host.includes('.')) return false;
  return true;
}

export function normalizeHttpsUrlOrThrow(raw: string, fieldName = 'url'): string {
  const trimmed = raw.trim();
  if (!isValidPublicHttpsUrl(trimmed)) {
    throw new BadRequestException(`${fieldName} must be a valid public HTTPS URL`);
  }
  return trimmed;
}

export function normalizeOptionalHttpsUrl(
  raw: string | null | undefined,
  fieldName = 'url',
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return normalizeHttpsUrlOrThrow(trimmed, fieldName);
}

export class HttpsReferenceMediaStorageProvider extends MediaStorageProvider {
  readonly providerKey = 'https_reference';

  validateImageReference(reference: string, fieldName = 'imageUrl'): string {
    return normalizeHttpsUrlOrThrow(reference, fieldName);
  }

  resolvePublicUrl(reference: string | null | undefined): string | null {
    if (!reference) return null;
    const trimmed = reference.trim();
    if (!trimmed) return null;
    return isValidPublicHttpsUrl(trimmed) ? trimmed : null;
  }

  async prepareUpload(_input: MediaUploadPrepareInput): Promise<MediaUploadPrepareResult> {
    throw new ServiceUnavailableException(
      'Direct media uploads are not enabled; provide a validated HTTPS image URL.',
    );
  }
}

export const defaultMediaStorageProvider: MediaStorageProvider =
  new HttpsReferenceMediaStorageProvider();
