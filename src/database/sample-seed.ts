import 'reflect-metadata';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from './prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';

export async function seedSamples(tx: Prisma.TransactionClient): Promise<void> {
  const category = await tx.category.upsert({ where: { slug: 'sample-spiritual-healing' }, update: {}, create: { id: 'b3000000-0000-4000-8000-000000000001', slug: 'sample-spiritual-healing', name: 'Sample Spiritual Healing', description: 'Development fixtures, not official offerings.' } });
  const fixtures = [
    { id: 'b3000000-0000-4000-8000-000000000010', slug: 'sample-inner-calm', title: 'Sample: A Gentle Path to Inner Calm', priceMinor: 0, lessons: ['A moment to arrive', 'Gentle breathing', 'Your daily reflection'] },
    { id: 'b3000000-0000-4000-8000-000000000020', slug: 'sample-daily-balance', title: 'Sample: Find Your Daily Balance', priceMinor: 10000, lessons: ['Start with intention', 'The mindful pause'] },
  ];
  for (const fixture of fixtures) {
    if (await tx.course.findUnique({ where: { slug: fixture.slug }, select: { id: true } })) continue;
    await tx.course.create({ data: { id: fixture.id, categoryId: category.id, slug: fixture.slug, title: fixture.title,
      shortDescription: 'Sample development content and pricing only.', fullDescription: 'Inspired by the local Flutter demo catalogue. Not an official course, instructor claim or price.', instructorName: 'Sample instructor', priceMinor: fixture.priceMinor, durationSeconds: fixture.lessons.length * 300, publicationStatus: 'PUBLISHED',
      lessons: { create: fixture.lessons.map((title, displayOrder) => ({ title: `Sample: ${title}`, description: 'Development lesson fixture; no hosted video.', displayOrder, durationSeconds: 300, publicationStatus: 'PUBLISHED' })) },
    } });
  }

  // Phase B4: Consultation Services sample fixtures
  const consultationFixtures = [
    { id: 'b4000000-0000-4000-8000-000000000001', slug: 'sample-spiritual-healing', title: 'Sample: Spiritual Healing Consultation', description: 'Sample space for personal reflection and spiritual wellbeing. Not medical advice.', durationMinutes: 45, priceMinor: 0 },
    { id: 'b4000000-0000-4000-8000-000000000002', slug: 'sample-energy-balance', title: 'Sample: Energy Balance Session', description: 'Sample session exploring intentions and everyday mindful routines.', durationMinutes: 30, priceMinor: 5000 },
    { id: 'b4000000-0000-4000-8000-000000000003', slug: 'sample-angel-guidance', title: 'Sample: Angel Guidance Consultation', description: 'Sample reflection session on personal growth and spiritual practice.', durationMinutes: 45, priceMinor: 7500 },
    { id: 'b4000000-0000-4000-8000-000000000004', slug: 'sample-transformation', title: 'Sample: Divine Transformation Session', description: 'Sample deep-dive personal growth session.', durationMinutes: 60, priceMinor: 10000 },
  ];

  for (const c of consultationFixtures) {
    if (await tx.consultationService.findUnique({ where: { slug: c.slug }, select: { id: true } })) continue;
    await tx.consultationService.create({
      data: {
        id: c.id,
        slug: c.slug,
        title: c.title,
        description: c.description,
        durationMinutes: c.durationMinutes,
        priceMinor: c.priceMinor,
        currency: 'INR',
        isActive: true,
      },
    });
  }

  // Phase B4: Default availability rules (Monday to Saturday, 09:00 to 18:00)
  for (let day = 1; day <= 6; day++) {
    const existingRule = await tx.availabilityRule.findFirst({
      where: { serviceId: null, dayOfWeek: day },
    });
    if (!existingRule) {
      await tx.availabilityRule.create({
        data: {
          serviceId: null,
          dayOfWeek: day,
          startTime: '09:00',
          endTime: '18:00',
          slotDurationMinutes: 60,
          isActive: true,
          timezone: 'Asia/Kolkata',
        },
      });
    }
  }

  // Phase B4: Sample Live Sessions
  const now = new Date();
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  tomorrow.setUTCHours(13, 0, 0, 0); // 18:30 IST is 13:00 UTC
  const dayAfter = new Date(now.getTime() + 48 * 60 * 60 * 1000);
  dayAfter.setUTCHours(3, 30, 0, 0); // 09:00 IST is 03:30 UTC

  const liveFixtures = [
    {
      id: 'b4000000-0000-4000-8000-000000000010',
      slug: 'sample-evening-reflection',
      title: 'Sample: An Evening of Guided Reflection',
      description: 'A sample group session for slowing down, setting intentions and finding stillness. Not a medical claim.',
      instructorName: 'Dr. Venktesh (Sample)',
      startAt: tomorrow,
      endAt: new Date(tomorrow.getTime() + 45 * 60 * 1000),
      durationMinutes: 45,
      capacity: 100,
      accessType: 'FREE' as const,
      sessionStatus: 'SCHEDULED' as const,
      publicationStatus: 'PUBLISHED' as const,
    },
    {
      id: 'b4000000-0000-4000-8000-000000000020',
      slug: 'sample-morning-awareness',
      title: 'Sample: A Mindful Morning',
      description: 'A sample session exploring gentle awareness and a thoughtful start to the day.',
      instructorName: 'Dr. Venktesh (Sample)',
      startAt: dayAfter,
      endAt: new Date(dayAfter.getTime() + 30 * 60 * 1000),
      durationMinutes: 30,
      capacity: 50,
      accessType: 'FREE' as const,
      sessionStatus: 'SCHEDULED' as const,
      publicationStatus: 'PUBLISHED' as const,
    },
  ];

  for (const session of liveFixtures) {
    if (await tx.liveSession.findUnique({ where: { slug: session.slug }, select: { id: true } })) continue;
    await tx.liveSession.create({ data: session });
  }
}
async function main() {
  dotenv.config({ quiet: true });
  if (!['development', 'test'].includes(process.env['NODE_ENV'] ?? '') || process.env['SEED_SAMPLE_DATA'] !== 'true') throw new Error('Seed requires explicit local development opt-in');
  dotenv.config({ path: '.env.migration', quiet: true });
  const connection = process.env['MIGRATION_DATABASE_URL'];
  if (!connection) throw new Error('Migration owner connection is required');
  const target = new URL(connection);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !/_(dev|test)$/.test(target.pathname)) throw new Error('Seed is restricted to a local development/test database');
  const db = new PrismaService(new ConfigService({ DATABASE_URL: connection }));
  try { await db.$transaction(seedSamples); console.log('Sample data ensured; existing records were not updated.'); }
  finally { await db.$disconnect(); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(() => { console.error('Sample seeding failed. Check explicit opt-in, local target and database permissions.'); process.exitCode = 1; });
