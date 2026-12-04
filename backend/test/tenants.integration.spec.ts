import { randomUUID } from 'node:crypto'
import { ForbiddenException } from '@nestjs/common'
import { Database } from '../src/database/database.module'
import { Tenants } from '../src/database/tenant'

it('isolates two workspaces on one reused connection, including rollback and unscoped reads', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '')
  if (!url.pathname.endsWith('_test')) throw Error('Use a test database')
  url.searchParams.set('connection_limit','1')
  const db = new Database({ datasourceUrl: url.href })
  const tenants = new Tenants(db)
  try {
    const fixtures = await Promise.all(['A','B'].map(fullName => db.user.create({ data: {
      fullName, email:`${randomUUID()}@test.invalid`, passwordHash:'disabled-test-login', status:'ACTIVE',
    } })))
    const [a,b] = await Promise.all(fixtures.map(user => tenants.create(user.id, user.fullName)))
    expect(await tenants.list(fixtures[0].id)).toMatchObject([{ organisationId:a.id }])
    await expect(tenants.run(fixtures[0].id, b.slug, tx => tx.auditLog.findMany())).rejects.toBeInstanceOf(ForbiddenException)
    const read = (user: string, id: string) => tenants.run(user,id,tx => tx.auditLog.findMany())
    for (const [actor,org] of [[fixtures[0],a],[fixtures[1],b]] as const) {
      const rows=await read(actor.id,org.id)
      expect(rows.map(r=>r.organisationId)).toEqual([org.id,org.id])
      expect(rows.map(r=>r.action).sort()).toEqual(['attendance.security.required','organisation.created'])
    }
    const rollback = tenants.run(fixtures[0].id, a.id, async tx => {
      await tx.auditLog.create({ data: { organisationId:a.id, action:'rolled-back', resourceId:a.id } })
      await tx.auditLog.create({ data: { organisationId:b.id, action:'denied', resourceId:b.id } })
    })
    await expect(rollback).rejects.toThrow()
    expect(await read(fixtures[0].id,a.id)).toHaveLength(2)
    expect(await db.auditLog.count()).toBe(0)
    expect(await db.membership.count()).toBe(0)
    expect(await db.organisation.count()).toBe(0)
  } finally { await db.$disconnect() }
})
