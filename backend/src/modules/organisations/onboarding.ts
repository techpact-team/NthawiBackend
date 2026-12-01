import { ConflictException } from '@nestjs/common'
import { Tx, Workspace } from '../../database/tenant'

export async function workspaceDetail(tx:Tx,c:Workspace,complete=false) {
  const org=await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId}})
  const where={organisationId:org.id}
  const workplace=await tx.workplace.count({where:{...where,status:'active'}})
  const hours=await tx.workSchedule.count({where:{...where,status:'ACTIVE'}})
  const employees=await tx.employee.count({where:{...where,status:{not:'deactivated'}}})
  const step=!workplace?'workplace':!hours?'hours':!employees?'employees':org.onboardingCompletedAt?'done':'qr'
  if(complete && !['qr','done'].includes(step)) throw new ConflictException()
  if(complete && !org.onboardingCompletedAt) await tx.organisation.update({where:{id:org.id},data:{onboardingCompletedAt:new Date()}})
  return {...org,industry:org.businessType,country:'Malawi',onboardingStep:complete?'done':step,
    settings:{pinLength:5,allowPinEntry:true,minGpsAccuracyMeters:50,notifyLateArrivals:true,notifyMissedCheckouts:true,
      notifyCorrectionRequests:true,dailySummaryEmail:false}}
}
