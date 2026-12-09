import { Transform } from 'class-transformer'
import { IsEmail, IsIn, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator'
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'

export class EmailInput {
  @ApiProperty({ format: 'email', maxLength: 254, example: 'alex@example.com' })
  @IsEmail() @MaxLength(254)
  @Transform(({ value }) => typeof value === 'string' ? value.trim().toLowerCase() : value)
  email!: string
}
export class RegisterInput extends EmailInput {
  @ApiProperty({ minLength: 2, maxLength: 120, example: 'Alex Banda' })
  @IsString() @Length(2, 120) fullName!: string
  @ApiProperty({ minLength: 12, maxLength: 128, format: 'password', writeOnly: true, example: 'a-long-passphrase' })
  @IsString() @Length(12, 128) password!: string
  @ApiPropertyOptional({ minLength: 2, maxLength: 120, example: 'Nthawi Services' })
  @IsOptional() @IsString() @Length(2, 120) organisationName?: string
}
export class LoginInput extends EmailInput {
  @ApiProperty({ minLength: 1, maxLength: 128, format: 'password', writeOnly: true })
  @IsString() @Length(1, 128) password!: string
  @ApiPropertyOptional({ pattern: '^\\d{6}$', description: 'Legacy field; never grants platform access on ordinary login.' })
  @IsOptional() @Matches(/^\d{6}$/) otp?: string
}
export class AdminLoginInput extends EmailInput {
  @ApiProperty({format:'password',writeOnly:true}) @IsString() @Length(1,128) password!:string
  @ApiProperty({pattern:'^\\d{6}$',writeOnly:true}) @Matches(/^\d{6}$/) otp!:string
}
export class ConsumeToken {
  @ApiProperty({ pattern: '^[a-zA-Z0-9_-]{43}$', writeOnly: true })
  @Matches(/^[a-zA-Z0-9_-]{43}$/) token!: string
  @ApiProperty({ minLength: 12, maxLength: 128, format: 'password', writeOnly: true })
  @IsString() @Length(12, 128) password!: string
}
export class AdminInviteInput extends EmailInput {
  @ApiProperty({ minLength: 2, maxLength: 120, example: 'Platform Operator' })
  @IsString() @Length(2, 120) @Transform(({ value }) => typeof value === 'string' ? value.trim() : value) fullName!: string
}
export class AdminInviteTokenInput {
  @ApiProperty({ pattern: '^[a-zA-Z0-9_-]{43}$', writeOnly: true })
  @Matches(/^[a-zA-Z0-9_-]{43}$/) token!: string
}
export class AdminEnrolInput extends AdminInviteTokenInput {
  @ApiProperty({ minLength: 12, maxLength: 128, format: 'password', writeOnly: true })
  @IsString() @Length(12, 128) password!: string
}
export class AdminActivateInput extends AdminInviteTokenInput {
  @ApiProperty({ pattern: '^\\d{6}$', writeOnly: true })
  @Matches(/^\d{6}$/) otp!: string
}
export class AdminResetPasswordInput extends ConsumeToken {
  @ApiProperty({ pattern: '^\\d{6}$', writeOnly: true, description: 'Current valid TOTP code; password recovery never bypasses MFA.' })
  @Matches(/^\d{6}$/) otp!: string
}
export class AdminStatusInput {
  @ApiProperty({ enum: ['ACTIVE', 'SUSPENDED', 'REVOKED'] })
  @IsIn(['ACTIVE', 'SUSPENDED', 'REVOKED']) status!: 'ACTIVE' | 'SUSPENDED' | 'REVOKED'
}
