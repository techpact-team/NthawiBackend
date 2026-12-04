import { environment } from '../src/config/environment'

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
