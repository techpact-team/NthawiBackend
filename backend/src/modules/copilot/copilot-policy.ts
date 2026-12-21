import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { plainToInstance } from 'class-transformer'
import { validateSync } from 'class-validator'
import { open, seal } from '../../common/secrets'
import type { Identity } from '../auth/auth.service'
import { pilotConfig } from '../../config/copilot'
export { pilotConfig } from '../../config/copilot'
import { EmployeeInput, CreateWorkplaceInput } from '../workforce/workforce.dto'
import { ScheduleInput } from '../schedules/schedules.module'

export const model = 'openai/gpt-oss-20b'
export const confirmationLifetime = 5 * 60_000
const purpose = 'nthawi-copilot-plan-v1'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function allowed(actor: Identity) {
  const config = pilotConfig()
  return config.enabled && !actor.platformAdmin && (config.allUsers || config.users.includes(actor.userId.toLowerCase()))
}
export function requirePilot(actor: Identity) {
  if (!pilotConfig().enabled) throw new ServiceUnavailableException()
  if (!allowed(actor)) throw new ForbiddenException()
}
function object(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException()
  return value as Record<string,unknown>
}
function keys(value: Record<string,unknown>, allowedKeys: string[]) {
  if (Object.keys(value).some(k=>!allowedKeys.includes(k))) throw new BadRequestException()
}
function name(value: unknown) {
  if (typeof value !== 'string' || value.trim().length < 2 || value.trim().length > 120) throw new BadRequestException()
  return value.trim()
}
function dto<T extends object>(cls: new()=>T, input: Record<string,unknown>): T {
  const result = plainToInstance(cls,input)
  if (validateSync(result,{whitelist:true,forbidNonWhitelisted:true,forbidUnknownValues:true}).length) throw new BadRequestException()
  return result
}
function employees(value: unknown, optional=false) {
  if (value===undefined && optional) return []
  if (!Array.isArray(value) || value.length<1 || value.length>5) throw new BadRequestException()
  const result = value.map(item=>{
    const row=object(item)
    keys(row,['fullName','email','position'])
    if (typeof row.fullName!=='string'||typeof row.position!=='string') throw new BadRequestException()
    return dto(EmployeeInput,{...row,fullName:row.fullName.trim(),position:row.position.trim(),role:'employee',clientRequestId:randomUUID()})
  })
  if (new Set(result.map(row=>row.email)).size!==result.length) throw new BadRequestException()
  return result
}
export type Action =
  | {kind:'workspace'; name:string; employees:EmployeeInput[]}
  | {kind:'employees'; employees:EmployeeInput[]}
  | {kind:'schedule'; input:ScheduleInput}
  | {kind:'workplace'; input:CreateWorkplaceInput}
  | {kind:'invite'; employeeId:string; email:string; fullName:string}

export function parseAction(tool: string, value: unknown): Exclude<Action,{kind:'invite'}> {
  const args=object(value)
  switch(tool) {
    case 'create_workspace':
      keys(args,['name','employees'])
      return {kind:'workspace',name:name(args.name),employees:employees(args.employees,true)}
    case 'create_employees':
      keys(args,['employees'])
      return {kind:'employees',employees:employees(args.employees)}
    case 'create_schedule':
      keys(args,['name','startTime','endTime','days','breakMinutes','graceMinutes'])
      return {kind:'schedule',input:dto(ScheduleInput,args)}
    case 'create_workplace':
      keys(args,['name','address','latitude','longitude','radiusMeters','maxAccuracyMetres'])
      return {kind:'workplace',input:dto(CreateWorkplaceInput,{...args,locationSource:'MANUAL_MAP',geofenceEnabled:true})}
    default: throw new BadRequestException()
  }
}
export type Plan = {id:string; userId:string; sessionId:string; organisationId:string|null; expires:number; action:Action}
export function makePlan(actor:Identity,organisationId:string|null,action:Action,now=Date.now()) {
  const plan:Plan={id:randomUUID(),userId:actor.userId,sessionId:actor.sessionId,organisationId,expires:now+confirmationLifetime,action}
  return {plan,token:seal(JSON.stringify(plan),purpose)}
}
export function readPlan(actor:Identity,token:string,now=Date.now()):Plan {
  let plan:Plan
  try { plan=JSON.parse(open(token,purpose)) as Plan } catch { throw new BadRequestException() }
  if (plan.userId!==actor.userId||plan.sessionId!==actor.sessionId) throw new ForbiddenException()
  if (!uuid.test(plan.id)||!Number.isFinite(plan.expires)||plan.expires<=now||plan.expires>now+confirmationLifetime) throw new BadRequestException()
  return plan
}
export function describe(action:Action) {
  const employeeLines=(rows:EmployeeInput[])=>rows.map(e=>'Register '+e.fullName+' ('+e.email+') — '+e.position+'; role: employee; no workplace/schedule assigned; queue invitation email.')
  switch(action.kind) {
    case 'workspace':return ['Create organisation: '+action.name,...employeeLines(action.employees)]
    case 'employees':return employeeLines(action.employees)
    case 'schedule':return ['Create schedule: '+action.input.name,'Hours: '+action.input.startTime+'–'+action.input.endTime+'; days (Sun=0): '+action.input.days.join(', ')+'; break '+action.input.breakMinutes+' min; grace '+action.input.graceMinutes+' min.']
    case 'workplace':return ['Create workplace: '+action.input.name,'Address: '+action.input.address,'Confirm map location: '+action.input.latitude+', '+action.input.longitude+'; radius '+action.input.radiusMeters+' m; maximum GPS uncertainty '+action.input.maxAccuracyMetres+' m.']
    case 'invite':return ['Resend invitation to '+action.fullName+' ('+action.email+'); replaces pending email invitations.']
  }
}

export const productDescription = 'Nthawi is a workforce attendance app for Malawian workplaces. Owners set up workplaces, invite employees and assign shifts. Employees clock in and out using a workplace QR code or PIN and a location check. A registered device may also be required. Offline entries are sent for review when the connection returns. Owners and authorised supervisors can review corrections and attendance reports.'

export function productAnswer(message: string) {
  const question = message.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9' ]/g, ' ').trim().replace(/\s+/g, ' ')
  if (/^(?:(?:please |can you |could you )+)?(?:what (?:is|does) |what's |how does |tell me about |explain |describe |introduce |define )?(?:the )?nthawi(?: (?:app|application|project|system|platform))?(?: (?:do|work|all about|about|used for|for))?$/.test(question))
    return productDescription
  if (/^(?:do|does|will) (?:the |my )?(?:workplace )?(?:qr(?: code)?|pin|qr(?: code)? and pin)s? expire$/.test(question))
    return 'The workplace QR code and PIN have no automatic expiry. The owner can replace them. Deleting the workplace or deactivating its last owner revokes them. A separate device registration code is temporary.'
}
