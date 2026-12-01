import { ConflictException } from '@nestjs/common'
import { IsIn, IsString, Length } from 'class-validator'
import { audit, requireRole, Tx, Workspace } from '../../database/tenant'
import { ApiProperty } from '@nestjs/swagger'

export class PaymentInput {
  @ApiProperty({ minLength: 2, maxLength: 80 })
  @IsString() @Length(2,80) planId!:string
  @ApiProperty({ enum: ['bank_transfer','mobile_money_manual'] })
  @IsIn(['bank_transfer','mobile_money_manual']) method!:string
  @ApiProperty({ minLength: 3, maxLength: 120 })
  @IsString() @Length(3,120) reference!:string
}
export async function plan(tx:Tx,name:string) {
  return tx.subscriptionPlan.findFirstOrThrow({where:{name:{equals:name,mode:'insensitive'},status:'ACTIVE'},orderBy:{version:'desc'}})
}
export async function payments(tx:Tx,org:string) {
  return tx.$queryRaw`SELECT p.id,p.organisation_id AS "organisationId",o.name AS "organisationName",lower(s.name) AS "planId",
    p.amount_minor/100.0::float8 AS amount,p.method,p.reference,p.status,p.created_at AS "submittedAt",p.reviewed_at AS "reviewedAt"
    FROM payment_records p JOIN organisations o ON p.organisation_id=o.id JOIN subscription_plans s ON s.id=p.plan_id
    WHERE p.organisation_id=${org}::uuid ORDER BY p.created_at DESC` as Promise<{id:string}[]>
}
export async function requestPayment(tx:Tx,c:Workspace,input:PaymentInput) {
  requireRole(c,'OWNER')
  const target=await plan(tx,input.planId)
  if(target.priceMinor===null) throw new ConflictException()
  const sub=await tx.subscription.findUniqueOrThrow({where:{organisationId:c.organisationId}})
  const reference=input.reference.trim()
  const old=await tx.paymentRecord.findFirst({where:{organisationId:c.organisationId,method:input.method,reference}})
  if(old && old.planId!==target.id) throw new ConflictException()
  const p=old ?? await tx.paymentRecord.create({data:{organisationId:c.organisationId,subscriptionId:sub.id,planId:target.id,
    currency:target.currency,amountMinor:target.priceMinor,reference,method:input.method}})
  if(!old) await audit(tx,c,'payment.submitted',p.id)
  return (await payments(tx,c.organisationId)).find(r=>r.id===p.id)
}
