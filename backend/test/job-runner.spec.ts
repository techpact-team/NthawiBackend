import { runExclusiveJob, runTenantJobs } from '../src/common/diagnostics'

it('does not overlap an interval job in the same process', async () => {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const first = runExclusiveJob('unit-overlap', async () => { calls++; await waiting })
  await Promise.resolve()
  await runExclusiveJob('unit-overlap', async () => { calls++ })
  release()
  await first
  expect(calls).toBe(1)
})

it('continues a tenant sweep after a tenant task fails', async () => {
  const visited: string[] = []
  await runTenantJobs('unit-tenant-sweep', ['first', 'failed', 'last'], async id => {
    visited.push(id)
    if (id === 'failed') throw new Error('must not leak into diagnostics')
  })
  expect(visited).toEqual(['first', 'failed', 'last'])
})
