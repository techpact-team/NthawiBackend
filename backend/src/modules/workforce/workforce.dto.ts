import { Equals, IsBoolean, IsEmail, IsIn, IsInt, IsNumber, IsOptional, IsString, IsTimeZone, IsUUID, Length, Max, MaxLength, Min, Matches, ValidateIf } from 'class-validator'
import { Transform } from 'class-transformer'
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { CaptureTimestamp, Coordinates } from '../../common/location'

const locationSources = ['DEVICE_GEOLOCATION', 'MANUAL_MAP'] as const
type LocationSource = typeof locationSources[number]

export class WorkplaceInput extends Coordinates {
  @ApiProperty({ minLength: 1, maxLength: 120 })
  @IsString() @Length(1,120) name!: string
  @ApiProperty({ minLength: 1, maxLength: 300 })
  @IsString() @Length(1,300) address!: string
  @ApiPropertyOptional({ enum: [...locationSources], description: 'Supply to explicitly confirm the location. Required when coordinates, radius or uncertainty limit change.' })
  @ValidateIf((_, v) => v !== undefined) @IsIn(locationSources) locationSource?: LocationSource
  @ApiPropertyOptional({ type: 'number', minimum: 0, maximum: 500, nullable: true, description: 'Device only: required horizontal uncertainty in metres, at most the effective maxAccuracyMetres.' })
  @IsOptional() @IsNumber() @Min(0) @Max(500) locationAccuracyMetres?: number | null
  @ApiPropertyOptional({ format: 'date-time', description: 'Device only: required capture time, at most 120 seconds old or 30 seconds ahead.' })
  @ValidateIf((_, v) => v !== undefined) @CaptureTimestamp() locationCapturedAt?: string
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 1000, description: 'Radius in metres.' })
  @ValidateIf((_, v) => v !== undefined) @IsInt() @Min(1) @Max(1000) radiusMeters?: number
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 500, description: 'Maximum accepted GPS accuracy in metres.' })
  @ValidateIf((_, v) => v !== undefined) @IsInt() @Min(1) @Max(500) maxAccuracyMetres?: number
  @ApiPropertyOptional({ enum: [true], description: 'Geofencing must remain enabled.' })
  @ValidateIf((_, v) => v !== undefined) @Equals(true) geofenceEnabled?: boolean
  @ApiPropertyOptional({ format: 'iana-timezone', example: 'Africa/Blantyre' })
  @ValidateIf((_, v) => v !== undefined) @IsTimeZone() timezone?: string
  @ApiPropertyOptional({ enum: ['active','inactive'] })
  @ValidateIf((_, v) => v !== undefined) @IsIn(['active','inactive']) status?: string
}
export class CreateWorkplaceInput extends WorkplaceInput {
  @ApiProperty({ required: true, enum: [...locationSources], description: 'Owner confirmation of the selected workplace coordinates and boundary.' })
  declare locationSource: LocationSource
}
export class EmployeeInput {
  @ApiPropertyOptional({ format: 'uuid', description: 'Stable creation request identifier for safe retries. Omit on update.' })
  @ValidateIf((_, v) => v !== undefined) @IsUUID() clientRequestId?: string
  @ApiProperty({ minLength: 2, maxLength: 120 })
  @IsString() @Length(2,120) fullName!: string
  @ApiProperty({ format: 'email', maxLength: 254 })
  @IsEmail() @MaxLength(254) @Transform(({value}) => typeof value === 'string' ? value.trim().toLowerCase() : value) email!: string
  @ApiPropertyOptional({ maxLength: 40 })
  @IsOptional() @IsString() @MaxLength(40) phone?: string
  @ApiPropertyOptional({ minLength: 1, maxLength: 50, description: 'Optional on creation; automatically generated (e.g. EMP-0001) when omitted. Existing identifiers cannot be overwritten via update.' })
  @Transform(({value}) => typeof value === 'string' && value.trim() === '' ? undefined : typeof value === 'string' ? value.trim() : value)
  @ValidateIf((_, v) => v !== undefined) @IsString() @Length(1,50) employeeCode?: string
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
