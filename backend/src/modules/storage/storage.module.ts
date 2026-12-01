import { Controller, Get, Injectable, Module, Param, ParseUUIDPipe, Post, Query, ServiceUnavailableException, UseGuards } from '@nestjs/common'
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { randomUUID } from 'node:crypto'
import { audit, requireRole, Tenants } from '../../database/tenant'
import { Actor, SessionGuard } from '../auth/session.guard'
import type { Identity } from '../auth/auth.service'
import { AttendanceModule, RangeQuery, Register } from '../attendance/attendance.module'
import { csvCell } from '../reports/reports.module'

@Injectable()
class ExportStorage {
  constructor(private tenants:Tenants,private register:Register) {}
  private storage() {
    const bucket=process.env.STORAGE_BUCKET
    if(!bucket || !process.env.STORAGE_REGION) throw new ServiceUnavailableException()
    return {bucket,client:new S3Client({region:process.env.STORAGE_REGION,endpoint:process.env.STORAGE_ENDPOINT,
      forcePathStyle:!!process.env.STORAGE_ENDPOINT,maxAttempts:2,requestHandler:{requestTimeout:5000}})}
  }
  async export(a:Identity,org:string,q:RangeQuery) {
    const data=await this.tenants.run(a.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      const rows=await this.register.rows(tx,c,q)
      const text=[['Work date','Employee ID','Site ID','Arrival','Elapsed seconds'],
        ...rows.map(r=>[r.date,r.employeeId,r.workplaceId,r.attendanceStatus,r.grossDurationSeconds])].map(r=>r.map(csvCell).join(',')).join('\r\n')
      return {org:c.organisationId,body:Buffer.from(text,'utf8')}
    })
    if(data.body.length>5*1024*1024) throw new ServiceUnavailableException()
    const {bucket,client}=this.storage()
    const id=randomUUID(),key=`organisations/${data.org}/exports/${id}.csv`
    try {
      await client.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:data.body,ContentType:'text/csv',CacheControl:'no-store'}))
    } catch {throw new ServiceUnavailableException()} finally {client.destroy()}
    return this.tenants.run(a.userId,data.org,async(tx,c)=>{
      requireRole(c,'OWNER')
      await tx.storedFile.create({data:{id,organisationId:c.organisationId,objectKey:key,sizeBytes:data.body.length,contentType:'text/csv'}})
      await audit(tx,c,'report.exported',id)
      return {id}
    })
  }
  async download(a:Identity,org:string,id:string) {
    const file=await this.tenants.run(a.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      return tx.storedFile.findFirstOrThrow({where:{id,organisationId:c.organisationId,contentType:'text/csv',objectKey:`organisations/${c.organisationId}/exports/${id}.csv`}})
    })
    const {bucket,client}=this.storage()
    try {return {url:await getSignedUrl(client,new GetObjectCommand({Bucket:bucket,Key:file.objectKey,ResponseContentDisposition:'attachment; filename="attendance.csv"'}),{expiresIn:60})}}
    finally {client.destroy()}
  }
}
@Controller('organisations/:org/exports')
@UseGuards(SessionGuard)
class StorageController {
  constructor(private storage:ExportStorage) {}
  @Post() export(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {return this.storage.export(a,org,q)}
  @Get(':id') download(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {return this.storage.download(a,org,id)}
}
@Module({imports:[AttendanceModule],controllers:[StorageController],providers:[ExportStorage]})
export class StorageModule {}
