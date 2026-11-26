import { IsDateString, IsOptional, IsString, MaxLength } from 'class-validator';

export class QueryAvailabilityDto {
  @IsDateString()
  from!: string;

  @IsDateString()
  to!: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  timezone?: string;
}
