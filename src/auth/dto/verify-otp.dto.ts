import { IsNotEmpty, IsUUID, Matches } from 'class-validator';

export class VerifyOtpDto {
  @IsUUID()
  @IsNotEmpty()
  challengeId!: string;

  @Matches(/^\d{6}$/, { message: 'Code must be exactly 6 numeric digits' })
  @IsNotEmpty()
  code!: string;
}
