import { HttpException, Injectable } from '@nestjs/common'
import { Database } from '../../database/database.module'
import { digest } from '../../common/secrets'

@Injectable()
export class RateLimit {
  constructor(private db: Database) {}
  async check(scope: string, identifier: string, limit: number) {
    const [{ hits }] = await this.db.$queryRaw<{ hits: number }[]>`
      INSERT INTO rate_limit_counters(key,hits,expires_at)
      VALUES (${digest(`${scope}:${identifier}`)},1,now() + interval '15 minutes')
      ON CONFLICT(key) DO UPDATE SET
        hits = CASE WHEN rate_limit_counters.expires_at <= now() THEN 1 ELSE rate_limit_counters.hits + 1 END,
        expires_at = CASE WHEN rate_limit_counters.expires_at <= now() THEN excluded.expires_at ELSE rate_limit_counters.expires_at END
      RETURNING hits`
    if (hits > limit) throw new HttpException('Too many attempts', 429)
  }
}
