import {Module} from '@nestjs/common';
import {AuthModule} from '../auth/auth.module.js';
import {DatabaseModule} from '../database/database.module.js';
import {BookingsModule} from '../bookings/bookings.module.js';
import {PaymentsController,PaymentsWebhookController} from './payments.controller.js';
import {PaymentsService} from './payments.service.js';
@Module({imports:[AuthModule,DatabaseModule,BookingsModule],controllers:[PaymentsController,PaymentsWebhookController],providers:[PaymentsService]})
export class PaymentsModule {}
