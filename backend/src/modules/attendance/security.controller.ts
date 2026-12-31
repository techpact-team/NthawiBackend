import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, UseGuards, UseInterceptors } from '@nestjs/common'
import { ApiProperty } from '@nestjs/swagger'
import { ApiContractNoContent, ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiUuidPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { ApiError } from '../../common/api-error'
import { DeviceRegistrationStatusResponse } from '../../common/api-contract.dto'
import { Tenants, audit, requireRole } from '../../database/tenant'
import { Actor, SessionGuard } from '../auth/session.guard'
import type { Identity } from '../auth/auth.service'
import { RateLimit } from '../auth/rate-limit'
import { self } from './attendance.service'
import { deviceRegistrationSummary, employeeReadiness, sanitizeEmployeeCredential } from './employee-readiness'
import { assertionOptions, registerCredential, registrationOptions, reviewCredential, statusFields } from './personal-credentials'
import { AssertionOptions, CredentialDecision, ManagerPermission, PersonalCredentialStatus, RegistrationCodeInput, RegistrationCodeResponse, RegistrationInput, RegistrationOptions, SecurityPolicy, SupervisionConfirmation } from './personal-credential.dto'
import { startCheckIn } from './check-in-start'
import { AssertionRequest, CheckInStartInput, CheckInStartResponse } from './attempt.dto'
import { cancelRegistration, generateRegistration, requestReplacement, reviewScope, supervisedEmployee } from './device-registration'
import { SecurityAuditInterceptor } from './security-audit.interceptor'

import { automaticAvailable } from './onboarding'

class ReviewIndicator {
  @ApiProperty({format:'uuid'}) employeeId!:string
  @ApiProperty({enum:['replacements','replacement_requests','registration_denials','verification_failures','revoked_key_presented','workplace_denials','rapid_transition']}) indicator!:string
  @ApiProperty({type:'integer'}) count!:number
}
@Controller('organisations/:org/attendance/security')
@UseGuards(SessionGuard)
@UseInterceptors(SecurityAuditInterceptor)
@ApiCookieSession()
@ApiOrganisationPath()
export class AttendanceSecurityController {
  constructor(private tenants:Tenants,private limits:RateLimit) {}

  @Get('policy') @ApiContractResponse(200,SecurityPolicy,'Effective policy for this organisation.')
  readPolicy(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>tx.organisation.findUniqueOrThrow({where:{id:c.organisationId},select:{attendanceSecurity:true,registrationMode:true}}))
  }
  @Put('managers/:id') @ApiUuidPath() @ApiWriteRequestHeader() @ApiContractResponse(200,ManagerPermission,'Owner grants or withdraws credential management for a supervisor membership, limited to assigned workplaces.')
  manager(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:ManagerPermission) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      const permission=await tx.membership.update({where:{id,organisationId:c.organisationId,role:'SUPERVISOR',status:'ACTIVE'},
        data:input,select:{manageAttendanceCredentials:true}})
      await audit(tx,c,`credential.manager.${input.manageAttendanceCredentials?'granted':'withdrawn'}`,id)
      return permission
    })
  }
  @Put('policy') @ApiWriteRequestHeader() @ApiContractResponse(200,SecurityPolicy,'Owner-only. Applies to both clock actions.')
  policy(@Actor() a:Identity,@Param('org') org:string,@Body() input:SecurityPolicy) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      const result=await tx.organisation.update({where:{id:c.organisationId},data:input,select:{attendanceSecurity:true,registrationMode:true}})
      await audit(tx,c,`attendance.security.${result.attendanceSecurity}`,c.organisationId)
      if (input.registrationMode) await audit(tx,c,'credential.registration_mode.'+input.registrationMode,c.organisationId)
      return result
    },{lockOrganisation:true})
  }
  @Get('status') @ApiContractResponse(200,DeviceRegistrationStatusResponse,'Authoritative employee device registration status without internal technical identifiers.')
  status(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      const employee=await self(tx,c)
      const [orgRow, readinessMap, credentials]=await Promise.all([
        tx.organisation.findUniqueOrThrow({where:{id:c.organisationId},select:{attendanceSecurity:true}}),
        employeeReadiness(tx,c.organisationId,[employee.id]),
        tx.personalCredential.findMany({where:{organisationId:c.organisationId,employeeId:employee.id},
          select:{status:true,revocationReason:true},orderBy:{createdAt:'desc'}}),
      ])
      return {...deviceRegistrationSummary(readinessMap.get(employee.id)!,orgRow.attendanceSecurity,credentials),
        automaticAvailable:await automaticAvailable(tx,c,employee.id)}
    })
  }
  @Get('me') @ApiContractResponse(200,[PersonalCredentialStatus],'Own enrolments, including revoked and pending credentials.')
  mine(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      const rows=await tx.personalCredential.findMany({
        where:{organisationId:c.organisationId,employeeId:(await self(tx,c)).id},select:statusFields,orderBy:{createdAt:'desc'}})
      return rows.map(sanitizeEmployeeCredential)
    })
  }
  @Get('credentials') @ApiContractResponse(200,[PersonalCredentialStatus],'Review directory of pending and previous credentials. Owners or explicitly delegated workplace supervisors.')
  directory(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      const scope=await reviewScope(tx,c)
      return tx.personalCredential.findMany({where:{organisationId:c.organisationId,...scope},select:statusFields,orderBy:{createdAt:'desc'}})
    })
  }
  @Post('employees/:id/registration-code') @ApiUuidPath() @ApiWriteRequestHeader() @ApiContractResponse(201,RegistrationCodeResponse,'Onboarding: issue a five-minute code for an invited or active employee after identity verification. Only the activated employee can redeem it. For employer-initiated replacement explicitly set replaceExisting:true; the approved key remains active until replacement approval. Supersedes earlier codes, ceremonies and pending credentials.')
  generate(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:SupervisionConfirmation) {
    return this.tenants.run(a.userId,org,(tx,c)=>generateRegistration(tx,c,id,input.identityVerified,input.replaceExisting))
  }
  @Delete('employees/:id/registration-code') @HttpCode(204) @ApiUuidPath() @ApiWriteRequestHeader() @ApiContractNoContent(204,'Cancel the code, registration ceremony and any pending enrolment. Approved keys remain usable.')
  cancel(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      await supervisedEmployee(tx,c,id)
      await cancelRegistration(tx,c,id)
      await audit(tx,c,'credential.registration_cancelled',id)
    })
  }
  @Post('replacement-requests') @HttpCode(204) @ApiWriteRequestHeader() @ApiContractNoContent(204,'Request supervised replacement of your credential. Requires an existing approved or previously revoked credential. Notifies the owner; grants no attendance permission.',{rateLimited:true})
  async replacement(@Actor() a:Identity,@Param('org') org:string) {
    await this.limits.check('credential-replacement',a.userId,6)
    return this.tenants.run(a.userId,org,async(tx,c)=>requestReplacement(tx,c,(await self(tx,c)).id))
  }
  @Post('registration/automatic') @ApiWriteRequestHeader() @ApiContractResponse(201,RegistrationOptions,'Begin first device registration for a verified invited employee. Requires independent approval.',{rateLimited:true})
  async automatic(@Actor() a:Identity,@Param('org') org:string) {
    await this.limits.check('credential-enrol',a.userId,12)
    return this.tenants.run(a.userId,org,async(tx,c)=>registrationOptions(tx,c,await self(tx,c),a.sessionId,null))
  }
  @Post('registration/options') @ApiWriteRequestHeader() @ApiContractResponse(201,RegistrationOptions,'Consume the supervised code and return WebAuthn creation options. Requires login within five minutes; limited to 12 requests per account per 15 minutes.',{rateLimited:true})
  async start(@Actor() a:Identity,@Param('org') org:string,@Body() input:RegistrationCodeInput) {
    await this.limits.check('credential-enrol',a.userId,12)
    return this.tenants.run(a.userId,org,async(tx,c)=>registrationOptions(tx,c,await self(tx,c),a.sessionId,input.registrationCode))
  }
  @Post('registration') @ApiWriteRequestHeader() @ApiContractResponse(201,PersonalCredentialStatus,'Verify attestation; create pending enrolment. Replacement follows the same approval procedure.')
  async finish(@Actor() a:Identity,@Param('org') org:string,@Body() input:RegistrationInput) {
    const key=await this.tenants.run(a.userId,org,async(tx,c)=>registerCredential(tx,c,(await self(tx,c)).id,a.sessionId,input))
    if(key instanceof ApiError) throw key
    return sanitizeEmployeeCredential(key)
  }
  @Post('credentials/:id/review') @ApiUuidPath() @ApiWriteRequestHeader() @ApiContractResponse(201,PersonalCredentialStatus,'Independent owner or delegated supervisor decision. Approving a replacement atomically revokes the old key. Revocation requires a reason.')
  review(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:CredentialDecision) {
    return this.tenants.run(a.userId,org,(tx,c)=>reviewCredential(tx,c,id,input))
  }
  @Post('check-in/start') @ApiWriteRequestHeader() @ApiContractResponse(201,CheckInStartResponse,'Reserve the server time for a matching online check-in for up to 45 seconds. Never records attendance.',{rateLimited:true})
  async begin(@Actor() a:Identity,@Param('org') org:string,@Body() input:CheckInStartInput) {
    await this.limits.check('attendance-start',a.userId,60)
    return this.tenants.run(a.userId,org,async(tx,c)=>startCheckIn(tx,c,(await self(tx,c)).id,a.sessionId,input))
  }
  @Post('assertion/options') @ApiWriteRequestHeader() @ApiContractResponse(201,AssertionOptions,'Validate workplace proof, fresh fix and approved key. Challenge binds session, organisation, employee, resolved workplace, action, request ID, and the supplied credential and location. Submit this exact payload with the assertion.',{rateLimited:true})
  async assertion(@Actor() a:Identity,@Param('org') org:string,@Body() input:AssertionRequest) {
    await this.limits.check('attendance-challenge',a.userId,90)
    const result=await this.tenants.run(a.userId,org,async(tx,c)=>assertionOptions(tx,c,(await self(tx,c)).id,a.sessionId,input))
    if (result instanceof ApiError) throw result
    return result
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
         UNION ALL SELECT employee_id,'verification_failures' FROM attempts WHERE rejection_reason IN ('attendance_verification_failed','credential_pending')
         UNION ALL SELECT e.id,CASE WHEN l.action='credential.replacement_requested' THEN 'replacement_requests'
           WHEN l.action LIKE 'credential.denied.assertion.%' THEN 'verification_failures' ELSE 'registration_denials' END
           FROM audit_logs l JOIN employees e ON e.organisation_id=l.organisation_id AND e.id=l.resource_id
           WHERE l.organisation_id=${c.organisationId}::uuid AND l.created_at>=now()-interval '7 days'
           AND (l.action='credential.replacement_requested' OR l.action LIKE 'credential.denied.%')
        UNION ALL SELECT employee_id,'workplace_denials' FROM attempts WHERE rejection_reason IN ('invalid_pin','invalid_qr','workplace_not_assigned')
        UNION ALL SELECT employee_id,'replacements' FROM personal_credentials k WHERE organisation_id=${c.organisationId}::uuid
          AND created_at>=now()-interval '7 days' AND EXISTS(SELECT FROM personal_credentials old WHERE old.organisation_id=k.organisation_id
            AND old.employee_id=k.employee_id AND old.created_at<k.created_at)
      ) SELECT employee_id AS "employeeId",indicator,count(*)::int AS count FROM signals GROUP BY employee_id,indicator
        HAVING count(*)>=CASE WHEN indicator IN ('replacements','replacement_requests') THEN 2 WHEN indicator IN ('verification_failures','workplace_denials') THEN 3 ELSE 1 END
        ORDER BY employee_id,indicator`
    })
  }
}
