import { Equals, IsBoolean, IsEmail, IsIn, IsInt, IsLatitude, IsLongitude, IsNumber, IsOptional, IsString, IsTimeZone, IsUUID, Length, Max, MaxLength, Min, Matches } from 'class-validator'
import { Transform } from 'class-transformer'

export class WorkplaceInput {
  @IsString() @Length(1,120) name!: string
  @IsString() @Length(1,300) address!: string
  @IsNumber() @IsLatitude() latitude!: number
  @IsNumber() @IsLongitude() longitude!: number
  @IsOptional() @IsInt() @Min(1) @Max(1000) radiusMeters?: number
  @IsOptional() @IsInt() @Min(1) @Max(500) maxAccuracyMetres?: number
  @IsOptional() @Equals(true) geofenceEnabled?: boolean
  @IsOptional() @IsTimeZone() timezone?: string
  @IsOptional() @IsIn(['active','inactive']) status?: string
}
export class EmployeeInput {
  @IsString() @Length(2,120) fullName!: string
  @IsEmail() @MaxLength(254) @Transform(({value}) => typeof value === 'string' ? value.trim().toLowerCase() : value) email!: string
  @IsOptional() @IsString() @MaxLength(40) phone?: string
  @IsString() @Length(1,50) employeeCode!: string
  @IsString() @Length(1,100) position!: string
  @IsIn(['employee','supervisor']) role!: string
  @IsOptional() @IsUUID() workplaceId?: string | null
  @IsOptional() @IsUUID() scheduleId?: string | null
}
export class StatusInput { @IsBoolean() active!: boolean }
export class InviteToken { @Matches(/^[0-9a-f-]{36}\.[MS][\w-]{43}$/) token!: string }
export class AcceptInvite extends InviteToken { @IsString() @Length(12,128) password!: string }
