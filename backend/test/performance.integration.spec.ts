import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { Invitations } from '../src/modules/workforce/invitations.service'
import { Employees } from '../src/modules/workforce/employees.service'
import { Workplaces } from '../src/modules/workforce/workplaces.service'
import { Schedules } from '../src/modules/schedules/schedules.module'
import { localDate } from '../src/modules/workforce/workforcescope'
import { hashPassword } from '../src/modules/auth/auth.service'

const samples = 8

async function measure(name: string, action: () => Promise<{status: number; body?: unknown}>) {
  const ms: number[] = []
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    const response = await action()
    if (response.status !== 200) throw new Error(`${name} returned HTTP ${response.status}: ${JSON.stringify(response.body)}`)
    ms.push(performance.now() - start)
  }
  ms.sort((a,b) => a-b)
  const percentile = (p: number) => Math.round(ms[Math.ceil(ms.length*p)-1] * 100) / 100
  process.stdout.write(`PERF_RESULT ${JSON.stringify({name,samples,p50Ms:percentile(.5),p95Ms:percentile(.95)})}\n`)
}

it('records reproducible local latency samples for auth, context, dashboard and reports', async () => {
  if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database.')
  const app = await createApp()
  try {
    await app.init()
    const db = app.get(Database)
    const tenants = app.get(Tenants)
    const password = randomUUID()
    const passwordHash = await hashPassword(password)
    const owner = await db.user.create({data:{email:`${randomUUID()}@perf.test`,fullName:'Performance Owner',passwordHash,status:'ACTIVE',emailVerifiedAt:new Date()}})
    const worker = await db.user.create({data:{email:`${randomUUID()}@perf.test`,fullName:'Performance Worker',passwordHash,status:'ACTIVE',emailVerifiedAt:new Date()}})
    const org = await tenants.create(owner.id,'Performance Fixture')
    const run = <T>(work:(tx:Tx,c:Workspace)=>Promise<T>) => tenants.run(owner.id,org.id,work)
    const workplace = await run((tx,c)=>app.get(Workplaces).save(tx,c,{name:'Perf site',address:'Test',latitude:-13.95,longitude:33.78,locationSource:'MANUAL_MAP'}))
    const schedule = await run((tx,c)=>app.get(Schedules).save(tx,c,{name:'Perf roster',days:[0,1,2,3,4,5,6],startTime:'08:00',endTime:'17:00',graceMinutes:10,breakMinutes:30}))
    const employee = await run((tx,c)=>app.get(Employees).save(tx,c,{email:worker.email,fullName:worker.fullName,employeeCode:randomUUID(),position:'Test',role:'employee',workplaceId:workplace.id,scheduleId:schedule.id}))
    const invitation = await run((tx,c)=>app.get(Employees).invite(tx,c,employee.id,true))
    const token = new URL(invitation!.activationLink).searchParams.get('token')!
    await app.get(Invitations).redeem(token,password)

    const headers = {Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1'}
    const login = (email:string) => request(app.getHttpServer()).post('/api/v1/auth/login').set(headers).send({email,password}).expect(200)
    const ownerLogin = await login(owner.email)
    const workerLogin = await login(worker.email)
    const ownerCookie = ownerLogin.headers['set-cookie'][0].split(';')[0]
    const workerCookie = workerLogin.headers['set-cookie'][0].split(';')[0]
    const scoped = await tenants.run(owner.id,org.id,(tx,c)=>localDate(tx,c))
    const day = scoped.toISOString().slice(0,10)
    const root = `/api/v1/organisations/${org.id}`
    const asOwner = {Cookie:ownerCookie}
    const asWorker = {Cookie:workerCookie}

    await measure('login',()=>login(owner.email))
    await measure('auth_me',()=>request(app.getHttpServer()).get('/api/v1/auth/me').set(asOwner))
    await measure('attendance_context',()=>request(app.getHttpServer()).get(`${root}/attendance/me/today`).set(asWorker))
    await measure('dashboard_summary',()=>request(app.getHttpServer()).get(`${root}/dashboard/summary`).query({from:day,to:day}).set(asOwner))
    await measure('attendance_report',()=>request(app.getHttpServer()).get(`${root}/reports/attendance`).query({from:day,to:day}).set(asOwner))
    await measure('csv_report',()=>request(app.getHttpServer()).get(`${root}/reports/export`).query({from:day,to:day}).set(asOwner))
  } finally { await app.close() }
}, 120_000)
