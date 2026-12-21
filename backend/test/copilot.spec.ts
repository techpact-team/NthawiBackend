import { BadRequestException, ForbiddenException } from '@nestjs/common'
import { productAnswer, allowed, describe as actionDescription, makePlan, parseAction, pilotConfig, readPlan } from '../src/modules/copilot/copilot-policy'
const actor={userId:'00000000-0000-4000-8000-000000000001',sessionId:'session-a',platformAdmin:false}
describe('Copilot pilot policy',()=>{
  const oldKey=process.env.CREDENTIAL_KEY
  beforeAll(()=>{process.env.CREDENTIAL_KEY=Buffer.alloc(32,7).toString('base64')})
  afterAll(()=>{if(oldKey===undefined)delete process.env.CREDENTIAL_KEY;else process.env.CREDENTIAL_KEY=oldKey})
  it('is disabled by default and requires an explicit key and allowlist',()=>{
    expect(pilotConfig({}).enabled).toBe(false)
    expect(()=>pilotConfig({AI_ENABLED:'true'})).toThrow()
    expect(pilotConfig({AI_ENABLED:'true',GROQ_API_KEY:'test-only',AI_PILOT_USER_IDS:actor.userId}).users).toEqual([actor.userId])
  })
  it('opens access only for an explicit standalone wildcard, never by default',()=>{
    expect(pilotConfig({AI_ENABLED:'true',GROQ_API_KEY:'test-only',AI_PILOT_USER_IDS:'*'})).toMatchObject({enabled:true,allUsers:true,users:[]})
    expect(()=>pilotConfig({AI_ENABLED:'true',AI_PILOT_USER_IDS:'*'})).toThrow()
    expect(()=>pilotConfig({AI_ENABLED:'true',GROQ_API_KEY:'test-only',AI_PILOT_USER_IDS:'*,'+actor.userId})).toThrow()
    expect(pilotConfig({AI_ENABLED:'false',AI_PILOT_USER_IDS:'*'}).enabled).toBe(false)
    const keys=['AI_ENABLED','AI_PILOT_USER_IDS','GROQ_API_KEY'] as const
    const previous=keys.map(k=>process.env[k])
    try {
      process.env.AI_ENABLED='true'
      process.env.GROQ_API_KEY='test-only'
      process.env.AI_PILOT_USER_IDS='*'
      expect(allowed(actor)).toBe(true)
      expect(allowed({...actor,userId:'00000000-0000-4000-8000-000000000002'})).toBe(true)
      expect(allowed({...actor,platformAdmin:true})).toBe(false)
      process.env.AI_PILOT_USER_IDS=actor.userId
      expect(allowed(actor)).toBe(true)
      expect(allowed({...actor,userId:'00000000-0000-4000-8000-000000000002'})).toBe(false)
      process.env.AI_ENABLED='false'
      expect(allowed(actor)).toBe(false)
    } finally {
      keys.forEach((k,i)=>{ if(previous[i]===undefined)delete process.env[k];else process.env[k]=previous[i] })
    }
  })
  it('validates employee registration, normalises email, allocates a request id and previews invitations',()=>{
    const action=parseAction('create_employees',{employees:[{fullName:'Pilot Employee',email:'TEST@example.com',position:'Tester'}]})
    expect(action.kind).toBe('employees')
    if(action.kind!=='employees')throw Error()
    expect(action.employees[0]).toMatchObject({email:'test@example.com',role:'employee'})
    expect(action.employees[0].clientRequestId).toBeTruthy()
    expect(actionDescription(action)[0]).toContain('queue invitation email')
  })
  it('rejects duplicate emails, injected roles, unknown tools and invalid inputs',()=>{
    const e={fullName:'Pilot Employee',email:'test@example.com',position:'Tester'}
    expect(()=>parseAction('create_employees',{employees:[e,e]})).toThrow(BadRequestException)
    expect(()=>parseAction('create_employees',{employees:[{...e,role:'supervisor'}]})).toThrow(BadRequestException)
    expect(()=>parseAction('delete_employee',{})).toThrow(BadRequestException)
    expect(()=>parseAction('create_workspace',{name:' '})).toThrow(BadRequestException)
  })
  it('binds encrypted confirmation to user and session, rejecting tampering and expiry',()=>{
    const {plan,token}=makePlan(actor,null,parseAction('create_workspace',{name:'Pilot Company'}),1000)
    expect(readPlan(actor,token,1001)).toEqual(plan)
    expect(()=>readPlan({...actor,sessionId:'session-b'},token,1001)).toThrow(ForbiddenException)
    expect(()=>readPlan(actor,'invalid',1001)).toThrow(BadRequestException)
    expect(()=>readPlan(actor,token,plan.expires)).toThrow(BadRequestException)
  })
})

it('answers product questions from maintained Nthawi facts without intercepting actions', () => {
  expect(productAnswer('What is Nthawi?')).toContain('attendance app')
  expect(productAnswer('Tell me about the Nthawi project.')).toContain('Malawian workplaces')
  expect(productAnswer('Does my workplace PIN expire?')).toContain('no automatic expiry')
  expect(productAnswer('Create a workplace in Nthawi')).toBeUndefined()
})
