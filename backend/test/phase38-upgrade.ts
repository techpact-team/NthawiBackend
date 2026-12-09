// Invoked by phase37-upgrade.sh after applying the v0.2.0 migrations.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { Attendance } from '../src/modules/attendance/attendance.service'
import { assertionOptions } from '../src/modules/attendance/personal-credentials'
import { Workplaces } from '../src/modules/workforce/workplaces.service'
import { assertion, registration } from './webauthn-fixture'

it('backfills v0.2.0 credentials and uses the existing approved key for a signed checkout',async()=>{
  const database=new URL(process.env.DATABASE_URL!).pathname.slice(1)
  if (!/^phase37_upgrade_\d+_\d+_test$/.test(database) || !process.env.UPGRADE_TEST_CONTAINER) throw Error('Disposable upgrade database required')
  const db=new Database(), tenants=new Tenants(db), attendance=new Attendance()
  const origin=process.env.APP_ORIGIN!,rpId=new URL(origin).hostname
  const {publicKey,authenticator}=registration('legacy',origin,rpId)
  try {
    const user=await db.user.create({data:{fullName:'Fixture',email:'upgrade@example.test',passwordHash:'unused',status:'ACTIVE'}})
    const session=await db.session.create({data:{userId:user.id,tokenHash:randomUUID(),expiresAt:new Date(Date.now()+3600_000)}})
    const org=await tenants.create(user.id,'v0.2.0')
    const run=<T>(work:(tx:Tx,c:Workspace)=>Promise<T>)=>tenants.run(user.id,org.id,work)
    const {employee,workplace,checkIn,receipt}=await run(async(tx,c)=>{
      const employee=await tx.employee.create({data:{organisationId:org.id,membershipId:c.membershipId,employeeCode:'1',
        fullName:user.fullName,email:user.email,position:'Staff',status:'active',employmentStartDate:new Date('2000-01-01')}})
      const workplace=await new Workplaces().save(tx,c,{name:'Depot',address:'Test',latitude:2,longitude:3,locationSource:'MANUAL_MAP'})
      const scope={organisationId:org.id,employeeId:employee.id,workplaceId:workplace.id}
      await tx.employeeWorkplace.create({data:{...scope,effectiveFrom:employee.employmentStartDate}})
      const shift=await tx.plannedShift.create({data:{...scope,workDate:new Date(),scheduledStartAt:new Date(Date.now()-60000),
        scheduledEndAt:new Date(Date.now()+3600_000),graceMinutes:0,plannedBreakMinutes:0,scheduleVersion:1,timezone:'UTC'}})
      await tx.organisation.update({where:{id:org.id},data:{attendanceSecurity:'optional'}})
      const checkIn={action:'CHECK_IN' as const,clientRequestId:randomUUID(),credential:{method:'QR' as const,token:workplace.credentials!.qrToken},
        location:{latitude:2,longitude:3,accuracyMetres:1,capturedAt:new Date().toISOString()}}
      const receipt=await attendance.submit(tx,c,checkIn,session.id)
      expect(receipt).toMatchObject({success:true})
      await tx.attendanceCorrection.create({data:{...scope,plannedShiftId:shift.id,requestedBy:user.id,priorVersion:1,
        type:'incorrect_time',reason:'Check start time',proposedCheckInAt:shift.scheduledStartAt}})
      // Insert using only pre-migration columns. Include a revoked predecessor.
      await tx.$executeRaw`INSERT INTO personal_credentials
        (organisation_id,employee_id,credential_id,public_key,counter,backup_eligible,backed_up,status)
        VALUES (${org.id}::uuid,${employee.id}::uuid,${authenticator.credentialId},${publicKey},42,false,false,'approved'),
               (${org.id}::uuid,${employee.id}::uuid,'retired',${publicKey},3,false,false,'revoked')`
      await tx.organisation.update({where:{id:org.id},data:{attendanceSecurity:'required_non_backup'}})
      return {employee,workplace,checkIn,receipt}
    })
    const snapshot=()=>run(async tx=>({
      organisation:await tx.organisation.findUniqueOrThrow({where:{id:org.id}}),employees:await tx.employee.findMany(),
      sessions:await tx.attendanceSession.findMany(),events:await tx.attendanceEvent.findMany(),
      attempts:await tx.attendanceAttempt.findMany(),corrections:await tx.attendanceCorrection.findMany(),
      keys:await tx.$queryRaw`SELECT to_jsonb(k)-'attendance_device_id' AS data FROM personal_credentials k ORDER BY id`,
    }))
    const before=await snapshot()
    const sql=readFileSync(resolve(__dirname,'../prisma/migrations/202612050001_attendance_device_reference/migration.sql'))
    const psql=['exec','-i',process.env.UPGRADE_TEST_CONTAINER,'psql','-Xq','-v','ON_ERROR_STOP=1','-U','nthawi_migrate','-d',database]
    execFileSync('docker',psql,{input:sql})
    expect(await snapshot()).toEqual(before)
    execFileSync('docker',[...psql,'-v',`org=${org.id}`],{input:`
      BEGIN;
      SELECT set_config('app.organisation_id', :'org', true);
      DO $$ BEGIN
        UPDATE personal_credentials SET attendance_device_id=DEFAULT;
        RAISE EXCEPTION 'Reference update was allowed';
      EXCEPTION WHEN check_violation THEN NULL; END $$;
      DO $$ BEGIN
        INSERT INTO personal_credentials(organisation_id,employee_id,credential_id,public_key,counter,backup_eligible,backed_up,attendance_device_id)
          SELECT organisation_id,employee_id,'duplicate-reference',public_key,0,false,false,attendance_device_id FROM personal_credentials LIMIT 1;
        RAISE EXCEPTION 'Duplicate reference was allowed';
      EXCEPTION WHEN unique_violation THEN NULL; END $$;
      ROLLBACK;`})
    await run(async(tx,c)=>{
      const keys=await tx.personalCredential.findMany()
      expect(keys).toHaveLength(2)
      expect(new Set(keys.map(k=>k.attendanceDeviceId)).size).toBe(2)
      for (const key of keys) expect(key.attendanceDeviceId).toMatch(/^NTW-[0-9A-F-]{36}$/)
      expect(await attendance.submit(tx,c,checkIn,session.id)).toEqual(receipt)
      const payload={action:'CHECK_OUT' as const,clientRequestId:randomUUID(),credential:{method:'PIN' as const,workplaceId:workplace.id,pin:workplace.credentials!.pin},
        location:{...checkIn.location,capturedAt:new Date().toISOString()}}
      const options=await assertionOptions(tx,c,employee.id,session.id,payload)
      if (options instanceof Error) throw options
      const proof=assertion(authenticator,options.challenge,origin,rpId,43)
      expect(await attendance.submit(tx,c,{...payload,assertion:proof},session.id)).toMatchObject({success:true})
    })
  } finally { await db.$disconnect() }
},60_000)
