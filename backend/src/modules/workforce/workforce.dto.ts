import { Equals, IsBoolean, IsEmail, IsIn, IsInt, IsLatitude, IsLongitude, IsNumber, IsOptional, IsString, IsTimeZone, IsUUID, Length, Max, MaxLength, Min, Matches } from 'class-validator'
import { Transform } from 'class-transformer'
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'

export class WorkplaceInput {
  @ApiProperty({ minLength: 1, maxLength: 120 })
  @IsString() @Length(1,120) name!: string
  @ApiProperty({ minLength: 1, maxLength: 300 })
  @IsString() @Length(1,300) address!: string
  @ApiProperty({ minimum: -90, maximum: 90 })
  @IsNumber() @IsLatitude() latitude!: number
  @ApiProperty({ minimum: -180, maximum: 180 })
  @IsNumber() @IsLongitude() longitude!: number
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 1000, description: 'Radius in metres.' })
  @IsOptional() @IsInt() @Min(1) @Max(1000) radiusMeters?: number
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 500, description: 'Maximum accepted GPS accuracy in metres.' })
  @IsOptional() @IsInt() @Min(1) @Max(500) maxAccuracyMetres?: number
  @ApiPropertyOptional({ enum: [true], description: 'Geofencing must remain enabled.' })
  @IsOptional() @Equals(true) geofenceEnabled?: boolean
  @ApiPropertyOptional({ format: 'iana-timezone', example: 'Africa/Blantyre' })
  @IsOptional() @IsTimeZone() timezone?: string
  @ApiPropertyOptional({ enum: ['active','inactive'] })
  @IsOptional() @IsIn(['active','inactive']) status?: string
}
export class EmployeeInput {
  @ApiProperty({ minLength: 2, maxLength: 120 })
  @IsString() @Length(2,120) fullName!: string
  @ApiProperty({ format: 'email', maxLength: 254 })
  @IsEmail() @MaxLength(254) @Transform(({value}) => typeof value === 'string' ? value.trim().toLowerCase() : value) email!: string
  @ApiPropertyOptional({ maxLength: 40 })
  @IsOptional() @IsString() @MaxLength(40) phone?: string
  @ApiProperty({ minLength: 1, maxLength: 50 })
  @IsString() @Length(1,50) employeeCode!: string
  @ApiProperty({ minLength: 1, maxLength: 100 })
  @IsString() @Length(1,100) position!: string
  @ApiProperty({ enum: ['employee','supervisor'] })
  @IsIn(['employee','supervisor']) role!: string
  @ApiPropertyOptional({ type: 'string', format: 'uuid', nullable: true })
  @IsOptional() @IsUUID() workplaceId?: string | null
  @ApiPropertyOptional({ type: 'string', format: 'uuid', nullable: true })
  @IsOptional() @IsUUID() scheduleId?: string | null
}
export class StatusInput { @ApiProperty() @IsBoolean() active!: boolean }
export class InviteToken { @ApiProperty({ pattern: '^[0-9a-f-]{36}\\.[MS][\\w-]{43}$', writeOnly: true }) @Matches(/^[0-9a-f-]{36}\.[MS][\w-]{43}$/) token!: string }
export class AcceptInvite extends InviteToken { @ApiProperty({ minLength: 12, maxLength: 128, format: 'password', writeOnly: true }) @IsString() @Length(12,128) password!: string }
