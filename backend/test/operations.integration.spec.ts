import { randomUUID } from 'node:crypto'
import { Database } from '../src/database/database.module'
import { Tenants } from '../src/database/tenant'
import { Notifications } from '../src/modules/operations/notifications'
import { requestPayment } from '../src/modules/operations/billing'
import { PlatformService } from '../src/modules/operations/operations.module'

it('delivers committed outbox records once and gates platform metadata on a live MFA session',async()=>{
  if(!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use a test database')
  const db=new Database(),tenants=new Tenants(db),jobs=new Notifications(db),admin=new PlatformService(db)
  try {
    const user=await db.user.create({data:{email:`${randomUUID()}@test.invalid`,passwordHash:'disabled-test-login',fullName:'Owner',status:'ACTIVE'}})
    const org=await tenants.create(user.id,'Payments test')
    await tenants.run(user.id,org.id,tx=>
      tx.outboxEvent.create({data:{organisationId:org.id,kind:'subscription.expiring',resourceId:randomUUID()}}))
    await tenants.run(user.id,org.id,async(tx,c)=>{
      await jobs.process(tx,org.id)
      await jobs.process(tx,org.id)
      expect(await tx.notification.count({where:{membershipId:c.membershipId}})).toBe(1)
      const payment={planId:'starter',method:'bank_transfer',reference:randomUUID()}
      const first=await requestPayment(tx,c,payment),retry=await requestPayment(tx,c,payment)
      expect(first).toMatchObject({id:retry?.id,amount:12500,status:'awaiting_confirmation'})
    })
    const invalid={userId:user.id,sessionId:randomUUID(),platformAdmin:true}
    expect(await admin.directory(invalid)).toHaveLength(0)
    await expect(admin.change(invalid,org.id,{status:'cancelled'})).rejects.toThrow()
  } finally {await db.$disconnect()}
})
