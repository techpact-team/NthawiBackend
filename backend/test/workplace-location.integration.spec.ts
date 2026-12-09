import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { expectOpenApiResponse } from './openapi-response.helper'

it('confirms, scopes and audits workplace location changes atomically', async () => {
  if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database')
  const app = await createApp()
  try {
    await app.init()
    const server = app.getHttpServer(), db = app.get(Database), tenants = app.get(Tenants)
    const password = randomUUID(), passwordHash = await hashPassword(password)
    const headers = { Origin:process.env.APP_ORIGIN!, 'X-Nthawi-Request':'1' }
    async function actor() {
      const user = await db.user.create({data:{email:`${randomUUID()}@site.test`, fullName:'Site user', passwordHash, status:'ACTIVE'}})
      const login = await request(server).post('/api/v1/auth/login').set(headers).send({email:user.email,password}).expect(200)
      return { user, headers:{...headers,Cookie:login.headers['set-cookie'][0].split(';')[0]} }
    }
    const owner = await actor(), member = await actor()
    const org = await tenants.create(owner.user.id,'Confirmed workplaces')
    const foreign = await tenants.create(member.user.id,'Other tenant')
    const path = `/api/v1/organisations/${org.id}/workplaces`
    const fields = {name:'Depot',address:'Test',latitude:0,longitude:180}
    const manual = {...fields,locationSource:'MANUAL_MAP'}
    const create = (body:object) => request(server).post(path).set(owner.headers).send(body)
    const oldCreate = await create(fields).expect(400)
    expect(oldCreate.body).toMatchObject({success:false,error:{code:'INVALID_INPUT'}})
    for (const invalid of [{...manual,longitude:0}, {...manual,latitude:91}, {...manual,longitude:-181},
      {...manual,latitude:'0'}, {...manual,radiusMeters:null}, {...manual,radiusMeters:1001}, {...manual,maxAccuracyMetres:0},
      {...manual,locationAccuracyMetres:2}, {...manual,locationConfirmedBy:owner.user.id}]) {
      await create(invalid).expect(400)
    }
    const {body:site} = await create({...manual,locationAccuracyMetres:null}).expect(201)
    expectOpenApiResponse('WorkplaceController_create',201,site)
    expect(site).toMatchObject({...manual,locationAccuracyMetres:null,locationCapturedAt:null,
      locationConfirmedAt:expect.any(String),locationConfirmedBy:owner.user.id})
    const url = `${path}/${site.id}`
    const update = (body:object) => request(server).put(url).set(owner.headers).send(body)
    const device = {...fields,latitude:-90,longitude:0,locationSource:'DEVICE_GEOLOCATION',
      locationCapturedAt:new Date().toISOString(),locationAccuracyMetres:7}
    const oldCoordinateUpdate = await update({...fields,latitude:1}).expect(400)
    expect(oldCoordinateUpdate.body).toMatchObject({success:false,error:{code:'INVALID_INPUT'}})
    for (const invalid of [{...fields,radiusMeters:10}, {...fields,radiusMeters:60}, {...fields,maxAccuracyMetres:60},
      {...fields,latitude:1}, {...device,locationAccuracyMetres:51},
      {...device,maxAccuracyMetres:6}, {...device,locationAccuracyMetres:undefined}, {...device,locationCapturedAt:undefined},
      {...device,locationCapturedAt:'2026-02-31T12:00:00Z'}, {...device,locationCapturedAt:new Date(Date.now()-125000).toISOString()},
      {...device,locationCapturedAt:new Date(Date.now()+60000).toISOString()}]) {
      await update(invalid).expect(400)
    }
    await request(server).put(url).set(member.headers).send(manual).expect(403)
    const foreignUrl = `/api/v1/organisations/${foreign.id}/workplaces/${site.id}`
    await request(server).get(foreignUrl).set(member.headers).expect(404)
    await request(server).put(foreignUrl).set(member.headers).send(manual).expect(404)
    // Before joining this organisation, the user cannot be recorded as its confirmer.
    await expect(tenants.run(owner.user.id,org.id,tx=>tx.workplace.update({where:{id:site.id},
      data:{locationConfirmedBy:member.user.id}}))).rejects.toMatchObject({code:'P2003'})
    // The source-specific check protects writes below the HTTP layer.
    await expect(tenants.run(owner.user.id,org.id,tx=>tx.workplace.update({where:{id:site.id},
      data:{locationSource:'DEVICE_GEOLOCATION'}}))).rejects.toThrow()
    const membership = await tenants.run(owner.user.id,org.id,tx=>tx.membership.create({
      data:{organisationId:org.id,userId:member.user.id,role:'EMPLOYEE'},
    }))
    await expect(tenants.run(owner.user.id,org.id,tx=>tx.workplace.update({where:{id:site.id},
      data:{locationConfirmedBy:member.user.id}}))).resolves.toMatchObject({locationConfirmedBy:member.user.id})
    await tenants.run(owner.user.id,org.id,tx=>tx.workplace.update({where:{id:site.id},
      data:{locationConfirmedBy:owner.user.id}}))
    await request(server).put(url).set(member.headers).send(manual).expect(403)
    const unchanged = await request(server).get(url).set(owner.headers).expect(200)
    expect(unchanged.body).toMatchObject({...manual,locationConfirmedAt:site.locationConfirmedAt,policyVersion:site.policyVersion})

    const moved = await update(device).expect(200)
    expectOpenApiResponse('WorkplaceController_update',200,moved.body)
    expect(moved.body).toMatchObject({...device,locationConfirmedBy:owner.user.id})
    const renamed = await update({...fields,latitude:device.latitude,longitude:device.longitude,name:'Updated depot'}).expect(200)
    expect(renamed.body).toMatchObject({locationSource:device.locationSource,locationCapturedAt:device.locationCapturedAt,
      locationAccuracyMetres:7,locationConfirmedAt:moved.body.locationConfirmedAt})
    await request(server).put(url).set(member.headers).send(manual).expect(403)
    await tenants.run(owner.user.id,org.id,async tx=>{
      await tx.membership.update({where:{id:membership.id},data:{role:'SUPERVISOR'}})
      await tx.supervisorWorkplace.create({data:{organisationId:org.id,membershipId:membership.id,workplaceId:site.id}})
    })
    await request(server).put(url).set(member.headers).send(device).expect(403)
    const scoped = await request(server).get(url).set(member.headers).expect(200)
    expect(scoped.body.locationConfirmedBy).toBeNull()
    const boundary = await update({...manual,radiusMeters:20,latitude:device.latitude,longitude:device.longitude}).expect(200)
    expect(boundary.body).toMatchObject({radiusMeters:20,locationSource:'MANUAL_MAP',locationAccuracyMetres:null,locationCapturedAt:null})

    const auditUrl = `/api/v1/organisations/${org.id}/audit-logs`
    await request(server).get(auditUrl).set(member.headers).expect(403)
    const audit = await request(server).get(auditUrl).set(owner.headers).expect(200)
    const confirmations = audit.body.filter((row:{action:string})=>row.action==='workplace.location_confirmed')
    expect(confirmations).toHaveLength(3)
    for (const row of confirmations) {
      expect(row).toEqual({id:expect.any(String),organisationId:org.id,actorUserId:owner.user.id,
        resourceId:site.id,action:'workplace.location_confirmed',createdAt:expect.any(String)})
    }

    // A pre-confirmation row has no fabricated provenance. Reconfirmation is explicit.
    await tenants.run(owner.user.id,org.id,tx=>tx.workplace.update({where:{id:site.id},data:{
      locationSource:null,locationAccuracyMetres:null,locationCapturedAt:null,
      locationConfirmedAt:null,locationConfirmedBy:null,
    }}))
    const legacy = await request(server).get(url).set(owner.headers).expect(200)
    expect(legacy.body).toMatchObject({latitude:boundary.body.latitude,longitude:boundary.body.longitude,
      locationSource:null,locationAccuracyMetres:null,locationCapturedAt:null,
      locationConfirmedAt:null,locationConfirmedBy:null})
    await update({...manual,latitude:legacy.body.latitude,longitude:legacy.body.longitude,locationSource:'DEVICE_GEOLOCATION'}).expect(400)
    const stillLegacy = await request(server).get(url).set(owner.headers).expect(200)
    expect(stillLegacy.body).toEqual(legacy.body)
    const reconfirmed = await update({...manual,latitude:legacy.body.latitude,longitude:legacy.body.longitude}).expect(200)
    expect(reconfirmed.body).toMatchObject({locationSource:'MANUAL_MAP',locationConfirmedBy:owner.user.id,
      latitude:legacy.body.latitude,longitude:legacy.body.longitude})
    expect(reconfirmed.body.locationConfirmedAt).not.toBeNull()

    // A legacy location can also be reconfirmed from a fresh device reading.
    await tenants.run(owner.user.id,org.id,tx=>tx.workplace.update({where:{id:site.id},data:{
      locationSource:null,locationAccuracyMetres:null,locationCapturedAt:null,
      locationConfirmedAt:null,locationConfirmedBy:null,
    }}))
    const capturedAt = new Date().toISOString()
    const deviceReconfirmed = await update({...device,latitude:legacy.body.latitude,longitude:legacy.body.longitude,
      locationCapturedAt:capturedAt}).expect(200)
    expect(deviceReconfirmed.body).toMatchObject({locationSource:'DEVICE_GEOLOCATION',locationAccuracyMetres:7,
      locationCapturedAt:capturedAt,locationConfirmedBy:owner.user.id,
      latitude:legacy.body.latitude,longitude:legacy.body.longitude})
  } finally { await app.close() }
}, 30000)
