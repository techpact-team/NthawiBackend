import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { PrismaClient } from '@prisma/client'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { Invitations } from '../src/modules/workforce/invitations.service'
import { Employees } from '../src/modules/workforce/employees.service'
import { Workplaces } from '../src/modules/workforce/workplaces.service'
import { Register } from '../src/modules/attendance/attendance.module'
import { Schedules } from '../src/modules/schedules/schedules.module'

it('scrubs old location data for suspended organisations through the scoped retention directory', async () => {
  const runtimeUrl=new URL(process.env.DATABASE_URL ?? '')
  if (!runtimeUrl.pathname.endsWith('_test') || !['localhost','127.0.0.1'].includes(runtimeUrl.hostname) || !process.env.POSTGRES_PASSWORD) {
    throw Error('Use an isolated local *_test database with fixture administrator credentials.')
  }
  const app=await createApp()
  let fixtureAdmin:PrismaClient|undefined
  try {
    await app.init()
    const db=app.get(Database), tenants=app.get(Tenants)
    const password=randomUUID(), passwordHash=await hashPassword(password)
    const owner=await db.user.create({data:{email:`${randomUUID()}@retention.test`,fullName:'Retention Owner',passwordHash,status:'ACTIVE',emailVerifiedAt:new Date()}})
    const person=await db.user.create({data:{email:`${randomUUID()}@retention.test`,fullName:'Retention Employee',passwordHash,status:'ACTIVE',emailVerifiedAt:new Date()}})
    const org=await tenants.create(owner.id,'Retention Fixture')
    const run=<T>(work:(tx:Tx,c:Workspace)=>Promise<T>)=>tenants.run(owner.id,org.id,work)
    const workplace=await run((tx,c)=>app.get(Workplaces).save(tx,c,{name:'Retention site',address:'Test',latitude:-13.95,longitude:33.78,locationSource:'MANUAL_MAP'}))
    const schedule=await run((tx,c)=>app.get(Schedules).save(tx,c,{name:'Retention roster',days:[0,1,2,3,4,5,6],startTime:'08:00',endTime:'17:00',graceMinutes:10,breakMinutes:30}))
    const employee=await run((tx,c)=>app.get(Employees).save(tx,c,{email:person.email,fullName:person.fullName,employeeCode:randomUUID(),position:'Test',role:'employee',workplaceId:workplace.id,scheduleId:schedule.id}))
    const invitation=await run((tx,c)=>app.get(Employees).invite(tx,c,employee.id,true))
    const token=new URL(invitation!.activationLink).searchParams.get('token')!
    await app.get(Invitations).redeem(token,password)
    const login=await request(app.getHttpServer()).post('/api/v1/auth/login').set({Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1'})
      .send({email:person.email,password}).expect(200)
    const cookie=login.headers['set-cookie'][0].split(';')[0]
    const rejected=await request(app.getHttpServer()).post(`/api/v1/organisations/${org.id}/attendance/attempts`)
      .set({Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1',Cookie:cookie})
      .send({clientRequestId:randomUUID(),action:'CHECK_IN',credential:{method:'QR',token:'A'.repeat(43)},
        location:{latitude:-13.95,longitude:33.78,accuracyMetres:5,capturedAt:new Date().toISOString()}}).expect(201)
    const attemptId=rejected.body.attemptId as string
    const adminUrl=new URL(process.env.DATABASE_URL!)
    adminUrl.username='postgres'
    adminUrl.password=process.env.POSTGRES_PASSWORD!
    fixtureAdmin=new PrismaClient({datasourceUrl:adminUrl.href})
    await run(async(tx,c)=>{
      await tx.organisation.update({where:{id:c.organisationId},data:{status:'SUSPENDED'}})
    })
    // Test fixture aging uses the isolated database administrator because the
    // production runtime role intentionally cannot modify immutable attempts.
    await fixtureAdmin.attendanceAttempt.update({where:{id:attemptId},data:{serverReceivedAt:new Date(Date.now()-30*86400_000)}})
    expect(await db.$queryRaw<{id:string}[]>`SELECT ws_retention_directory() AS id`).toContainEqual({id:org.id})
    const old=process.env.LOCATION_RETENTION_DAYS
    process.env.LOCATION_RETENTION_DAYS='14'
    try { await app.get(Register).reconcile() }
    finally { if(old===undefined) delete process.env.LOCATION_RETENTION_DAYS; else process.env.LOCATION_RETENTION_DAYS=old }
    const attempt=await db.$transaction(async tx=>{
      await tx.$queryRaw`SELECT set_config('app.organisation_id',${org.id},true)`
      return tx.attendanceAttempt.findUniqueOrThrow({where:{id:attemptId},select:{latitude:true,longitude:true,verificationResult:true}})
    })
    expect(attempt).toEqual({latitude:null,longitude:null,verificationResult:'REJECTED'})

    const [privileges]=await db.$queryRaw<{safe:boolean;updateAttempt:boolean;updateCoordinate:boolean;deleteAudit:boolean;publicDirectory:boolean;
      forcedWorkplaces:boolean;forcedAttempts:boolean;forcedCredentials:boolean;forcedChallenges:boolean;selectCredentials:boolean;selectChallenges:boolean}[]>`
      SELECT NOT has_schema_privilege(current_user,'public','CREATE') AS safe,
        has_table_privilege(current_user,'attendance_attempts','UPDATE') AS "updateAttempt",
        has_column_privilege(current_user,'attendance_attempts','latitude','UPDATE') AS "updateCoordinate",
        has_table_privilege(current_user,'audit_logs','DELETE') AS "deleteAudit",
        has_function_privilege('public','public.ws_retention_directory()'::regprocedure,'EXECUTE') AS "publicDirectory",
        (SELECT relforcerowsecurity FROM pg_class WHERE oid='workplaces'::regclass) AS "forcedWorkplaces",
        (SELECT relforcerowsecurity FROM pg_class WHERE oid='attendance_attempts'::regclass) AS "forcedAttempts",
        (SELECT relforcerowsecurity FROM pg_class WHERE oid='personal_credentials'::regclass) AS "forcedCredentials",
        (SELECT relforcerowsecurity FROM pg_class WHERE oid='attendance_challenges'::regclass) AS "forcedChallenges",
        has_table_privilege(current_user,'personal_credentials','SELECT') AS "selectCredentials",
        has_table_privilege(current_user,'attendance_challenges','SELECT') AS "selectChallenges"`
    expect(privileges).toEqual({safe:true,updateAttempt:false,updateCoordinate:true,deleteAudit:false,
      publicDirectory:false,forcedWorkplaces:true,forcedAttempts:true,forcedCredentials:true,forcedChallenges:true,
      selectCredentials:true,selectChallenges:true})
    expect(await db.personalCredential.count()).toBe(0)
    expect(await db.attendanceChallenge.count()).toBe(0)
    const other=await tenants.create(owner.id,'Retention Other')
    expect(await db.$transaction(async tx=>{
      await tx.$queryRaw`SELECT set_config('app.organisation_id',${other.id},true)`
      return tx.attendanceAttempt.count()
    })).toBe(0)
  } finally { await fixtureAdmin?.$disconnect(); await app.close() }
}, 60_000)
