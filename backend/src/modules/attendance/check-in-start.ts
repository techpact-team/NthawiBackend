import { BadRequestException, ForbiddenException } from '@nestjs/common'
import { createHmac } from 'node:crypto'
import { secretKey } from '../../common/secrets'
import { Tx, Workspace } from '../../database/tenant'
import { CheckInStartInput } from './attempt.dto'
import { lockEmployee } from './device-registration'

function binding(input:CheckInStartInput) {
  const {method,pin,token,workplaceId}=input.credential
  return createHmac('sha256',secretKey()).update(JSON.stringify([
    'check-in-start',input.clientRequestId,method,workplaceId,pin,token,
  ])).digest('hex')
}

// This is a timing marker only. No PIN oracle, attendance write or authorization
// is possible until the normal, independently verified submission succeeds.
export async function startCheckIn(tx:Tx,c:Workspace,employeeId:string,sessionId:string,input:CheckInStartInput) {
  const {credential,clientRequestId}=input
  if (input.action!=='CHECK_IN' || (credential.method==='QR' ?
    credential.pin!==undefined || credential.workplaceId!==undefined : credential.token!==undefined)) throw new BadRequestException()
  const employee=await lockEmployee(tx,c,employeeId)
  if (employee.status!=='active' || employee.membershipId!==c.membershipId) throw new ForbiddenException()
  const [row]=await tx.$queryRaw<{startedAt:Date}[]>`
    INSERT INTO check_in_starts AS s (organisation_id,employee_id,session_id,request_id,binding)
    VALUES (${c.organisationId}::uuid,${employeeId}::uuid,${sessionId}::uuid,${clientRequestId}::uuid,${binding(input)})
    ON CONFLICT (organisation_id,employee_id) DO UPDATE
    SET session_id=excluded.session_id,request_id=excluded.request_id,binding=excluded.binding,
        started_at=CASE WHEN s.session_id=excluded.session_id AND s.request_id=excluded.request_id
          AND s.binding=excluded.binding THEN s.started_at ELSE excluded.started_at END
    RETURNING started_at AS "startedAt"`
  return row
}

// Under the employee lock, after receipt replay detection. Expired markers
// never backdate a later submission. Older clients still use receipt time.
export async function consumeStart(tx:Tx,c:Workspace,employeeId:string,sessionId:string,input:CheckInStartInput,receivedAt:Date) {
  const [row]=await tx.$queryRaw<{startedAt:Date}[]>`DELETE FROM check_in_starts
    WHERE organisation_id=${c.organisationId}::uuid AND employee_id=${employeeId}::uuid
    AND session_id=${sessionId}::uuid AND request_id=${input.clientRequestId}::uuid AND binding=${binding(input)}
    RETURNING started_at AS "startedAt"`
  if (!row) return null
  const elapsed=receivedAt.getTime()-row.startedAt.getTime()
  return elapsed>=0 && elapsed<=45_000 ? row.startedAt : null
}
