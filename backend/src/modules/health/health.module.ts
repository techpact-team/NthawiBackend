import { Controller, Get, Module } from '@nestjs/common'
import { HealthCheckService, HealthIndicatorService, TerminusModule } from '@nestjs/terminus'
import { Database } from '../../database/database.module'
import { ApiOperation } from '@nestjs/swagger'
import { ApiContractResponse } from '../../common/api-contract.decorators'
import { HealthResponse } from '../../common/api-contract.dto'

@Controller('health')
class HealthController {
  constructor(private db: Database, private health: HealthCheckService, private indicators: HealthIndicatorService) {}

  @Get('live') @ApiOperation({ summary: 'Check that the API process is running.' }) @ApiContractResponse(200, HealthResponse, 'Liveness status.')
  live() { return { status: 'ok' } }

  @Get('ready') @ApiOperation({ summary: 'Check API and database readiness.' }) @ApiContractResponse(200, HealthResponse, 'Readiness status.', { unavailable: true })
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
