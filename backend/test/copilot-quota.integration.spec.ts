import { randomUUID } from 'node:crypto'
import { Database } from '../src/database/database.module'
import { digest } from '../src/common/secrets'
import { GroqProvider } from '../src/modules/copilot/groq.provider'

it('allows consecutive owner messages, accounts for actual tokens, and retains shared request limits',async()=>{
  const url=new URL(process.env.DATABASE_URL??'')
  if(!url.pathname.endsWith('_test')||!['localhost','127.0.0.1'].includes(url.hostname)) throw Error('Use an isolated local *_test database.')
  const db=new Database()
  const provider=new GroqProvider(db)
  const user=randomUUID()
  const key=(scope:string)=>digest('copilot-quota-v1:'+scope)
  const keys=['minute-requests','day-requests','minute-tokens','day-tokens','user-day:'+user].map(key)
  const clear=()=>db.rateLimitCounter.deleteMany({where:{key:{in:keys}}})
  const hits=async(scope:string)=>(await db.rateLimitCounter.findUniqueOrThrow({where:{key:key(scope)}})).hits
  try {
    await clear()
    const fetcher=jest.spyOn(globalThis,'fetch').mockImplementation(async()=>new Response(JSON.stringify({
      usage:{total_tokens:400},choices:[{message:{content:'Synthetic answer'}}]
    }),{status:200}))
    for(const message of ['Hi','What does Nthawi do?','How do schedules work?','How do I invite a worker?','Thank you','Can you explain attendance?','What is a workplace?','How do I set one up?']) {
      await expect(provider.respond(user,'OWNER',message,'Earlier short question')).resolves.toEqual({text:'Synthetic answer'})
    }
    expect(await hits('minute-requests')).toBe(8)
    expect(await hits('day-requests')).toBe(8)
    expect(await hits('minute-tokens')).toBe(3200)
    expect(await hits('day-tokens')).toBe(3200)
    expect(await hits('user-day:'+user)).toBe(8)
    await expect(provider.respond(user,'OWNER','Another question')).rejects.toMatchObject({status:429,code:'RATE_LIMITED'})
    expect(fetcher).toHaveBeenCalledTimes(8)
    expect(await hits('day-requests')).toBe(8)
    // A late receipt must not change the new counter window.
    await clear()
    const reserved=await provider.reserve(user,2000)
    const minute=reserved.find(r=>r.key===key('minute-tokens'))!
    await db.rateLimitCounter.update({where:{key:minute.key},data:{expiresAt:new Date(minute.expiresAt.getTime()+60_000),hits:777}})
    await provider.reconcile(reserved,300)
    expect(await hits('minute-tokens')).toBe(777)
    expect(await hits('day-tokens')).toBe(300)
  } finally {
    jest.restoreAllMocks()
    await clear()
    await db.$disconnect()
  }
},60000)
