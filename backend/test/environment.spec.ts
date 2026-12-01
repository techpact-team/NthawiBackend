import { environment } from '../src/config/environment'

const valid = { APP_ORIGIN: 'http://localhost:3000', DATABASE_URL: 'postgres://nthawi_app@localhost/test' }
it('accepts a development same-origin configuration', () => {
  expect(environment(valid).port).toBe(3001)
})
it.each([{ DATABASE_URL: 'postgres://postgres@db/test' }, { APP_ORIGIN: '*' }, { NODE_ENV: 'production' }, { PORT: '0' }])(
  'rejects unsafe configuration', (overrides) => expect(() => environment({ ...valid, ...overrides })).toThrow(),
)
