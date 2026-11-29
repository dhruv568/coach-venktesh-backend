import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { BookingsModule } from '../bookings/bookings.module.js';
import {
  PaymentsController,
  PaymentsStatusController,
  PaymentsWebhookController,
} from './payments.controller.js';
import { PaymentsService } from './payments.service.js';
import { RAZORPAY_CLIENT_FACTORY } from './provider.js';

@Module({
  imports: [AuthModule, DatabaseModule, BookingsModule],
  controllers: [PaymentsStatusController, PaymentsController, PaymentsWebhookController],
  providers: [
    { provide: RAZORPAY_CLIENT_FACTORY, useValue: undefined },
    PaymentsService,
  ],
})
export class PaymentsModule {}
