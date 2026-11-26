import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { BookingsController } from './bookings.controller.js';
import { ConsultationsController } from './consultations.controller.js';
import { BookingsService } from './bookings.service.js';
import { ConsultationsService } from './consultations.service.js';
import { AvailabilityService } from './availability.service.js';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [ConsultationsController, BookingsController],
  providers: [BookingsService, ConsultationsService, AvailabilityService],
  exports: [BookingsService, ConsultationsService, AvailabilityService],
})
export class BookingsModule {}
