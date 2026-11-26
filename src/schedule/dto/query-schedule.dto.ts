import { IsDateString, IsIn, IsOptional } from 'class-validator';

export class QueryScheduleDto {
  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;

  @IsOptional()
  @IsIn(['upcoming', 'past', 'all'])
  timeframe?: 'upcoming' | 'past' | 'all' = 'upcoming';
}
