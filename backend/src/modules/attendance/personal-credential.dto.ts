import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { Equals, IsBoolean, IsIn, Matches, MaxLength, ValidateIf } from 'class-validator'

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
export class SupervisionConfirmation {
  @ApiProperty({type:'boolean',enum:[true],description:'Employer has physically verified the named employee.'})
  @Equals(true) identityVerified!:boolean
  @ApiPropertyOptional({description:'Explicitly initiate replacement of an approved or previously revoked credential, even without an employee request.'})
  @ValidateIf(o=>o.replaceExisting!==undefined) @IsBoolean() replaceExisting?:boolean
}
export class RegistrationCodeInput {
  @ApiProperty({pattern:'^[A-Za-z0-9_-]{22}$'}) @Matches(/^[A-Za-z0-9_-]{22}$/) registrationCode!:string
}
export class RegistrationCodeResponse extends RegistrationCodeInput {
  @ApiProperty({format:'date-time'}) expiresAt!:Date
}
export class ManagerPermission {
  @ApiProperty() @IsBoolean() manageAttendanceCredentials!:boolean
}
export const securityModes=['optional','required','required_non_backup']
export class SecurityPolicy {
  @ApiPropertyOptional({enum:['automatic','supervised']})
  @ValidateIf(o=>o.registrationMode!==undefined) @IsIn(['automatic','supervised']) registrationMode?:string
  @ApiProperty({enum:securityModes}) @IsIn(securityModes) attendanceSecurity!:string
}
export class CredentialDecision {
  @ApiProperty({enum:['approve','reject','revoke']}) @IsIn(['approve','reject','revoke']) decision!:'approve'|'reject'|'revoke'
  @ApiPropertyOptional({description:'Required for revocation.',enum:['lost','damaged','compromised','employer_decision']})
  @ValidateIf(o=>o.decision==='revoke' || o.reason!==undefined) @IsIn(['lost','damaged','compromised','employer_decision']) reason?:string
}
export class PersonalCredentialStatus {
  @ApiProperty({format:'uuid'}) id!:string
  @ApiProperty({format:'uuid'}) organisationId!:string
  @ApiProperty({readOnly:true,pattern:'^NTW-[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$',description:'Public Nthawi registration reference. Never a proof of possession or a WebAuthn rawId.'}) attendanceDeviceId!:string
  @ApiProperty({format:'uuid'}) employeeId!:string
  @ApiProperty({enum:['pending','approved','rejected','revoked']}) status!:string
  @ApiProperty() backupEligible!:boolean
  @ApiProperty() backedUp!:boolean
  @ApiProperty({format:'date-time'}) createdAt!:Date
  @ApiProperty({type:String,format:'date-time',nullable:true}) approvedAt!:Date|null
  @ApiProperty({type:String,format:'uuid',nullable:true}) approvedBy!:string|null
  @ApiProperty({type:String,format:'date-time',nullable:true}) lastVerifiedAt!:Date|null
  @ApiProperty({type:String,format:'date-time',nullable:true}) revokedAt!:Date|null
  @ApiProperty({type:String,nullable:true}) revocationReason!:string|null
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
  @ApiProperty({type:'array',items:{type:'string',enum:['client-device']},description:'Prefer the platform authenticator when supported.'}) hints!:string[]
  @ApiProperty({type:[CredentialDescriptor]}) excludeCredentials!:CredentialDescriptor[]
}
