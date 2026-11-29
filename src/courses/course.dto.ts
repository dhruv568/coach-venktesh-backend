import { BadRequestException } from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { DifficultyLevel } from '../generated/prisma/client.js';

export class PageQuery {
  @Type(() => Number) @IsInt() @Min(1) @Max(100000)
  page = 1;
  @Type(() => Number) @IsInt() @Min(1) @Max(50)
  pageSize = 20;
}
export class CatalogueQuery extends PageQuery {
  @IsOptional() @IsString() @MaxLength(100)
  @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
  search?: string;
  @IsOptional() @IsUUID()
  categoryId?: string;
  @IsOptional() @IsEnum(DifficultyLevel)
  difficultyLevel?: DifficultyLevel;
  @IsOptional() @IsBoolean()
  @Transform(({ value }: { value: unknown }) => value === 'true' ? true : value === 'false' ? false : value)
  featured?: boolean;
}
export class VersionDto {
  @IsInt() @Min(0) @Max(2147483646)
  expectedVersion!: number;
}
export class PositionDto extends VersionDto {
  @IsInt() @Min(0) @Max(2147483647)
  positionSeconds!: number;
}
// Enrollment has no client-supplied identity, price, source or entitlement fields.
export class EmptyEnrollmentBodyPipe implements PipeTransform {
  transform(value: unknown): Record<string, never> {
    if (value === undefined) return {};
    if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 0) throw new BadRequestException();
    return {};
  }
}
