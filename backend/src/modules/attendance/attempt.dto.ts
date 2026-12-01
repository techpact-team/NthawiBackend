import { Type } from 'class-transformer'
import { ApiProperty,ApiPropertyOptional } from '@nestjs/swagger'
import { IsDefined, IsIn, IsISO8601, IsLatitude, IsLongitude, IsNumber, IsUUID, Matches, Max, Min, ValidateIf, ValidateNested } from 'class-validator'

class Credential {
  @ApiProperty({enum:['QR','PIN'],description:'Selects which other credential fields are required.'})
  @IsIn(['QR','PIN']) method!:'QR'|'PIN'
  @ApiPropertyOptional({pattern:'^[A-Za-z0-9_-]{43}$',description:'Required when method is QR; must be omitted for PIN.'}) @ValidateIf(c=>c.method==='QR' || c.token!==undefined) @Matches(/^[A-Za-z0-9_-]{43}$/) token?:string
  @ApiPropertyOptional({format:'uuid',description:'Required when method is PIN; must be omitted for QR.'}) @ValidateIf(c=>c.method==='PIN' || c.workplaceId!==undefined) @IsUUID() workplaceId?:string
  @ApiPropertyOptional({pattern:'^\\d{5}$',description:'Required when method is PIN; must be omitted for QR.'}) @ValidateIf(c=>c.method==='PIN' || c.pin!==undefined) @Matches(/^\d{5}$/) pin?:string
}
class Location {
  @ApiProperty({minimum:-90,maximum:90}) @IsNumber() @IsLatitude() latitude!:number
  @ApiProperty({minimum:-180,maximum:180}) @IsNumber() @IsLongitude() longitude!:number
  @ApiProperty({minimum:0,maximum:10000}) @IsNumber() @Min(0) @Max(10000) accuracyMetres!:number
  @ApiProperty({format:'date-time'}) @IsISO8601({strict:true}) @Matches(/(?:Z|[+-]\d\d:\d\d)$/) capturedAt!:string
}
export class AttemptInput {
  @ApiProperty({format:'uuid'}) @IsUUID() clientRequestId!:string
  @ApiProperty({enum:['CHECK_IN','CHECK_OUT']}) @IsIn(['CHECK_IN','CHECK_OUT']) action!:'CHECK_IN'|'CHECK_OUT'
  @ApiProperty({ oneOf: [
    { type: 'object', required: ['method', 'token'], properties: { method: { type: 'string', enum: ['QR'] }, token: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' } }, additionalProperties: false },
    { type: 'object', required: ['method', 'workplaceId', 'pin'], properties: { method: { type: 'string', enum: ['PIN'] }, workplaceId: { type: 'string', format: 'uuid' }, pin: { type: 'string', pattern: '^\\d{5}$' } }, additionalProperties: false },
  ], description: 'QR mode requires method and token. PIN mode requires method, workplaceId and a five-digit pin.' }) @IsDefined() @ValidateNested() @Type(()=>Credential) credential!:Credential
  @ApiProperty({type:Location}) @IsDefined() @ValidateNested() @Type(()=>Location) location!:Location
}
