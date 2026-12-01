import { Type } from 'class-transformer'
import { ApiProperty,ApiPropertyOptional } from '@nestjs/swagger'
import { IsDefined, IsIn, IsISO8601, IsLatitude, IsLongitude, IsNumber, IsUUID, Matches, Max, Min, ValidateIf, ValidateNested } from 'class-validator'

class Credential {
  @ApiProperty({enum:['QR','PIN']})
  @IsIn(['QR','PIN']) method!:'QR'|'PIN'
  @ApiPropertyOptional() @ValidateIf(c=>c.method==='QR' || c.token!==undefined) @Matches(/^[A-Za-z0-9_-]{43}$/) token?:string
  @ApiPropertyOptional({format:'uuid'}) @ValidateIf(c=>c.method==='PIN' || c.workplaceId!==undefined) @IsUUID() workplaceId?:string
  @ApiPropertyOptional({pattern:'^[0-9]{5}$'}) @ValidateIf(c=>c.method==='PIN' || c.pin!==undefined) @Matches(/^\d{5}$/) pin?:string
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
  @ApiProperty({type:Credential}) @IsDefined() @ValidateNested() @Type(()=>Credential) credential!:Credential
  @ApiProperty({type:Location}) @IsDefined() @ValidateNested() @Type(()=>Location) location!:Location
}
