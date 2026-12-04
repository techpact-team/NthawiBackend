import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common'
import { ApiProperty } from '@nestjs/swagger'
import { ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiUuidPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { ApiError } from '../../common/api-error'
import { Tenants, audit, requireRole } from '../../database/tenant'
import { Actor, SessionGuard } from '../auth/session.guard'
import type { Identity } from '../auth/auth.service'
import { RateLimit } from '../auth/rate-limit'
import { self } from './attendance.service'
import { assertionOptions, registerCredential, registrationOptions, reviewCredential, statusFields } from './personal-credentials'
import { AssertionOptions, AssertionRequest, CredentialDecision, PersonalCredentialStatus, RegistrationInput, RegistrationOptions, SecurityPolicy } from './personal-credential.dto'

class ReviewIndicator {
  @ApiProperty({format:'uuid'}) employeeId!:string
  @ApiProperty({enum:['replacements','verification_failures','revoked_key_presented','workplace_denials','rapid_transition']}) indicator!:string
  @ApiProperty({type:'integer'}) count!:number
}
@Controller('organisations/:org/attendance/security')
@UseGuards(SessionGuard)
@ApiCookieSession()
@ApiOrganisationPath()
export class AttendanceSecurityController {
  constructor(private tenants:Tenants,private limits:RateLimit) {}

  @Put('policy') @ApiWriteRequestHeader() @ApiContractResponse(200,SecurityPolicy,'Owner-only. Applies to both clock actions.')
  policy(@Actor() a:Identity,@Param('org') org:string,@Body() input:SecurityPolicy) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      const result=await tx.organisation.update({where:{id:c.organisationId},data:input,select:{attendanceSecurity:true}})
      await audit(tx,c,`attendance.security.${result.attendanceSecurity}`,c.organisationId)
      return result
    })
  }
  @Get('me') @ApiContractResponse(200,[PersonalCredentialStatus],'Own enrolments, including revoked and pending credentials.')
  mine(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,async(tx,c)=>tx.personalCredential.findMany({
      where:{organisationId:c.organisationId,employeeId:(await self(tx,c)).id},select:statusFields,orderBy:{createdAt:'desc'}}))
  }
  @Get('credentials') @ApiContractResponse(200,[PersonalCredentialStatus],'Owner review directory; no key material.')
  directory(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      return tx.personalCredential.findMany({where:{organisationId:c.organisationId},select:statusFields,orderBy:{createdAt:'desc'}})
    })
  }
  @Post('registration/options') @ApiWriteRequestHeader() @ApiContractResponse(201,RegistrationOptions,'WebAuthn creation options (binary fields in base64url). Requires login within five minutes.',{rateLimited:true})
  async start(@Actor() a:Identity,@Param('org') org:string) {
    await this.limits.check('credential-enrol',a.userId,12)
    return this.tenants.run(a.userId,org,async(tx,c)=>registrationOptions(tx,c,await self(tx,c),a.sessionId))
  }
  @Post('registration') @ApiWriteRequestHeader() @ApiContractResponse(201,PersonalCredentialStatus,'Verify attestation; create pending enrolment. Replacement follows the same approval procedure.')
  async finish(@Actor() a:Identity,@Param('org') org:string,@Body() input:RegistrationInput) {
    const key=await this.tenants.run(a.userId,org,async(tx,c)=>registerCredential(tx,c,(await self(tx,c)).id,a.sessionId,input))
    if(!key) throw new ApiError('ATTENDANCE_VERIFICATION_FAILED')
    return key
  }
  @Post('credentials/:id/review') @ApiUuidPath() @ApiWriteRequestHeader() @ApiContractResponse(201,PersonalCredentialStatus,'Independent owner decision; approving a replacement revokes the old credential.')
  review(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:CredentialDecision) {
    return this.tenants.run(a.userId,org,(tx,c)=>reviewCredential(tx,c,id,input.decision))
  }
  @Post('assertion/options') @ApiWriteRequestHeader() @ApiContractResponse(201,AssertionOptions,'Fresh challenge for one employee, session, organisation, clock action and request ID.',{rateLimited:true})
  async assertion(@Actor() a:Identity,@Param('org') org:string,@Body() input:AssertionRequest) {
    await this.limits.check('attendance-challenge',a.userId,90)
    return this.tenants.run(a.userId,org,async(tx,c)=>assertionOptions(tx,c,(await self(tx,c)).id,a.sessionId,input))
  }
  @Get('indicators') @ApiContractResponse(200,[ReviewIndicator],'Owner-only counts for the last seven days. Review signals, not determinations of misconduct.')
  indicators(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      return tx.$queryRaw<ReviewIndicator[]>`WITH attempts AS (
        SELECT * FROM attendance_attempts WHERE organisation_id=${c.organisationId}::uuid AND server_received_at>=now()-interval '7 days'
      ), fixes AS (
        SELECT employee_id, workplace_id, device_captured_at AS at, accuracy_metres,
          ST_SetSRID(ST_MakePoint(longitude,latitude),4326)::geography AS point
        FROM attempts WHERE verification_result='ACCEPTED' AND latitude IS NOT NULL
      ), transitions AS (
        SELECT *, lag(point) OVER w AS prior,lag(at) OVER w AS prior_at,lag(accuracy_metres) OVER w AS prior_accuracy,
          lag(workplace_id) OVER w AS prior_site FROM fixes WINDOW w AS (PARTITION BY employee_id ORDER BY at,workplace_id)
      ), signals AS (
        SELECT employee_id,'rapid_transition' AS indicator FROM transitions WHERE prior_site<>workplace_id AND
          ST_Distance(point,prior)-accuracy_metres-prior_accuracy > greatest(10000,extract(epoch FROM at-prior_at)*350)
        UNION ALL SELECT employee_id,'revoked_key_presented' FROM attempts WHERE rejection_reason='credential_revoked'
        UNION ALL SELECT employee_id,'verification_failures' FROM attempts WHERE rejection_reason='attendance_verification_failed'
        UNION ALL SELECT employee_id,'workplace_denials' FROM attempts WHERE rejection_reason IN ('invalid_pin','invalid_qr','workplace_not_assigned')
        UNION ALL SELECT employee_id,'replacements' FROM personal_credentials k WHERE organisation_id=${c.organisationId}::uuid
          AND created_at>=now()-interval '7 days' AND EXISTS(SELECT FROM personal_credentials old WHERE old.organisation_id=k.organisation_id
            AND old.employee_id=k.employee_id AND old.created_at<k.created_at)
      ) SELECT employee_id AS "employeeId",indicator,count(*)::int AS count FROM signals GROUP BY employee_id,indicator
        HAVING count(*)>=CASE WHEN indicator='replacements' THEN 2 WHEN indicator IN ('verification_failures','workplace_denials') THEN 3 ELSE 1 END
        ORDER BY employee_id,indicator`
    })
  }
}
