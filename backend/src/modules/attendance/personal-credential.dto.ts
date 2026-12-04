import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { IsIn, IsUUID, Matches, MaxLength, ValidateIf } from 'class-validator'

const base64url=/^[A-Za-z0-9_-]+$/
export class CredentialResponseInput {
  @ApiProperty({description:'Base64url credential rawId.'}) @Matches(base64url) @MaxLength(1366) id!:string
  @ApiProperty() @Matches(base64url) @MaxLength(8192) clientDataJSON!:string
}
export class RegistrationInput extends CredentialResponseInput {
  @ApiProperty() @Matches(base64url) @MaxLength(24000) attestationObject!:string
}
export class AssertionInput extends CredentialResponseInput {
  @ApiProperty() @Matches(base64url) @MaxLength(8192) authenticatorData!:string
  @ApiProperty() @Matches(base64url) @MaxLength(2048) signature!:string
  @ApiPropertyOptional() @ValidateIf(o=>o.userHandle!==undefined) @Matches(base64url) @MaxLength(86) userHandle?:string
}
export class AssertionRequest {
  @ApiProperty({enum:['CHECK_IN','CHECK_OUT']}) @IsIn(['CHECK_IN','CHECK_OUT']) action!:'CHECK_IN'|'CHECK_OUT'
  @ApiProperty({format:'uuid'}) @IsUUID() clientRequestId!:string
}
export const securityModes=['optional','required','required_non_backup']
export class SecurityPolicy {
  @ApiProperty({enum:securityModes}) @IsIn(securityModes) attendanceSecurity!:string
}
export class CredentialDecision {
  @ApiProperty({enum:['approve','reject','revoke']}) @IsIn(['approve','reject','revoke']) decision!:'approve'|'reject'|'revoke'
}
export class PersonalCredentialStatus {
  @ApiProperty({format:'uuid'}) id!:string
  @ApiProperty({format:'uuid'}) employeeId!:string
  @ApiProperty({enum:['pending','approved','rejected','revoked']}) status!:string
  @ApiProperty() backupEligible!:boolean
  @ApiProperty() backedUp!:boolean
  @ApiProperty({format:'date-time'}) createdAt!:Date
}
class CredentialDescriptor {
  @ApiProperty({enum:['public-key']}) type!:string
  @ApiProperty() id!:string
}
export class AssertionOptions {
  @ApiProperty() challenge!:string
  @ApiProperty() rpId!:string
  @ApiProperty() timeout!:number
  @ApiProperty({enum:['required']}) userVerification!:string
  @ApiProperty({type:[CredentialDescriptor]}) allowCredentials!:CredentialDescriptor[]
}
export class RegistrationOptions {
  @ApiProperty() challenge!:string
  @ApiProperty() timeout!:number
  @ApiProperty({type:'object',required:['name','id'],properties:{name:{type:'string'},id:{type:'string'}}}) rp!:object
  @ApiProperty({type:'object',required:['name','id','displayName'],properties:{name:{type:'string'},id:{type:'string'},displayName:{type:'string'}}}) user!:object
  @ApiProperty({type:'array',items:{type:'object',required:['type','alg'],properties:{type:{type:'string'},alg:{type:'integer'}}}}) pubKeyCredParams!:object[]
  @ApiProperty({enum:['none']}) attestation!:string
  @ApiProperty({type:'object',required:['userVerification'],properties:{userVerification:{type:'string',enum:['required']}}}) authenticatorSelection!:object
  @ApiProperty({type:[CredentialDescriptor]}) excludeCredentials!:CredentialDescriptor[]
}
