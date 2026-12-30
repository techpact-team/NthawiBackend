import { Injectable } from '@nestjs/common'
import { Interval } from '@nestjs/schedule'
import { Database } from '../../database/database.module'
import { Tx } from '../../database/tenant'
import { log, runExclusiveJob, runTenantJobs } from '../../common/diagnostics'

@Injectable()
export class Notifications {
  private lastTerminalReport = 0
  constructor(private db:Database) {}
  async process(tx:Tx,org:string) {
    const jobs=await tx.$queryRaw<{id:string;kind:string;recipient:string|null;site:string|null}[]>`SELECT id,kind,
      recipient_membership_id AS recipient,workplace_id AS site FROM outbox_events WHERE organisation_id=${org}::uuid
      AND processed_at IS NULL AND available_at<=now() AND attempts<8 ORDER BY available_at LIMIT 40 FOR UPDATE SKIP LOCKED`
    for(const job of jobs) {
      // Savepoint keeps failed notifications retriable without redoing committed attendance.
      await tx.$executeRaw`SAVEPOINT notification_handler`
      try {
        const notifyManagers=!job.kind.startsWith('attendance.checked') && !['credential.approved','credential.rejected','credential.revoked'].includes(job.kind)
        const recipients=await tx.membership.findMany({where:{organisationId:org,status:'ACTIVE',OR:[
          ...(job.recipient?[{id:job.recipient}]:[]),
          ...(notifyManagers?[{role:'OWNER'},...(job.site?[{role:'SUPERVISOR',supervised:{some:{workplaceId:job.site}}}]:[])]:[]),
        ]},select:{id:true}})
        const deviceMessages:Record<string,[string,string]>={
          'credential.enrolled_pending':['Device approval requested','Open Settings → Attendance security to review the device request.'],
          'credential.approved':['Device approved','Your attendance device is ready. Open the time clock to check in.'],
          'credential.rejected':['Device request declined','Contact your employer before trying again.'],
          'credential.revoked':['Device access removed','Open Device setup to request a replacement.'],
        }
        const device=deviceMessages[job.kind]
        const title=device?.[0] ?? job.kind.replace(/[._]/g,' ')
        await tx.notification.createMany({data:recipients.map(r=>({organisationId:org,membershipId:r.id,outboxId:job.id,
          workplaceId:job.site,kind:job.kind,title,body:device?.[1] ?? `${title}. See the corresponding workspace record.`})),skipDuplicates:true})
        await tx.outboxEvent.update({where:{id:job.id},data:{processedAt:new Date()}})
      } catch {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT notification_handler`
        await tx.$executeRaw`UPDATE outbox_events SET attempts=attempts+1,available_at=now()+make_interval(secs=>power(2,attempts)::int*15) WHERE id=${job.id}::uuid`
        log.warn({ event:'outbox.retry_scheduled', job:'notifications' })
      }
      await tx.$executeRaw`RELEASE SAVEPOINT notification_handler`
    }
  }
  @Interval(30_000)
  async tick() {
    await runExclusiveJob('notifications-and-subscriptions', async () => {
      const rows=await this.db.$queryRaw<{id:string}[]>`SELECT ws_job_directory() AS id`
      await runTenantJobs('notifications-and-subscriptions', rows.map(({id})=>id), id => this.db.$transaction(async tx=>{
        await tx.$queryRaw`SELECT set_config('app.organisation_id',${id},true)`
        await tx.$executeRaw`INSERT INTO outbox_events(organisation_id,kind,resource_id)
          SELECT organisation_id,'subscription.expiring',id FROM subscriptions WHERE organisation_id=${id}::uuid AND status IN ('ACTIVE','TRIAL')
          AND (CASE WHEN status='TRIAL' THEN trial_ends_at ELSE period_end END) BETWEEN now() AND now()+interval '3 days' ON CONFLICT DO NOTHING`
        await tx.$executeRaw`UPDATE subscriptions SET status='EXPIRED',updated_at=now() WHERE organisation_id=${id}::uuid
          AND ((status='TRIAL' AND trial_ends_at<=now()) OR (status='ACTIVE' AND period_end<=now()))`
        await this.process(tx,id)
        const exhausted = await tx.outboxEvent.count({ where: { organisationId:id, processedAt:null, attempts:{gte:8} } })
        if (exhausted && Date.now()-this.lastTerminalReport >= 300_000) {
          this.lastTerminalReport=Date.now()
          log.warn({ event:'outbox.retry_exhausted', job:'notifications', count:exhausted })
        }
      },{timeout:20000}))
    })
  }
}
