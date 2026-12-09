import { applyDecorators } from '@nestjs/common'
import { ApiProperty } from '@nestjs/swagger'
import { IsISO8601, IsNumber, Matches, Max, Min } from 'class-validator'

export class Coordinates {
  @ApiProperty({ minimum: -90, maximum: 90 })
  @IsNumber() @Min(-90) @Max(90) latitude!: number
  @ApiProperty({ minimum: -180, maximum: 180 })
  @IsNumber() @Min(-180) @Max(180) longitude!: number
}

// Calendar date-times with an offset are unambiguous and parseable by JS and PostgreSQL.
export function CaptureTimestamp() {
  return applyDecorators(IsISO8601({ strict: true }), Matches(/^(?!0000)\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/))
}

export function freshCapture(capturedAt: string, serverTime: Date) {
  const age = serverTime.getTime() - Date.parse(capturedAt)
  return age >= -30_000 && age <= 120_000
}

export function validWorkplaceBoundary(site: Coordinates & {radiusMeters: number; maxAccuracyMetres: number}) {
  return Number.isFinite(site.latitude) && Math.abs(site.latitude) <= 90 &&
    Number.isFinite(site.longitude) && Math.abs(site.longitude) <= 180 &&
    (site.latitude !== 0 || site.longitude !== 0) &&
    Number.isInteger(site.radiusMeters) && site.radiusMeters >= 1 && site.radiusMeters <= 1000 &&
    Number.isInteger(site.maxAccuracyMetres) && site.maxAccuracyMetres >= 1 && site.maxAccuracyMetres <= 500
}
