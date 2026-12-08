import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common'
import { Employee, Prisma } from '@prisma/client'
import { audit, requireRole, Tx, Workspace } from '../../database/tenant'
import { EmployeeInput } from './workforce.dto'
import { allowance, effective, localDate, workplaceScope } from './workforcescope'
import { Invitations } from './invitations.service'
import { employeeReadiness } from '../attendance/employee-readiness'
import { cancelRegistration } from '../attendance/device-registration'

@Injectable()
export class Employees {
  constructor(private invitations: Invitations) {}
  async list(tx: Tx,c: Workspace,id?:string,day?:Date) {
    const effectiveDay = day ?? await localDate(tx,c)
    const scope: Prisma.EmployeeWhereInput = {}
    if (c.role==='EMPLOYEE') { scope.membershipId=c.membershipId; scope.status='active' }
    if (c.role==='SUPERVISOR') scope.assignments={some:{...effective(effectiveDay),workplace:await workplaceScope(tx,c,effectiveDay)}}
    const rows = await tx.employee.findMany({where:{organisationId:c.organisationId,id,...scope},orderBy:{fullName:'asc'},
      include:{assignments:{where:{...effective(effectiveDay),isPrimary:true}},schedules:{where:effective(effectiveDay)}, membership:{select:{supervised:{select:{workplaceId:true}}}}}})
    const readiness=await employeeReadiness(tx,c.organisationId,rows.map(e=>e.id))
    return rows.map(({assignments,schedules,membership,...employee}) => ({...employee,...readiness.get(employee.id)!,
      employmentStartDate:employee.employmentStartDate.toISOString().slice(0,10),
      employmentEndDate:employee.employmentEndDate?.toISOString().slice(0,10) ?? null,workplaceId:assignments[0]?.workplaceId ?? null,
      scheduleId:schedules[0]?.scheduleId ?? null,supervisedWorkplaceIds:membership?.supervised.map(w=>w.workplaceId) ?? []}))
  }
  private async assign(tx: Tx,c: Workspace,e: Employee,workplaceId:string|null) {
    const day = await localDate(tx,c)
    const current = await tx.employeeWorkplace.findFirst({where:{organisationId:c.organisationId,employeeId:e.id,isPrimary:true,...effective(day)}})
    if ((current?.workplaceId ?? null) === workplaceId) return
    if (workplaceId) await tx.workplace.findFirstOrThrow({where:{id:workplaceId,organisationId:c.organisationId,status:'active'}})
    if (current) {
      if (current.effectiveFrom.getTime()===day.getTime()) await tx.employeeWorkplace.delete({where:{id:current.id}})
      else await tx.employeeWorkplace.update({where:{id:current.id},data:{effectiveTo:new Date(day.getTime()-86400_000)}})
    }
    if (workplaceId) await tx.employeeWorkplace.create({data:{organisationId:c.organisationId,employeeId:e.id,workplaceId,effectiveFrom:day}})
  }
  async save(tx: Tx,c: Workspace,input: EmployeeInput,id?:string) {
    requireRole(c,'OWNER')
    const {workplaceId,scheduleId,...rawData} = input
    const data = { ...rawData, email: rawData.email.trim().toLowerCase() }
    let e: Employee
    let previous: Employee | undefined
    if (id) {
      await tx.$queryRaw`SELECT id FROM employees WHERE id=${id}::uuid AND organisation_id=${c.organisationId}::uuid FOR UPDATE`
      const old = await tx.employee.findFirstOrThrow({where:{organisationId:c.organisationId,id}})
      previous = old
      if (old.membershipId && old.email!==data.email) throw new ConflictException()
      if (old.email!==data.email) await cancelRegistration(tx,c,id)
      e=await tx.employee.update({where:{id},data})
      if (e.membershipId) await tx.membership.updateMany({where:{id:e.membershipId,organisationId:c.organisationId,role:{not:'OWNER'}},
        data:{role:e.role.toUpperCase(),...(e.role!=='supervisor' && {manageAttendanceCredentials:false})}})
    } else {
      await allowance(tx,c,'employee')
      e=await tx.employee.create({data:{...data,organisationId:c.organisationId,employmentStartDate:await localDate(tx,c)}})
    }
    await this.assign(tx,c,e,workplaceId ?? null)
    const day=await localDate(tx,c)
    const current=await tx.scheduleAssignment.findFirst({where:{organisationId:c.organisationId,employeeId:e.id,...effective(day)}})
    if ((current?.scheduleId ?? null)!==(scheduleId ?? null)) {
      if (current?.effectiveFrom.getTime()===day.getTime()) await tx.scheduleAssignment.delete({where:{id:current.id}})
      else if(current) await tx.scheduleAssignment.update({where:{id:current.id},data:{effectiveTo:new Date(day.getTime()-86400_000)}})
      if(scheduleId) {
        await tx.workSchedule.findFirstOrThrow({where:{id:scheduleId,organisationId:c.organisationId,status:'ACTIVE'}})
        await tx.scheduleAssignment.create({data:{organisationId:c.organisationId,employeeId:e.id,scheduleId,effectiveFrom:day}})
      }
    }
    if (e.membershipId) {
      await tx.supervisorWorkplace.deleteMany({where:{organisationId:c.organisationId,membershipId:e.membershipId}})
      if (e.role==='supervisor' && workplaceId) await tx.supervisorWorkplace.create({data:{organisationId:c.organisationId,membershipId:e.membershipId,workplaceId}})
    }
    // Only an identity change replaces a live invitation. An unrelated profile
    // or schedule edit must not silently invalidate a link already emailed.
    if (e.status==='invited' && (!previous || previous.email!==e.email || previous.role!==e.role)) await this.invitations.issue(tx,e)
    await audit(tx,c,id?'employee.updated':'employee.invited',e.id)
    return (await this.list(tx,c,e.id))[0]
  }
  async setActive(tx: Tx,c: Workspace,id:string,active:boolean) {
    requireRole(c,'OWNER')
    await tx.$queryRaw`SELECT id FROM employees WHERE id=${id}::uuid AND organisation_id=${c.organisationId}::uuid FOR UPDATE`
    const e=await tx.employee.findFirstOrThrow({where:{id,organisationId:c.organisationId}})
    if (e.membershipId === c.membershipId) throw new ForbiddenException()
    if ((e.status!=='deactivated') !== active) {
      if (active) await allowance(tx,c,'employee')
      const status=active ? (e.membershipId?'active':'invited') : 'deactivated'
      if (!active) await cancelRegistration(tx,c,id)
      await tx.employee.update({where:{id},data:{status}})
      if (e.membershipId) {
        const changed=await tx.membership.updateMany({where:{id:e.membershipId,organisationId:c.organisationId,role:{not:'OWNER'}},data:{
          status:active?'ACTIVE':'INACTIVE',...(!active && {manageAttendanceCredentials:false})}})
        if (!changed.count) throw new ForbiddenException()
      }
      await tx.$executeRaw`UPDATE invitations SET revoked_at=clock_timestamp()
        WHERE organisation_id=${c.organisationId}::uuid AND employee_id=${id}::uuid AND revoked_at IS NULL AND accepted_at IS NULL`
      if (status==='invited') await this.invitations.issue(tx,{...e,status})
      await audit(tx,c,active?'employee.reactivated':'employee.deactivated',id)
    }
    return (await this.list(tx,c,id))[0]
  }
  async invite(tx: Tx,c: Workspace,id:string,shared:boolean) {
    requireRole(c,'OWNER')
    await tx.$queryRaw`SELECT id FROM employees WHERE id=${id}::uuid AND organisation_id=${c.organisationId}::uuid FOR UPDATE`
    const e=await tx.employee.findFirstOrThrow({where:{id,organisationId:c.organisationId}})
    await audit(tx,c,'employee.invited',id)
    return this.invitations.issue(tx,e,shared)
  }
}
