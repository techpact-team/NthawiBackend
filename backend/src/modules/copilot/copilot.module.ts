import { Body, Controller, Get, HttpCode, Module, Post, UseGuards } from '@nestjs/common'
import { ApiOperation } from '@nestjs/swagger'
import { ApiContractResponse, ApiCookieSession, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import type { Identity } from '../auth/auth.service'
import { Actor, SessionGuard } from '../auth/session.guard'
import { WorkforceModule } from '../workforce/workforce.module'
import { SchedulesModule } from '../schedules/schedules.module'
import { AttendanceModule } from '../attendance/attendance.module'
import { CopilotDecisionInput, CopilotMessageInput, CopilotReply, CopilotStatusResponse } from './copilot.dto'
import { allowed } from './copilot-policy'
import { Copilot } from './copilot.service'
import { GroqProvider } from './groq.provider'

@Controller('copilot')
@UseGuards(SessionGuard)
@ApiCookieSession()
class CopilotController {
  constructor(private copilot:Copilot) {}
  @Get('status') @ApiOperation({summary:'Check whether Copilot is enabled for the signed-in pilot user.'}) @ApiContractResponse(200,CopilotStatusResponse,'Copilot availability.')
  status(@Actor() actor:Identity) { return {enabled:allowed(actor)} }
  @Post('message') @HttpCode(200) @ApiWriteRequestHeader() @ApiOperation({summary:'Ask Copilot or prepare an action for explicit confirmation.'}) @ApiContractResponse(200,CopilotReply,'Assistant answer or proposed action.',{rateLimited:true})
  message(@Actor() actor:Identity,@Body() body:CopilotMessageInput) { return this.copilot.message(actor,body) }
  @Post('confirm') @HttpCode(200) @ApiWriteRequestHeader() @ApiOperation({summary:'Execute one previously reviewed Copilot action.'}) @ApiContractResponse(200,CopilotReply,'Confirmed action outcome.',{rateLimited:true})
  confirm(@Actor() actor:Identity,@Body() body:CopilotDecisionInput) { return this.copilot.confirm(actor,body.confirmationToken) }
  @Post('cancel') @HttpCode(200) @ApiWriteRequestHeader() @ApiOperation({summary:'Cancel one pending Copilot action.'}) @ApiContractResponse(200,CopilotReply,'Cancellation outcome.',{rateLimited:true})
  cancel(@Actor() actor:Identity,@Body() body:CopilotDecisionInput) { return this.copilot.cancel(actor,body.confirmationToken) }
}
@Module({imports:[WorkforceModule,SchedulesModule,AttendanceModule],controllers:[CopilotController],providers:[Copilot,GroqProvider]})
export class CopilotModule {}
