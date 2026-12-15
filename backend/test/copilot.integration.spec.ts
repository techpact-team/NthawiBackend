import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { GroqProvider } from '../src/modules/copilot/groq.provider'

it('executes confirmed workspace and invitation actions once, isolates tenants and honors cancellation',async()=>{
  if (!new URL(process.env.DATABASE_URL??'').pathname.endsWith('_test')) throw Error('Use an isolated *_test database.')
  const envKeys=['AI_ENABLED','AI_PILOT_USER_IDS','GROQ_API_KEY'] as const
  const original=envKeys.map(key=>process.env[key])
  process.env.AI_ENABLED='false'
  const app=await createApp()
  try {
    await app.init()
    const db=app.get(Database), tenants=app.get(Tenants), api=request(app.getHttpServer())
    const password=randomUUID(),passwordHash=await hashPassword(password)
    const [owner,other]=await Promise.all(['Pilot owner','Other owner'].map(fullName=>db.user.create({data:{
      fullName,email:randomUUID()+'@copilot.test',passwordHash,status:'ACTIVE',emailVerifiedAt:new Date()
    }})))
    process.env.AI_ENABLED='true'
    process.env.AI_PILOT_USER_IDS=owner.id
    process.env.GROQ_API_KEY='test-only-no-network'
    const headers={Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1'}
    const login=async(email:string)=>{
      const result=await api.post('/api/v1/auth/login').set(headers).send({email,password}).expect(200)
      return {...headers,Cookie:result.headers['set-cookie'][0].split(';')[0]}
    }
    const authenticated=await login(owner.email),foreign=await login(other.email)
    await api.get('/api/v1/copilot/status').set(authenticated).expect(200,{enabled:true})
    await api.get('/api/v1/copilot/status').set(foreign).expect(200,{enabled:false})
    await api.post('/api/v1/copilot/message').set(foreign).send({message:'Hello'}).expect(403)
    process.env.AI_PILOT_USER_IDS='*'
    await api.get('/api/v1/copilot/status').expect(401)
    await api.get('/api/v1/copilot/status').set(authenticated).expect(200,{enabled:true})
    await api.get('/api/v1/copilot/status').set(foreign).expect(200,{enabled:true})
    const provider=jest.spyOn(app.get(GroqProvider),'respond')
    const email=randomUUID()+'@copilot.test'
    provider.mockResolvedValue({text:'',call:{name:'create_workspace',args:{name:'Copilot integration workspace',employees:[{fullName:'Synthetic worker',email,position:'Tester'}]}}})
    await api.get('/api/v1/copilot/status').set(authenticated).expect(200,{enabled:true})
    const proposal=(await api.post('/api/v1/copilot/message').set(authenticated).send({message:'Prepare synthetic workspace'}).expect(200)).body
    expect(proposal.preview.join(' ')).toContain(email)
    expect(await tenants.list(owner.id)).toHaveLength(0)
    const confirmation={confirmationToken:proposal.confirmationToken}
    await api.post('/api/v1/copilot/confirm').set(foreign).send(confirmation).expect(403)
    const created=(await api.post('/api/v1/copilot/confirm').set(authenticated).send(confirmation).expect(200)).body
    expect(created.workspaceSlug).toBeTruthy()
    const [membership]=await tenants.list(owner.id)
    expect(membership.organisationSlug).toBe(created.workspaceSlug)
    const employees=await tenants.run(owner.id,membership.organisationId,tx=>tx.employee.findMany({where:{email}}))
    expect(employees).toHaveLength(1)
    const invitations=await tenants.run(owner.id,membership.organisationId,tx=>tx.invitation.findMany({where:{employeeId:employees[0].id}}))
    expect(invitations).toHaveLength(1)
    await api.post('/api/v1/copilot/confirm').set(authenticated).send(confirmation).expect(409)
    expect(await tenants.list(owner.id)).toHaveLength(1)
    await api.post('/api/v1/copilot/message').set(foreign).send({message:'List employees',organisation:membership.organisationId}).expect(403)
    expect(provider).toHaveBeenCalledTimes(1)
    const cancelled=(await api.post('/api/v1/copilot/message').set(authenticated).send({message:'Prepare another workspace'}).expect(200)).body
    await api.post('/api/v1/copilot/cancel').set(authenticated).send({confirmationToken:cancelled.confirmationToken}).expect(200)
    await api.post('/api/v1/copilot/confirm').set(authenticated).send({confirmationToken:cancelled.confirmationToken}).expect(409)
    expect(await tenants.list(owner.id)).toHaveLength(1)
    process.env.AI_ENABLED='false'
    await api.get('/api/v1/copilot/status').set(authenticated).expect(200,{enabled:false})
    await api.post('/api/v1/copilot/message').set(authenticated).send({message:'Hello'}).expect(503)
  } finally {
    jest.restoreAllMocks()
    for(const [i,key] of envKeys.entries()) {if(original[i]===undefined) delete process.env[key];else process.env[key]=original[i]}
    await app.close()
  }
},60000)
