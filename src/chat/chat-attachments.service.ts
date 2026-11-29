import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  defaultMediaStorageProvider,
  type MediaStorageProvider,
} from '../common/media-storage.js';
import { PrismaService } from '../database/prisma.service.js';
import type { User } from '../generated/prisma/client.js';
import type { PrepareChatAttachmentUploadDto } from './chat.dto.js';

export const CHAT_MEDIA_STORAGE_PROVIDER = 'CHAT_MEDIA_STORAGE_PROVIDER';

export const CHAT_ATTACHMENT_RULES = {
  IMAGE: {
    mimeTypes: new Set(['image/jpeg', 'image/png', 'image/webp']),
    maxBytes: 10 * 1024 * 1024,
  },
  DOCUMENT: {
    mimeTypes: new Set(['application/pdf']),
    maxBytes: 15 * 1024 * 1024,
  },
  VOICE: {
    mimeTypes: new Set(['audio/mp4', 'audio/aac', 'audio/mpeg', 'audio/ogg', 'audio/wav']),
    maxBytes: 10 * 1024 * 1024,
    maxDurationSeconds: 300,
  },
} as const;

@Injectable()
export class ChatAttachmentsService {
  private readonly storageProvider: MediaStorageProvider;

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(CHAT_MEDIA_STORAGE_PROVIDER)
    storageProvider?: MediaStorageProvider,
  ) {
    this.storageProvider = storageProvider ?? defaultMediaStorageProvider;
  }

  /**
   * Attachments and voice messages stay disabled until private object storage
   * with signed access and malware scanning is explicitly configured.
   */
  isEnabled(): boolean {
    return false;
  }

  getCapabilities() {
    return {
      attachmentsEnabled: this.isEnabled(),
      voiceEnabled: this.isEnabled(),
      storageProvider: this.storageProvider.providerKey,
      malwareScanningRequired: true,
      allowedKinds: {
        IMAGE: {
          mimeTypes: Array.from(CHAT_ATTACHMENT_RULES.IMAGE.mimeTypes),
          maxBytes: CHAT_ATTACHMENT_RULES.IMAGE.maxBytes,
        },
        DOCUMENT: {
          mimeTypes: Array.from(CHAT_ATTACHMENT_RULES.DOCUMENT.mimeTypes),
          maxBytes: CHAT_ATTACHMENT_RULES.DOCUMENT.maxBytes,
        },
        VOICE: {
          mimeTypes: Array.from(CHAT_ATTACHMENT_RULES.VOICE.mimeTypes),
          maxBytes: CHAT_ATTACHMENT_RULES.VOICE.maxBytes,
          maxDurationSeconds: CHAT_ATTACHMENT_RULES.VOICE.maxDurationSeconds,
        },
      },
    };
  }

  validateUploadRequest(dto: PrepareChatAttachmentUploadDto): void {
    const cleanName = dto.fileName.trim();
    if (
      !cleanName ||
      cleanName.includes('..') ||
      cleanName.includes('/') ||
      cleanName.includes('\\') ||
      /[\u0000-\u001F\u007F]/.test(cleanName)
    ) {
      throw new BadRequestException('Invalid attachment file name');
    }

    const mime = dto.mimeType.trim().toLowerCase();
    const rule = CHAT_ATTACHMENT_RULES[dto.kind];
    if (!rule.mimeTypes.has(mime)) {
      throw new BadRequestException(
        `Unsupported MIME type for ${dto.kind}. Allowed: ${Array.from(rule.mimeTypes).join(', ')}`,
      );
    }
    if (dto.fileSizeBytes <= 0 || dto.fileSizeBytes > rule.maxBytes) {
      throw new BadRequestException(
        `File size exceeds limit of ${rule.maxBytes} bytes for ${dto.kind}`,
      );
    }
    if (dto.kind === 'VOICE') {
      if (
        dto.durationSeconds === undefined ||
        dto.durationSeconds < 1 ||
        dto.durationSeconds > CHAT_ATTACHMENT_RULES.VOICE.maxDurationSeconds
      ) {
        throw new BadRequestException(
          `Voice messages must be between 1 and ${CHAT_ATTACHMENT_RULES.VOICE.maxDurationSeconds} seconds`,
        );
      }
    }
  }

  async prepareUpload(dto: PrepareChatAttachmentUploadDto): Promise<never> {
    this.validateUploadRequest(dto);
    throw new ServiceUnavailableException(
      'Chat attachment and voice uploads are disabled until private signed media storage and malware scanning are configured.',
    );
  }

  async authorizeDownload(attachmentId: string, actor: User): Promise<never> {
    const attachment = await this.prisma.chatAttachment.findUnique({
      where: { id: attachmentId },
      include: {
        message: {
          include: {
            conversation: {
              select: { id: true, studentUserId: true },
            },
          },
        },
      },
    });
    if (!attachment) {
      throw new NotFoundException('Attachment not found');
    }

    const isOwner = attachment.message.conversation.studentUserId === actor.id;
    const isSuperAdmin = actor.role === 'SUPER_ADMIN' && actor.status === 'ACTIVE';
    if (!isOwner && !isSuperAdmin) {
      throw new ForbiddenException('Not authorized to access this attachment');
    }

    if (attachment.scanStatus !== 'CLEAN') {
      throw new ForbiddenException('Attachment is not cleared by security scanning');
    }

    throw new ServiceUnavailableException(
      'Private attachment downloads are disabled until private signed media storage is configured.',
    );
  }
}
