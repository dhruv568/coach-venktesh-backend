import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { CatalogueService } from './catalogue.service.js';
import { CatalogueController } from './catalogue.controller.js';
import { LearningController } from './learning.controller.js';
import { DisabledPaidEnrollmentService, LearningService, TrustedEnrollmentService } from './learning.service.js';
import { MediaAccessService, MediaDeliveryProvider, MuxMediaDeliveryProvider } from './media-access.service.js';
@Module({ imports: [DatabaseModule, AuthModule], controllers: [CatalogueController, LearningController], providers: [CatalogueService, LearningService, MediaAccessService, { provide: MediaDeliveryProvider, useClass: MuxMediaDeliveryProvider }, { provide: TrustedEnrollmentService, useClass: DisabledPaidEnrollmentService }], exports: [TrustedEnrollmentService, MediaAccessService] })
export class CoursesModule {}
