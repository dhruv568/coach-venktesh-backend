import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ConsultationsService } from './consultations.service.js';
import { AvailabilityService } from './availability.service.js';
import { QueryConsultationsDto } from './dto/query-consultations.dto.js';
import { QueryAvailabilityDto } from './dto/query-availability.dto.js';
import { FeatureFlagGuard, RequireFeature } from '../remote-config/feature-flag.guard.js';

@Controller('consultations')
@UseGuards(FeatureFlagGuard)
@RequireFeature('bookings_enabled')
export class ConsultationsController {
  constructor(
    private readonly consultationsService: ConsultationsService,
    private readonly availabilityService: AvailabilityService,
  ) {}

  @Get()
  async listServices(@Query() query: QueryConsultationsDto) {
    return this.consultationsService.listServices(query);
  }

  @Get(':serviceId')
  async getServiceById(@Param('serviceId') serviceId: string) {
    return this.consultationsService.getServiceById(serviceId);
  }

  @Get(':serviceId/availability')
  async getAvailability(
    @Param('serviceId') serviceId: string,
    @Query() query: QueryAvailabilityDto,
  ) {
    return this.availabilityService.getServiceAvailability(
      serviceId,
      query.from,
      query.to,
      query.timezone,
    );
  }
}
