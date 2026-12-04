import { HttpException } from '@nestjs/common'
import { Prisma as ClientPrisma } from '@prisma/client'
import { safeHttpStatus } from '../src/http'

it.each([400,401,403,429])('preserves application HTTP status %i', status => {
  expect(safeHttpStatus(new HttpException('private text',status))).toBe(status)
})

it.each(['P1000','P1001','P1002','P1003','P1008','P1017','P2024'])('maps database availability error %s to 503', code => {
  expect(safeHttpStatus(new ClientPrisma.PrismaClientKnownRequestError('private database detail',{
    code,clientVersion:'6.19.3',meta:{database_error:'private detail'},
  }))).toBe(503)
})

it('maps initialization and engine failures to 503 without exposing their messages', () => {
  expect(safeHttpStatus(new ClientPrisma.PrismaClientInitializationError('private connection string','6.19.3'))).toBe(503)
  expect(safeHttpStatus(new ClientPrisma.PrismaClientRustPanicError('private engine detail','6.19.3'))).toBe(503)
})
