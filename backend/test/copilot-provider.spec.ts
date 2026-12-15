import { estimatePilotTokens, GroqProvider } from '../src/modules/copilot/groq.provider'
import type { Database } from '../src/database/database.module'

describe('Groq GPT-OSS pilot transport',()=>{
  afterEach(()=>jest.restoreAllMocks())
  it('uses full variable UTF-8 bytes and reserves completion tokens',()=>{
    expect(estimatePilotTokens('a'.repeat(300),'hello',1000)).toBe(1361)
    expect(estimatePilotTokens('a'.repeat(300),'é',1000)).toBe(1358)
  })
  it('reconciles successful provider usage without resending',async()=>{
    const provider=new GroqProvider({} as Database)
    const reservations=[{key:'test',expiresAt:new Date(),estimated:2400}]
    jest.spyOn(provider,'reserve').mockResolvedValue(reservations)
    const reconcile=jest.spyOn(provider,'reconcile').mockResolvedValue(undefined)
    jest.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({
      usage:{total_tokens:700},choices:[{message:{content:'Hello'}}]
    }),{status:200}))
    await expect(provider.respond('pilot-user','OWNER','Hi')).resolves.toEqual({text:'Hello'})
    expect(reconcile).toHaveBeenCalledWith(reservations,700)
  })
  it('uses the documented GPT-OSS reasoning option and returns only an allowed tool proposal',async()=>{
    const provider=new GroqProvider({} as Database)
    const reserve=jest.spyOn(provider,'reserve').mockResolvedValue([])
    const fetcher=jest.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices:[{message:{tool_calls:[{type:'function',function:{name:'create_workspace',arguments:JSON.stringify({name:'Pilot Workspace'})}}]}}]
    }),{status:200}))
    const result=await provider.respond('pilot-user','OWNER','Create Pilot Workspace')
    expect(result).toEqual({text:'',call:{name:'create_workspace',args:{name:'Pilot Workspace'}}})
    const body=JSON.parse(String(fetcher.mock.calls[0][1]?.body))
    expect(body).toMatchObject({model:'openai/gpt-oss-20b',reasoning_effort:'low',include_reasoning:false})
    expect(body).not.toHaveProperty('reasoning_format')
    expect(reserve).toHaveBeenCalledTimes(1)
    expect(reserve.mock.calls[0][1]).toBeLessThan(Buffer.byteLength(JSON.stringify(body),'utf8')+1256)
    expect(reserve.mock.calls[0][1]).toBeLessThan(3000)
  })
  it('rejects a tool that is not available to the caller and does not retry',async()=>{
    const provider=new GroqProvider({} as Database)
    jest.spyOn(provider,'reserve').mockResolvedValue([])
    const fetcher=jest.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices:[{message:{tool_calls:[{type:'function',function:{name:'create_employees',arguments:'{}'}}]}}]
    }),{status:200}))
    await expect(provider.respond('pilot-user','EMPLOYEE','Add a staff member')).rejects.toMatchObject({status:503})
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('returns rate-limit errors without retrying or falling back to a paid model',async()=>{
    const provider=new GroqProvider({} as Database)
    jest.spyOn(provider,'reserve').mockResolvedValue([])
    const fetcher=jest.spyOn(globalThis,'fetch').mockResolvedValue(new Response('',{status:429,headers:{'Retry-After':'7'}}))
    await expect(provider.respond('pilot-user',null,'Hello')).rejects.toMatchObject({status:429,code:'RATE_LIMITED',message:'Groq is temporarily limiting Copilot requests. Try again in about 7 seconds.'})
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
