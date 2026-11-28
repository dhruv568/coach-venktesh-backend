import { Injectable } from '@nestjs/common';
import type { Prisma, UserRole } from '../generated/prisma/client.js';
import { PrismaService } from '../database/prisma.service.js';

export interface AuditRecordInput {
  actorUserId?: string | null;
  actorRole?: UserRole | null;
  actionType: string;
  targetResource: string;
  targetId?: string | null;
  previousValues?: unknown;
  updatedValues?: unknown;
  result: 'SUCCESS' | 'FAILURE' | 'DENIED';
  errorSummary?: string | null;
  requestId: string;
}

const SENSITIVE_KEY_PATTERN =
  /(token|secret|password|passcode|otp|codeHash|apiKey|privateKey|signature|rawBody|startUrl|zoomStartUrl|zak)/i;

export function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (depth > 4) return '[TRUNCATED]';
  if (typeof value === 'string') {
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => sanitizeAuditValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeAuditValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    input: AuditRecordInput,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.prisma;
    if (typeof client.adminAuditLog?.create !== 'function') return;
    await client.adminAuditLog.create({
      data: {
        actorUserId: input.actorUserId ?? null,
        actorRole: input.actorRole ?? null,
        actionType: input.actionType,
        targetResource: input.targetResource,
        targetId: input.targetId ?? null,
        previousValues:
          input.previousValues !== undefined
            ? (sanitizeAuditValue(input.previousValues) as Prisma.InputJsonValue)
            : undefined,
        updatedValues:
          input.updatedValues !== undefined
            ? (sanitizeAuditValue(input.updatedValues) as Prisma.InputJsonValue)
            : undefined,
        result: input.result,
        errorSummary: input.errorSummary ? input.errorSummary.slice(0, 300) : null,
        requestId: input.requestId || 'unknown',
      },
    });
  }

  async list(params: {
    page?: number;
    pageSize?: number;
    actionType?: string;
    targetResource?: string;
    result?: 'SUCCESS' | 'FAILURE' | 'DENIED';
  }) {
    const page = Math.max(1, params.page ?? 1);
    const pageSize = Math.min(50, Math.max(1, params.pageSize ?? 20));
    const where: Prisma.AdminAuditLogWhereInput = {
      ...(params.actionType ? { actionType: params.actionType } : {}),
      ...(params.targetResource ? { targetResource: params.targetResource } : {}),
      ...(params.result ? { result: params.result } : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.adminAuditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          actor: {
            select: {
              id: true,
              role: true,
              profile: { select: { name: true } },
            },
          },
        },
      }),
      this.prisma.adminAuditLog.count({ where }),
    ]);

    return {
      items: items.map((row) => ({
        id: row.id,
        actorUserId: row.actorUserId,
        actorRole: row.actorRole,
        actorName: row.actor?.profile?.name ?? 'System',
        actionType: row.actionType,
        targetResource: row.targetResource,
        targetId: row.targetId,
        previousValues: row.previousValues,
        updatedValues: row.updatedValues,
        result: row.result,
        errorSummary: row.errorSummary,
        requestId: row.requestId,
        createdAt: row.createdAt,
      })),
      total,
      page,
      pageSize,
    };
  }
}
