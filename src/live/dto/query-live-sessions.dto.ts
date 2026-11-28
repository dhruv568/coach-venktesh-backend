import { IsDateString, IsEnum, IsIn, IsOptional } from 'class-validator';
import { LiveSessionStatus } from '../../generated/prisma/client.js';
import { PageQuery } from '../../bookings/dto/query-consultations.dto.js';

export class QueryLiveSessionsDto extends PageQuery {
  @IsOptional()
  @IsEnum(LiveSessionStatus)
  status?: LiveSessionStatus;

  @IsOptional()
  @IsIn(['upcoming', 'completed', 'cancelled', 'past', 'all'])
  timeframe?: 'upcoming' | 'completed' | 'cancelled' | 'past' | 'all';

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;
}
