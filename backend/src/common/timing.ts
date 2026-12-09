import { log } from './diagnostics'

// Opt-in, sanitised stage profiler for the attendance request lifecycle.
// Enable with NTHAWI_ATTENDANCE_PROFILE=1 in an isolated test environment.
// It logs stage names and elapsed milliseconds only: no tenant IDs, locations,
// credentials, tokens or message contents.
const enabled = process.env.NTHAWI_ATTENDANCE_PROFILE === '1'

export async function timed<T>(stage: string, work: () => Promise<T>): Promise<T> {
  if (!enabled) return work()
  const start = performance.now()
  try {
    return await work()
  } finally {
    log.info({ event: 'attendance.stage', stage, durationMs: Math.round((performance.now() - start) * 100) / 100 })
  }
}
