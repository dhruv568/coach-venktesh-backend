import { Transform } from 'class-transformer';
import { IsDateString, IsOptional, IsString, MaxLength } from 'class-validator';

export class RescheduleBookingDto {
  @IsDateString()
  newStartAt!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  idempotencyKey?: string;
}
