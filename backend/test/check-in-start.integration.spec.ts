import { randomUUID } from 'node:crypto'
import { Database } from '../src/database/database.module'
import { Tenants } from '../src/database/tenant'
import { consumeStart, startCheckIn } from '../src/modules/attendance/check-in-start'

describe('check-in time protection',()=>{
  it('binds the first server instant to a session, request and exact PIN and expires after 45s',async()=>{
    if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use test database')
    const db=new Database()
    try {
      const user=await db.user.create({data:{email:randomUUID()+'@example.test',fullName:'Time test',passwordHash:'unused',status:'ACTIVE'}})
      const session=await db.session.create({data:{userId:user.id,tokenHash:randomUUID(),expiresAt:new Date(Date.now()+3600000)}})
      const tenants=new Tenants(db)
      const org=await tenants.create(user.id,'Time protection')
      await tenants.run(user.id,org.id,async(tx,c)=>{
        const employee=await tx.employee.create({data:{organisationId:org.id,membershipId:c.membershipId,
          employeeCode:randomUUID(),email:user.email,fullName:'Time test',position:'Staff',status:'active'}})
        const payload={action:'CHECK_IN' as const,clientRequestId:randomUUID(),credential:{method:'PIN' as const,pin:'12345',workplaceId:randomUUID()}}
        const start=()=>startCheckIn(tx,c,employee.id,session.id,payload)
        const first=await start()
        expect(await start()).toEqual(first)
        const now=new Date(first.startedAt.getTime()+18000)
        expect(await consumeStart(tx,c,employee.id,randomUUID(),payload,now)).toBeNull()
        expect(await consumeStart(tx,c,employee.id,session.id,{...payload,clientRequestId:randomUUID()},now)).toBeNull()
        expect(await consumeStart(tx,c,employee.id,session.id,{...payload,credential:{...payload.credential,pin:'99999'}},now)).toBeNull()
        expect(await consumeStart(tx,c,employee.id,session.id,payload,now)).toEqual(first.startedAt)
        expect(await consumeStart(tx,c,employee.id,session.id,payload,now)).toBeNull()
        const second=await start()
        expect(await consumeStart(tx,c,employee.id,session.id,payload,new Date(+second.startedAt+45001))).toBeNull()
        expect(await tx.attendanceAttempt.count({where:{organisationId:org.id}})).toBe(0)
      })
    } finally {await db.$disconnect()}
  },30000)
})
