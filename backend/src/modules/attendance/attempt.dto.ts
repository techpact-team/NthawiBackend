import { Type } from 'class-transformer'
import { ApiProperty,ApiPropertyOptional } from '@nestjs/swagger'
import { IsIn, IsNumber, IsObject, IsUUID, Matches, Max, Min, ValidateIf, ValidateNested } from 'class-validator'
import { CaptureTimestamp, Coordinates } from '../../common/location'
import { AssertionInput } from './personal-credential.dto'

class Credential {
  @ApiProperty({enum:['QR','PIN'],description:'Selects which other credential fields are required.'})
  @IsIn(['QR','PIN']) method!:'QR'|'PIN'
  @ApiPropertyOptional({pattern:'^[A-Za-z0-9_-]{43}$',description:'Required when method is QR; must be omitted for PIN.'}) @ValidateIf(c=>c.method==='QR' || c.token!==undefined) @Matches(/^[A-Za-z0-9_-]{43}$/) token?:string
  @ApiPropertyOptional({format:'uuid',description:'Required when method is PIN; must be omitted for QR.'}) @ValidateIf(c=>c.method==='PIN' || c.workplaceId!==undefined) @IsUUID() workplaceId?:string
  @ApiPropertyOptional({pattern:'^\\d{5}$',description:'Required when method is PIN; must be omitted for QR.'}) @ValidateIf(c=>c.method==='PIN' || c.pin!==undefined) @Matches(/^\d{5}$/) pin?:string
}
class Location extends Coordinates {
  @ApiProperty({minimum:0,maximum:10000}) @IsNumber() @Min(0) @Max(10000) accuracyMetres!:number
  @ApiProperty({format:'date-time',description:'Selected device reading with an explicit timezone. At most 120 seconds old or 30 seconds ahead of server time.'}) @CaptureTimestamp() capturedAt!:string
}
export class CheckInStartResponse {
  @ApiProperty({format:"date-time"}) startedAt!:Date
}
export class CheckInStartInput {
  @ApiProperty({format:'uuid'}) @IsUUID() clientRequestId!:string
  @ApiProperty({enum:['CHECK_IN','CHECK_OUT']}) @IsIn(['CHECK_IN','CHECK_OUT']) action!:'CHECK_IN'|'CHECK_OUT'
  @ApiProperty({ oneOf: [
    { type: 'object', required: ['method', 'token'], properties: { method: { type: 'string', enum: ['QR'] }, token: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' } }, additionalProperties: false },
    { type: 'object', required: ['method', 'workplaceId', 'pin'], properties: { method: { type: 'string', enum: ['PIN'] }, workplaceId: { type: 'string', format: 'uuid' }, pin: { type: 'string', pattern: '^\\d{5}$' } }, additionalProperties: false },
  ], description: 'QR mode requires method and token. PIN mode requires method, workplaceId and a five-digit pin.' }) @IsObject() @ValidateNested() @Type(()=>Credential) credential!:Credential
}
export class AssertionRequest extends CheckInStartInput {
  @ApiProperty({type:Location,description:'One selected position estimate; do not send a list of readings.'}) @IsObject() @ValidateNested() @Type(()=>Location) location!:Location
}
export class AttemptInput extends AssertionRequest {
  @ApiPropertyOptional({type:AssertionInput,description:'Fresh personal WebAuthn assertion when attendance security is enforced.'})
  @ValidateIf(o=>o.assertion!==undefined) @IsObject() @ValidateNested() @Type(()=>AssertionInput) assertion?:AssertionInput
}
