import { Global, Injectable, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { PrismaClient } from '@prisma/client'

@Injectable()
export class Database extends PrismaClient implements OnModuleInit, OnModuleDestroy {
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
