
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants } from '../src/database/tenant'
import { Notifications } from '../src/modules/operations/notifications'
import { hashPassword } from '../src/modules/auth/auth.service'

it('isolates notifications and manages read states idempotently', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '')

  if (
    !url.pathname.endsWith('_test') ||
    !['localhost', '127.0.0.1'].includes(url.hostname)
  ) {
    throw Error('Use an isolated local test database')
  }

  const app = await createApp()

  try {
    await app.init()

    const db = app.get(Database)
    const tenants = app.get(Tenants)
    const jobs = app.get(Notifications)
    const password = randomUUID()
    const passwordHash = await hashPassword(password)

    const headers = {
      Origin: process.env.APP_ORIGIN!,
      'X-Nthawi-Request': '1'
    }

    const createOwner = async (name: string) => {
      const user = await db.user.create({
        data: {
          email: `${randomUUID()}@example.test`,
          fullName: name,
          passwordHash,
          status: 'ACTIVE',
          emailVerifiedAt: new Date()
        }
      })

      const org = await tenants.create(user.id, name)

      const login = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set(headers)
        .send({ email: user.email, password })
        .expect(200)

      return {
        user,
        org,
        cookie: login.headers['set-cookie'][0].split(';')[0]
      }
    }

    const a = await createOwner('Notification Test A')
    const b = await createOwner('Notification Test B')

for (const owner of [a, b]) {

  // Create and commit outbox events first.
  for (let i = 0; i < 2; i++) {
    await tenants.run(owner.user.id, owner.org.id, tx =>
      tx.outboxEvent.create({
        data: {
          organisationId: owner.org.id,
          kind: 'subscription.expiring',
          resourceId: randomUUID()
        }
      })
    )
  }

  // Process committed events in a separate transaction.
  await tenants.run(owner.user.id, owner.org.id, async (tx, c) => {

    const queued = await tx.outboxEvent.count({
      where: {
        organisationId: owner.org.id,
        kind: 'subscription.expiring'
      }
    })

    expect(queued).toBe(2)

    // Simulate a process/worker interruption after writes but before commit.
    // The job and its notifications must roll back together, then retry cleanly.
    await expect(tenants.run(owner.user.id, owner.org.id, async interrupted => {
      await jobs.process(interrupted, owner.org.id)
      throw new Error('Simulated notification worker interruption')
    })).rejects.toThrow('Simulated notification worker interruption')
    expect(await tx.outboxEvent.count({where:{organisationId:c.organisationId,processedAt:null}})).toBe(2)

    await jobs.process(tx, owner.org.id)
    await jobs.process(tx, owner.org.id)

    const processed = await tx.outboxEvent.count({
      where: {
        organisationId: owner.org.id,
        kind: 'subscription.expiring',
        processedAt: { not: null }
      }
    })

    expect(processed).toBe(2)

    const delivered = await tx.notification.count({
      where: {
        organisationId: owner.org.id,
        membershipId: c.membershipId
      }
    })

    expect(delivered).toBe(2)
  })
}

    const list = async (owner: typeof a) => {
      const response = await request(app.getHttpServer())
        .get(`/api/v1/organisations/${owner.org.id}/notifications`)
        .set('Cookie', owner.cookie)
        .expect(200)

      return response.body
    }

    const mark = (owner: typeof a, ids: string[] | 'all') =>
      request(app.getHttpServer())
        .post(`/api/v1/organisations/${owner.org.id}/notifications/read`)
        .set(headers)
        .set('Cookie', owner.cookie)
        .send({ ids })
        .expect(204)

    const first = await list(a)
    const second = await list(b)

    // No duplicate notifications.
    expect(first).toHaveLength(2)
    expect(second).toHaveLength(2)

    // Notifications start unread.
    expect(first[0].readAt).toBeNull()
    expect(second[0].readAt).toBeNull()

    // Mark one notification as read.
    await mark(a, [first[0].id])

    const updated = await list(a)

    const read = updated.find(
      (n: { id: string }) => n.id === first[0].id
    )

    expect(read.readAt).not.toBeNull()

    // Repeating the request preserves the read timestamp.
    await mark(a, [first[0].id])

    expect(await list(a)).toEqual(updated)

    // Another tenant's notification must not be modified.
    await mark(a, [second[0].id])

    expect(await list(b)).toEqual(second)

    // Mark every notification belonging to owner A.
    await mark(a, 'all')

    const all = await list(a)

    expect(all.every(
      (n: { readAt: string | null }) => n.readAt !== null
    )).toBe(true)

    expect(await list(b)).toEqual(second)

  } finally {
    await app.close()
  }
}, 60_000)
