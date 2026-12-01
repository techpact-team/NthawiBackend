import { Transform } from 'class-transformer'
import { IsEmail, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator'

export class EmailInput {
  @IsEmail() @MaxLength(254)
  @Transform(({ value }) => typeof value === 'string' ? value.trim().toLowerCase() : value)
  email!: string
}
export class RegisterInput extends EmailInput {
  @IsString() @Length(2, 120) fullName!: string
  @IsString() @Length(12, 128) password!: string
  @IsOptional() @IsString() @Length(2, 120) organisationName?: string
}
export class LoginInput extends EmailInput {
  @IsString() @Length(1, 128) password!: string
  @IsOptional() @Matches(/^\d{6}$/) otp?: string
}
export class ConsumeToken {
  @Matches(/^[a-zA-Z0-9_-]{43}$/) token!: string
  @IsString() @Length(12, 128) password!: string
}
