import { Global, Injectable, Module, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common'
import { Prisma, PrismaClient } from '@prisma/client'

@Injectable()
export class Database extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(@Optional() options?: Prisma.PrismaClientOptions) {
    // A loaded host must not turn a short connection wait into a 504. All
    // interactive transactions use one bounded, explicit policy.
    super({ ...options, transactionOptions: { maxWait: 10_000, timeout: 15_000, ...options?.transactionOptions } })
  }

  async onModuleInit() {
    await this.$connect()
    const [role] = await this.$queryRaw<{ safe: boolean }[]>`
      SELECT current_user IN ('nthawi_app', 'worksure_app') AND NOT EXISTS (
        SELECT FROM pg_roles r WHERE pg_has_role(current_user, r.oid, 'MEMBER')
        AND (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolname IN ('nthawi_migrate', 'worksure_migrate'))
      ) AND NOT has_schema_privilege(current_user, 'public', 'CREATE') AS safe`
    if (!role?.safe) throw new Error('Unsafe database runtime role.')
    await this.ready()
  }

  async ready() {
    await this.$queryRaw`SELECT postgis_version(), (SELECT id FROM rate_limit_counters LIMIT 1)`
  }

  async onModuleDestroy() { await this.$disconnect() }
}

@Global()
@Module({ providers: [Database], exports: [Database] })
export class DatabaseModule {}
