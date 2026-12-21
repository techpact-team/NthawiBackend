import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common'
import { Database } from '../../database/database.module'
import { audit, requireRole, Tenants, Tx, Workspace } from '../../database/tenant'
import { digest } from '../../common/secrets'
import type { Identity } from '../auth/auth.service'
import { Employees } from '../workforce/employees.service'
import { Workplaces } from '../workforce/workplaces.service'
import { Schedules } from '../schedules/schedules.module'
import { Register } from '../attendance/attendance.module'
import { summary } from '../reports/reports.module'
import { CopilotMessageInput, CopilotReply } from './copilot.dto'
import { Action, Plan, describe, productAnswer, makePlan, parseAction, readPlan, requirePilot } from './copilot-policy'
import { GroqProvider } from './groq.provider'

@Injectable()
export class Copilot {
  constructor(private db:Database,private tenants:Tenants,private employees:Employees,private workplaces:Workplaces,
    private schedules:Schedules,private register:Register,private provider:GroqProvider) {}

  private async consume(tx:Tx,plan:Plan) {
    // Confirmation and the domain writes share the same transaction. A retry after
    // a lost committed response conflicts instead of creating another workspace/email.
    const inserted=await tx.$queryRaw<{id:string}[]>`
      INSERT INTO rate_limit_counters(key,hits,expires_at)
      SELECT ${digest('copilot-plan:'+plan.id)},1,${new Date(plan.expires+60_000)}
      WHERE now()<${new Date(plan.expires)}
      ON CONFLICT(key) DO NOTHING RETURNING id`
    if(!inserted.length) throw new ConflictException()
  }
  private async resolveScope(actor:Identity,org?:string) {
    if(!org) return null
    return this.tenants.run(actor.userId,org,async(_tx,c)=>({id:c.organisationId,role:c.role}))
  }
  async message(actor:Identity,input:CopilotMessageInput):Promise<CopilotReply> {
    requirePilot(actor)
    const scope=await this.resolveScope(actor,input.organisation)
    const answer = productAnswer(input.message)
    if (answer) return { text: answer }
    const reply=await this.provider.respond(actor.userId,scope?.role??null,input.message,input.context)
    if(!reply.call) return {text:reply.text}
    const {name,args}=reply.call
    if(name==='search_employees'||name==='attendance_summary'||name==='resend_invitation') {
      if(!scope) throw new ForbiddenException()
      if(!args||typeof args!=='object'||Array.isArray(args)) throw new BadRequestException()
      const a=args as Record<string,unknown>
      return this.tenants.run(actor.userId,scope.id,async(tx,c)=>{
        if(name==='search_employees') {
          if(typeof a.query!=='string'||!a.query.trim()||a.query.length>120||Object.keys(a).length!==1) throw new BadRequestException()
          const q=a.query.toLowerCase().trim()
          const found=(await this.employees.list(tx,c)).filter(e=>e.fullName.toLowerCase().includes(q)||e.employeeCode.toLowerCase().includes(q)).slice(0,10)
          return {text:found.length?found.map(e=>e.fullName+' ('+e.employeeCode+') — '+e.status).join('\n'):'No matching employees in your accessible scope.'}
        }
        if(name==='attendance_summary') {
          if(typeof a.from!=='string'||typeof a.to!=='string'||Object.keys(a).length!==2) throw new BadRequestException()
          const from=a.from,to=a.to
          if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new BadRequestException()
          const start=Date.parse(from),end=Date.parse(to)
          if(!Number.isFinite(start)||!Number.isFinite(end)||new Date(start).toISOString().slice(0,10)!==from||new Date(end).toISOString().slice(0,10)!==to||end<start||end-start>30*86400_000) throw new BadRequestException()
          const data=summary(await this.register.rows(tx,c,{from,to}))
          return {text:['Attendance shifts, '+from+' through '+to+':','Scheduled: '+data.expected,'Checked in: '+data.checkedIn,'Late: '+data.late,'Absent: '+data.absent,'Incomplete: '+data.incomplete,'Completed: '+data.checkedOut].join('\n')}
        }
        requireRole(c,'OWNER')
        if(typeof a.email!=='string'||a.email.length>254||Object.keys(a).length!==1) throw new BadRequestException()
        const e=await tx.employee.findFirst({where:{organisationId:c.organisationId,email:a.email.trim().toLowerCase(),status:'invited',membershipId:null},select:{id:true,email:true,fullName:true}})
        if(!e?.email) return {text:'No matching invited employee. Check the email or employee invitation status.'}
        return this.preview(actor,c.organisationId,{kind:'invite',employeeId:e.id,email:e.email,fullName:e.fullName})
      })
    }
    let action:Action
    try { action=parseAction(name,args) } catch(error) {
      if(error instanceof BadRequestException) return {text:'Some required details are missing or invalid. Please provide the exact names, emails, positions, dates or settings requested. No changes were made.'}
      throw error
    }
    if(action.kind==='workspace') return this.preview(actor,null,action)
    if(!scope||scope.role!=='OWNER') throw new ForbiddenException()
    return this.preview(actor,scope.id,action)
  }
  private preview(actor:Identity,org:string|null,action:Action):CopilotReply {
    const {token}=makePlan(actor,org,action)
    return {text:'Review the exact proposed changes below. Nothing has been created or sent yet. Confirmation expires in five minutes.',preview:describe(action),confirmationToken:token}
  }
  async confirm(actor:Identity,token:string):Promise<CopilotReply> {
    requirePilot(actor)
    const plan=readPlan(actor,token)
    if(plan.action.kind==='workspace') {
      const action=plan.action
      return this.db.$transaction(async tx=>{
        await this.consume(tx,plan)
        const user=await tx.user.findFirstOrThrow({where:{id:actor.userId,status:'ACTIVE'}})
        const org=await this.tenants.provision(tx,actor.userId,user.email,action.name)
        const membership=await tx.membership.findFirstOrThrow({where:{organisationId:org.id,userId:actor.userId,role:'OWNER',status:'ACTIVE'}})
        const ctx:Workspace={organisationId:org.id,userId:actor.userId,membershipId:membership.id,role:'OWNER'}
        for(const e of action.employees) await this.employees.save(tx,ctx,e)
        await audit(tx,ctx,'copilot.confirmed',plan.id)
        return {text:'Created workspace '+org.name+(action.employees.length?'; registered '+action.employees.length+' employee(s) and queued invitation emails. Delivery is not yet confirmed.':'.'),workspaceSlug:org.slug}
      })
    }
    if(!plan.organisationId) throw new BadRequestException()
    return this.tenants.run(actor.userId,plan.organisationId,async(tx,c)=>{
      requireRole(c,'OWNER')
      await this.consume(tx,plan)
      const action=plan.action
      let text:string
      switch(action.kind) {
        case 'employees':
          for(const e of action.employees) await this.employees.save(tx,c,e)
          text='Registered '+action.employees.length+' employee(s). Invitation emails queued; check delivery status in Employees.'
          break
        case 'schedule':
          await this.schedules.save(tx,c,action.input)
          text='Created schedule '+action.input.name+'.'
          break
        case 'workplace':
          await this.workplaces.save(tx,c,action.input)
          text='Created workplace '+action.input.name+'. View its credentials in Workplace settings.'
          break
        case 'invite': {
          // Check the recipient under a row lock before issuing an email.
          await tx.$queryRaw`SELECT id FROM employees WHERE id=${action.employeeId}::uuid AND organisation_id=${c.organisationId}::uuid FOR UPDATE`
          const current=await tx.employee.findFirst({where:{id:action.employeeId,organisationId:c.organisationId,status:'invited',membershipId:null,email:action.email}})
          if(!current) throw new ConflictException()
          await this.employees.invite(tx,c,action.employeeId,false)
          text='Invitation email queued for '+action.email+'. Check delivery status in Employees.'
          break
        }
        default: throw new BadRequestException()
      }
      await audit(tx,c,'copilot.confirmed',plan.id)
      return {text}
    },{lockOrganisation:true})
  }
  async cancel(actor:Identity,token:string):Promise<CopilotReply> {
    requirePilot(actor)
    const plan=readPlan(actor,token)
    await this.db.$transaction(tx=>this.consume(tx,plan))
    return {text:'Cancelled. No proposed changes were made.'}
  }
}
