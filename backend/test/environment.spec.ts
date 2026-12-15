import { employeeLimitEnforced, environment } from '../src/config/environment'

const valid = { APP_ORIGIN: 'http://localhost:3000', DATABASE_URL: 'postgres://nthawi_app@localhost/test' }
it('accepts a development same-origin configuration', () => {
  expect(environment(valid).port).toBe(3001)
})
it('accepts a distinct administrator origin while leaving it optional for a disabled portal', () => {
  expect(environment({...valid,ADMIN_ORIGIN:'https://admin.example.test'}).adminOrigin).toBe('https://admin.example.test')
  expect(environment(valid).adminOrigin).toBeUndefined()
})
it.each([{ DATABASE_URL: 'postgres://postgres@db/test' }, { APP_ORIGIN: '*' }, { NODE_ENV: 'production' }, { PORT: '0' }])(
  'rejects unsafe configuration', (overrides) => expect(() => environment({ ...valid, ...overrides })).toThrow(),
)
it.each([
  {ADMIN_ORIGIN:'http://localhost:3000'},
  {ADMIN_ORIGIN:'https://admin.example.test/path'},
  {APP_ORIGIN:'https://app.example.test',ADMIN_ORIGIN:'http://admin.example.test',NODE_ENV:'production'},
])('rejects an administrator origin that is not a distinct trusted origin',overrides=>
  expect(()=>environment({...valid,...overrides})).toThrow())
it('suspends the plan employee limit for the free pilot unless enforcement is explicitly enabled', () => {
  expect(environment(valid).employeeLimitEnforced).toBe(false)
  expect(environment({ ...valid, EMPLOYEE_LIMIT_ENFORCED: '' }).employeeLimitEnforced).toBe(false)
  expect(environment({ ...valid, EMPLOYEE_LIMIT_ENFORCED: 'false' }).employeeLimitEnforced).toBe(false)
  expect(environment({ ...valid, EMPLOYEE_LIMIT_ENFORCED: 'true' }).employeeLimitEnforced).toBe(true)
  expect(employeeLimitEnforced({ EMPLOYEE_LIMIT_ENFORCED: ' true ' })).toBe(true)
})
it.each(['TRUE', 'yes', '1', 'off'])('rejects the ambiguous employee limit setting %p at startup', value =>
  expect(() => environment({ ...valid, EMPLOYEE_LIMIT_ENFORCED: value })).toThrow('EMPLOYEE_LIMIT_ENFORCED must be true or false.'))

it('accepts explicit all-user Copilot pilot while requiring a provider key and rejecting mixed wildcards',()=>{
  expect(()=>environment({...valid,AI_ENABLED:'true',AI_PILOT_USER_IDS:'*',GROQ_API_KEY:'test-only'})).not.toThrow()
  expect(()=>environment({...valid,AI_ENABLED:'true',AI_PILOT_USER_IDS:'*'})).toThrow()
  expect(()=>environment({...valid,AI_ENABLED:'true',AI_PILOT_USER_IDS:'*,00000000-0000-4000-8000-000000000001',GROQ_API_KEY:'test-only'})).toThrow()
  expect(()=>environment({...valid,AI_ENABLED:'true',AI_PILOT_USER_IDS:'',GROQ_API_KEY:'test-only'})).toThrow()
})
