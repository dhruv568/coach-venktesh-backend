import { IsEnum, IsIn, IsOptional } from 'class-validator';
import { BookingStatus } from '../../generated/prisma/client.js';
import { PageQuery } from './query-consultations.dto.js';

export class QueryBookingsDto extends PageQuery {
  @IsOptional()
  @IsEnum(BookingStatus)
  status?: BookingStatus;

  @IsOptional()
  @IsIn(['upcoming', 'past', 'all'])
  timeframe?: 'upcoming' | 'past' | 'all';
}
