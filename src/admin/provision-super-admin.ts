import 'reflect-metadata';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service.js';
import { normalizePhone } from '../auth/utils/phone.js';
import { maskPhone } from '../auth/permissions.js';

export interface ProvisionOptions {
  phone?: string;
  name?: string;
  confirmOwnerAuthorization: boolean;
}

export async function provisionSuperAdmin(
  database: PrismaService,
  options: ProvisionOptions,
): Promise<{ userId: string; role: string; created: boolean; promoted: boolean }> {
  if (!options.confirmOwnerAuthorization) {
    throw new Error(
      'Explicit owner authorization is required (--confirm-owner-authorization or CONFIRM_SUPER_ADMIN_PROVISION=true).',
    );
  }
  const rawPhone = options.phone?.trim();
  if (!rawPhone) {
    throw new Error('SUPER_ADMIN_PHONE environment variable is required and must not be empty.');
  }
  const phone = normalizePhone(rawPhone);
  const displayName = options.name?.trim() || 'Dr. Venktesh';

  return database.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`provision-super-admin:${phone}`}, 0))`;
    const existing = await tx.user.findUnique({
      where: { phone },
      include: { profile: true },
    });

    if (!existing) {
      const created = await tx.user.create({
        data: {
          phone,
          role: 'SUPER_ADMIN',
          status: 'ACTIVE',
          profile: {
            create: {
              name: displayName,
              notificationsEnabled: false,
            },
          },
        },
      });
      await tx.adminAuditLog.create({
        data: {
          actorUserId: created.id,
          actorRole: 'SUPER_ADMIN',
          actionType: 'PROVISION_SUPER_ADMIN',
          targetResource: 'user',
          targetId: created.id,
          previousValues: { existed: false },
          updatedValues: { role: 'SUPER_ADMIN', status: 'ACTIVE', phoneMasked: maskPhone(phone) },
          result: 'SUCCESS',
          requestId: `cli_${randomUUID()}`,
        },
      });
      return { userId: created.id, role: created.role, created: true, promoted: false };
    }

    const previousRole = existing.role;
    const previousStatus = existing.status;
    const needsUpdate = previousRole !== 'SUPER_ADMIN' || previousStatus !== 'ACTIVE';

    const updated = needsUpdate
      ? await tx.user.update({
          where: { id: existing.id },
          data: { role: 'SUPER_ADMIN', status: 'ACTIVE' },
        })
      : existing;

    if (!existing.profile) {
      await tx.userProfile.create({
        data: {
          userId: existing.id,
          name: displayName,
          notificationsEnabled: false,
        },
      });
    }

    if (needsUpdate) {
      await tx.adminAuditLog.create({
        data: {
          actorUserId: updated.id,
          actorRole: 'SUPER_ADMIN',
          actionType: 'PROVISION_SUPER_ADMIN',
          targetResource: 'user',
          targetId: updated.id,
          previousValues: { role: previousRole, status: previousStatus },
          updatedValues: { role: 'SUPER_ADMIN', status: 'ACTIVE', phoneMasked: maskPhone(phone) },
          result: 'SUCCESS',
          requestId: `cli_${randomUUID()}`,
        },
      });
    }

    return {
      userId: updated.id,
      role: updated.role,
      created: false,
      promoted: previousRole !== 'SUPER_ADMIN',
    };
  });
}

async function main(): Promise<void> {
  dotenv.config({ quiet: true });
  const args = process.argv.slice(2);
  const confirmed =
    args.includes('--confirm-owner-authorization') ||
    process.env['CONFIRM_SUPER_ADMIN_PROVISION'] === 'true';
  const dbUrl = process.env['DATABASE_URL'];
  if (!dbUrl) {
    throw new Error('DATABASE_URL is required.');
  }
  const phone = process.env['SUPER_ADMIN_PHONE'];
  const nameArgIndex = args.indexOf('--name');
  const name =
    nameArgIndex !== -1 && typeof args[nameArgIndex + 1] === 'string'
      ? args[nameArgIndex + 1]
      : undefined;

  const db = new PrismaService(new ConfigService({ DATABASE_URL: dbUrl }));
  try {
    const result = await provisionSuperAdmin(db, {
      phone,
      name,
      confirmOwnerAuthorization: confirmed,
    });
    console.log(
      JSON.stringify({
        status: 'ok',
        userId: result.userId,
        role: result.role,
        created: result.created,
        promoted: result.promoted,
      }),
    );
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Provisioning failed';
    console.error(`Super Admin provisioning failed: ${message}`);
    process.exitCode = 1;
  });
}
