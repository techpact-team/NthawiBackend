import { ConflictException } from '@nestjs/common'
import { Tx, Workspace } from '../../database/tenant'

export async function workspaceDetail(tx:Tx,c:Workspace,complete=false) {
  const org=await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId}})
  const where={organisationId:org.id}
  const workplace=await tx.workplace.count({where:{...where,status:'active'}})
  const hours=await tx.workSchedule.count({where:{...where,status:'ACTIVE'}})
  const employees=await tx.employee.count({where:{...where,status:{notIn:['deactivated','removed']}}})
  const step=!workplace?'workplace':!hours?'hours':!employees?'employees':org.onboardingCompletedAt?'done':'qr'
  if(complete && !['qr','done'].includes(step)) throw new ConflictException()
  const saved=complete && !org.onboardingCompletedAt?await tx.organisation.update({where:{id:org.id},data:{onboardingCompletedAt:new Date()}}):org
  return {...saved,industry:org.businessType,country:null,onboardingStep:complete?'done':step,
    settings:{pinLength:5,allowPinEntry:true,minGpsAccuracyMeters:null,notifyLateArrivals:null,notifyMissedCheckouts:null,
      notifyCorrectionRequests:null,dailySummaryEmail:null}}
}
