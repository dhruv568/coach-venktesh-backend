import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { QueryConsultationsDto } from './dto/query-consultations.dto.js';
import { PaginatedResult } from './bookings.service.js';

@Injectable()
export class ConsultationsService {
  constructor(private readonly prisma: PrismaService) {}

  async listServices(query: QueryConsultationsDto): Promise<PaginatedResult<unknown>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const skip = (page - 1) * pageSize;

    const where: Record<string, unknown> = {
      isActive: query.isActive ?? true,
    };

    if (query.search) {
      where['OR'] = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.consultationService.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          title: true,
          slug: true,
          description: true,
          durationMinutes: true,
          priceMinor: true,
          currency: true,
          bookingType: true,
          isActive: true,
        },
      }),
      this.prisma.consultationService.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  async getServiceById(serviceId: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(serviceId);
    const service = await this.prisma.consultationService.findFirst({
      where: isUuid
        ? { id: serviceId }
        : { slug: serviceId },
      select: {
        id: true,
        title: true,
        slug: true,
        description: true,
        durationMinutes: true,
        priceMinor: true,
        currency: true,
        bookingType: true,
        isActive: true,
      },
    });

    if (!service || !service.isActive) {
      throw new NotFoundException('Consultation service not found');
    }

    return service;
  }
}
