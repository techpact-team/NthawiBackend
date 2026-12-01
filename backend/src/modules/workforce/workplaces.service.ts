import { BadRequestException, Injectable } from '@nestjs/common'
import { WorkplaceCredential } from '@prisma/client'
import { createHmac, randomInt } from 'node:crypto'
import { digest, open, seal, secretKey, token } from '../../common/secrets'
import { audit, requireRole, Tx, Workspace } from '../../database/tenant'
import { hashPassword } from '../auth/auth.service'
import { WorkplaceInput } from './workforce.dto'
import { allowance, workplaceScope } from './workforcescope'

export const pepperPin = (value: string) => createHmac('sha256',secretKey()).update(`workplace-pin:${value}`).digest('hex')
@Injectable()
export class Workplaces {
  private async issue(tx: Tx,c: Workspace,id: string, kind: string, old?: WorkplaceCredential) {
    const qr = kind === 'pin' && old ? open(old.qrTokenCiphertext,id) : token()
    const pin = kind === 'qr' && old ? undefined : randomInt(100000).toString().padStart(5,'0')
    if (old) await tx.workplaceCredential.update({ where:{id:old.id},data:{status:'REVOKED',revokedAt:new Date()} })
    const credential = await tx.workplaceCredential.create({ data: { organisationId:c.organisationId,workplaceId:id,
      credentialVersion:(old?.credentialVersion ?? 0)+1,qrTokenCiphertext:seal(qr,id),qrTokenDigest:digest(qr),
      pinHash:pin === undefined ? old!.pinHash : await hashPassword(pepperPin(pin)),
    } })
    return {qrToken:qr,pin,updatedAt:credential.createdAt}
  }
  async list(tx: Tx,c: Workspace,id?: string) {
    const rows = await tx.workplace.findMany({ where:{...await workplaceScope(tx,c),id}, orderBy:{name:'asc'},
      include:{ credentials: c.role==='OWNER' ? {where:{status:'ACTIVE'}, select:{qrTokenCiphertext:true,createdAt:true}} : false } })
    return rows.map(({credentials,...w}) => ({...w,geofenceEnabled:true,credentials:credentials?.[0]
      ? {qrToken:open(credentials[0].qrTokenCiphertext,w.id),updatedAt:credentials[0].createdAt,pin:undefined} : null}))
  }
  async save(tx: Tx,c: Workspace,input: WorkplaceInput,id?: string) {
    requireRole(c,'OWNER')
    const {geofenceEnabled, ...fields} = input
    if (geofenceEnabled === false) throw new BadRequestException()
    if (id) {
      const old = await tx.workplace.findFirstOrThrow({where:{id,organisationId:c.organisationId}})
      if (old.status !== 'active' && fields.status==='active') await allowance(tx,c,'workplace')
      await tx.workplace.update({where:{id},data:{...fields,policyVersion:{increment:1}}})
      await audit(tx,c,'workplace.updated',id)
      return (await this.list(tx,c,id))[0]
    }
    await allowance(tx,c,'workplace')
    const org = await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId}})
    const w = await tx.workplace.create({data:{organisationId:c.organisationId,timezone:org.timezone,...fields}})
    const credentials = await this.issue(tx,c,w.id,'both')
    await audit(tx,c,'workplace.created',w.id)
    return {...w,geofenceEnabled:true,credentials}
  }
  async rotate(tx: Tx,c: Workspace,id:string,kind:string) {
    requireRole(c,'OWNER')
    if (!['qr','pin','both'].includes(kind)) throw new BadRequestException()
    await tx.$queryRaw`SELECT id FROM workplaces WHERE organisation_id=${c.organisationId}::uuid AND id=${id}::uuid FOR UPDATE`
    const old = await tx.workplaceCredential.findFirstOrThrow({where:{organisationId:c.organisationId,workplaceId:id,status:'ACTIVE'}})
    const credentials = await this.issue(tx,c,id,kind,old)
    await audit(tx,c,'workplace.credentials_rotated',id)
    return {...(await this.list(tx,c,id))[0],credentials}
  }
}
