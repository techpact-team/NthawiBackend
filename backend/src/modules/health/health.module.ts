import { Controller, Get, Module } from '@nestjs/common'
import { HealthCheckService, HealthIndicatorService, TerminusModule } from '@nestjs/terminus'
import { Database } from '../../database/database.module'

@Controller('health')
class HealthController {
  constructor(private db: Database, private health: HealthCheckService, private indicators: HealthIndicatorService) {}

  @Get('live')
  live() { return { status: 'ok' } }

  @Get('ready')
  async ready() {
    await this.health.check([async () => {
      const indicator = this.indicators.check('database')
      try {
        await this.db.ready()
        return indicator.up()
      } catch { return indicator.down() }
    }])
    return { status: 'ok' }
  }
}

@Module({ imports: [TerminusModule.forRoot({ logger: false })], controllers: [HealthController] })
export class HealthModule {}
