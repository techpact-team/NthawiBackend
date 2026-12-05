import { BadRequestException, ConflictException, Injectable } from '@nestjs/common'
import { Employee } from '@prisma/client'
import * as argon from 'argon2'
import { Database } from '../../database/database.module'
import { audit, Tx } from '../../database/tenant'
import { digest, token } from '../../common/secrets'
import { AuthMail } from '../auth/mail'
import { hashPassword } from '../auth/auth.service'

@Injectable()
export class Invitations {
  constructor(private db: Database,private mail: AuthMail) {}
  async issue(tx: Tx,e: Employee,shared=false) {
    if (e.status !== 'invited' || e.membershipId) throw new ConflictException()
    await tx.invitation.updateMany({where:{organisationId:e.organisationId,employeeId:e.id,acceptedAt:null,revokedAt:null},data:{revokedAt:new Date()}})
    const raw = `${e.organisationId}.${shared?'S':'M'}${token()}`
    const invitation=await tx.invitation.create({data:{organisationId:e.organisationId,employeeId:e.id,email:e.email,role:e.role,
      tokenHash:digest(raw),expiresAt:new Date(Date.now()+48*3600_000)}})
    const path = `/invitation?token=${raw}`
    if (!shared) await this.mail.enqueue(tx,e.email,'Join your nthawi workplace',path)
    await tx.outboxEvent.create({data:{organisationId:e.organisationId,kind:'employee.invited',resourceId:invitation.id}})
    return shared ? {activationLink:`${process.env.APP_ORIGIN}${path}`} : undefined
  }
  async redeem(raw:string,password?:string) {
    const [organisationId,nonce] = raw.split('.')
    return this.db.$transaction(async tx => {
      // The tenant prefix only routes the lookup. The full secret digest,
      // lifecycle and employee binding authorise this single invitation.
      await tx.$queryRaw`SELECT set_config('app.organisation_id',${organisationId},true)`
      const invite = await tx.invitation.findFirst({where:{organisationId,tokenHash:digest(raw),acceptedAt:null,revokedAt:null,expiresAt:{gt:new Date()}},
        include:{employee:true}})
      if (!invite || invite.employee.status !== 'invited' || invite.employee.email !== invite.email) throw new BadRequestException()
      const org = await tx.organisation.findFirstOrThrow({where:{id:organisationId,status:'ACTIVE'}})
      if (!password) {
        const code=await tx.deviceRegistration.findFirst({where:{organisationId,employeeId:invite.employeeId,
          cancelledAt:null,consumedAt:null,expiresAt:{gt:new Date()}},select:{id:true}})
        return {email:invite.email,fullName:invite.employee.fullName,organisationName:org.name,role:invite.role,
          organisationId,attendanceSecurity:org.attendanceSecurity,attendanceSetupPending:!!code}
      }
      await tx.$queryRaw`SELECT id FROM employees WHERE id=${invite.employeeId}::uuid FOR UPDATE`
      const claimed = await tx.invitation.updateMany({where:{id:invite.id,acceptedAt:null,revokedAt:null,expiresAt:{gt:new Date()}},data:{acceptedAt:new Date()}})
      if (!claimed.count) throw new ConflictException()
      let user = await tx.user.findUnique({where:{email:invite.email}})
      if (user) {
        if (user.status!=='ACTIVE' || !await argon.verify(user.passwordHash,password)) throw new BadRequestException()
      } else {
        // Owner-shared links cannot establish ownership of a global email identity.
        if (nonce.startsWith('S')) throw new BadRequestException()
        user = await tx.user.create({data:{email:invite.email,fullName:invite.employee.fullName,passwordHash:await hashPassword(password),status:'ACTIVE',emailVerifiedAt:new Date()}})
      }
      const existing = await tx.membership.findUnique({where:{organisationId_userId:{organisationId,userId:user.id}}})
      if (existing && (existing.status!=='ACTIVE' || existing.role!=='OWNER')) throw new ConflictException()
      const member = existing ?? await tx.membership.create({data:{organisationId,userId:user.id,role:invite.role.toUpperCase()}})
      const linked = await tx.employee.updateMany({where:{id:invite.employeeId,organisationId,status:'invited',membershipId:null},data:{status:'active',membershipId:member.id}})
      if (!linked.count) throw new ConflictException()
      if (member.role==='SUPERVISOR') {
        const primary = await tx.employeeWorkplace.findFirst({where:{organisationId,employeeId:invite.employeeId,isPrimary:true,effectiveTo:null}})
        if (primary) await tx.supervisorWorkplace.create({data:{organisationId,membershipId:member.id,workplaceId:primary.workplaceId}})
      }
      await audit(tx,{organisationId,userId:user.id},'employee.activated',invite.employeeId)
      await tx.outboxEvent.create({data:{organisationId,kind:'employee.activated',resourceId:invite.id,recipientId:member.id}})
    })
  }
}
