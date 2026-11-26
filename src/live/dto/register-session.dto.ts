import { Type } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';

export class RegisterSessionDto {
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  reminderEnabled?: boolean = true;
}
