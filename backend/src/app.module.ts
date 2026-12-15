import { Module } from '@nestjs/common'
import { DatabaseModule } from './database/database.module'
import { HealthModule } from './modules/health/health.module'
import { ScheduleModule } from '@nestjs/schedule'
import { AuthModule } from './modules/auth/auth.module'
import { TenantModule } from './database/tenant'
import { OrganisationsModule } from './modules/organisations/organisations.module'
import { WorkforceModule } from './modules/workforce/workforce.module'
import { SchedulesModule } from './modules/schedules/schedules.module'
import { AttendanceModule } from './modules/attendance/attendance.module'
import { CorrectionsModule } from './modules/corrections/corrections.module'
import { ReportsModule } from './modules/reports/reports.module'
import { OperationsModule } from './modules/operations/operations.module'
import { StorageModule } from './modules/storage/storage.module'

import { CopilotModule } from './modules/copilot/copilot.module'

@Module({ imports: [DatabaseModule, TenantModule, ScheduleModule.forRoot(), HealthModule, AuthModule, OrganisationsModule, WorkforceModule, SchedulesModule, AttendanceModule, CorrectionsModule, ReportsModule, OperationsModule, StorageModule, CopilotModule] })
export class AppModule {}
