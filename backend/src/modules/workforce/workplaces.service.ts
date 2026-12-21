import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common'
import { Workplace, WorkplaceCredential } from '@prisma/client'
import { verify } from 'argon2'
import { ApiError } from '../../common/api-error'
import { createHmac, randomInt } from 'node:crypto'
import { digest, open, seal, secretKey, token } from '../../common/secrets'
import { freshCapture, validWorkplaceBoundary } from '../../common/location'
import { audit, requireRole, Tx, Workspace } from '../../database/tenant'
import { hashPassword } from '../auth/auth.service'
import { WorkplaceInput } from './workforce.dto'
import { allowance, workplaceScope, localDate } from './workforcescope'
import { reconcileFutureShifts } from '../schedules/shifts'

export const pepperPin = (value: string) => createHmac('sha256',secretKey()).update(`workplace-pin:${value}`).digest('hex')

function confirmation(input: WorkplaceInput, actor: string, old?: Workplace) {
  const { latitude, longitude, locationSource, locationAccuracyMetres, locationCapturedAt } = input
  const radiusMeters = input.radiusMeters ?? old?.radiusMeters ?? 50
  const maxAccuracyMetres = input.maxAccuracyMetres ?? old?.maxAccuracyMetres ?? 50
  if (locationSource === undefined) {
    if (!old || latitude !== old.latitude || longitude !== old.longitude || radiusMeters !== old.radiusMeters ||
        maxAccuracyMetres !== old.maxAccuracyMetres || locationAccuracyMetres !== undefined || locationCapturedAt !== undefined) {
      throw new BadRequestException()
    }
    return undefined
  }
  if (!validWorkplaceBoundary({ latitude, longitude, radiusMeters, maxAccuracyMetres })) throw new BadRequestException()
  const locationConfirmedAt = new Date()
  const confirmed = { locationSource, locationConfirmedAt, locationConfirmedBy: actor }
  if (locationSource === 'MANUAL_MAP') {
    if (locationAccuracyMetres != null || locationCapturedAt !== undefined) throw new BadRequestException()
    return { ...confirmed, locationAccuracyMetres: null, locationCapturedAt: null }
  }
  if (locationSource !== 'DEVICE_GEOLOCATION' || locationAccuracyMetres == null || !Number.isFinite(locationAccuracyMetres) ||
      locationAccuracyMetres < 0 || locationAccuracyMetres > maxAccuracyMetres ||
      !locationCapturedAt || !freshCapture(locationCapturedAt, locationConfirmedAt)) throw new BadRequestException()
  return { ...confirmed, locationAccuracyMetres, locationCapturedAt: new Date(locationCapturedAt) }
}

@Injectable()
export class Workplaces {
  private async issue(tx: Tx,c: Workspace,id: string, kind: string, old?: WorkplaceCredential) {
    const qr = kind === 'pin' && old ? open(old.qrTokenCiphertext,id) : token()
    const pin = kind === 'qr' && old ? undefined : randomInt(100000).toString().padStart(5,'0')
    if (old) await tx.workplaceCredential.update({ where:{id:old.id},data:{status:'REVOKED',revokedAt:new Date(),pinCiphertext:null} })
    const credential = await tx.workplaceCredential.create({ data: { organisationId:c.organisationId,workplaceId:id,
      credentialVersion:(old?.credentialVersion ?? 0)+1,qrTokenCiphertext:seal(qr,id),qrTokenDigest:digest(qr),
      pinCiphertext:pin === undefined ? old!.pinCiphertext : seal(pin, `workplace-pin:${id}`),
      pinHash:pin === undefined ? old!.pinHash : await hashPassword(pepperPin(pin)),
    } })
    return {qrToken:qr,pin,updatedAt:credential.createdAt}
  }
  async list(tx: Tx,c: Workspace,id?: string,day?:Date) {
    const rows = await tx.workplace.findMany({ where:{...await workplaceScope(tx,c,day),id,deletedAt:null}, omit:{deletedAt:true}, orderBy:{name:'asc'},
      include:{ credentials: c.role==='OWNER' ? {where:{status:'ACTIVE'}, select:{qrTokenCiphertext:true,createdAt:true}} : false } })
    return rows.map(({credentials,...w}) => ({...w,locationConfirmedBy:c.role==='OWNER' ? w.locationConfirmedBy : null,geofenceEnabled:true,credentials:credentials?.[0]
      ? {qrToken:open(credentials[0].qrTokenCiphertext,w.id),updatedAt:credentials[0].createdAt,pin:undefined} : null}))
  }
  async save(tx: Tx,c: Workspace,input: WorkplaceInput,id?: string) {
    requireRole(c,'OWNER')
    if (input.geofenceEnabled !== undefined && input.geofenceEnabled !== true) throw new BadRequestException()
    const {name,address,latitude,longitude,radiusMeters,maxAccuracyMetres,status} = input
    const fields = {name,address,latitude,longitude,radiusMeters,maxAccuracyMetres,status}
    if (id) {
      // Compare and confirm against the same row version that will be updated.
      await tx.$queryRaw`SELECT id FROM workplaces WHERE organisation_id=${c.organisationId}::uuid AND id=${id}::uuid FOR UPDATE`
      const old = await tx.workplace.findFirstOrThrow({where:{id,organisationId:c.organisationId,deletedAt:null}})
      const confirmed = confirmation(input,c.userId,old)
      if (old.status !== 'active' && fields.status==='active') await allowance(tx,c,'workplace')
      await tx.workplace.update({where:{id},data:{...fields,...confirmed,timezone:input.timezone,policyVersion:{increment:1}}})
      if (fields.status === 'inactive') {
        await reconcileFutureShifts(tx, c.organisationId, { workplaceId: id, includeStartedToday: true })
      } else if (input.timezone && input.timezone !== old.timezone) {
        await reconcileFutureShifts(tx, c.organisationId, { workplaceId: id, includeStartedToday: false })
      }
      await audit(tx,c,'workplace.updated',id)
      if (confirmed) await audit(tx,c,'workplace.location_confirmed',id)
      return (await this.list(tx,c,id))[0]
    }
    const confirmed = confirmation(input,c.userId)
    await allowance(tx,c,'workplace')
    const org = await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId}})
    const w = await tx.workplace.create({data:{organisationId:c.organisationId,timezone:input.timezone ?? org.timezone,...fields,...confirmed}})
    const credentials = await this.issue(tx,c,w.id,'both')
    await audit(tx,c,'workplace.created',w.id)
    await audit(tx,c,'workplace.location_confirmed',w.id)
    return {...w,deletedAt:undefined,geofenceEnabled:true,credentials}
  }
  async revealPin(tx: Tx, c: Workspace, id: string, password: string) {
    requireRole(c, 'OWNER')
    const user = await tx.user.findUniqueOrThrow({ where: { id: c.userId }, select: { passwordHash: true } })
    if (!await verify(user.passwordHash, password)) throw new ForbiddenException()
    const current = await tx.workplaceCredential.findFirstOrThrow({
      where: { organisationId: c.organisationId, workplaceId: id, status: 'ACTIVE', workplace: { deletedAt: null } },
      select: { pinCiphertext: true, createdAt: true },
    })
    await audit(tx, c, 'workplace.pin_viewed', id)
    return { pin: current.pinCiphertext ? open(current.pinCiphertext, `workplace-pin:${id}`) : null, updatedAt: current.createdAt }
  }

  async remove(tx: Tx, c: Workspace, id: string) {
    requireRole(c, 'OWNER')
    const scope = { organisationId: c.organisationId, workplaceId: id }
    await tx.$queryRaw`SELECT id FROM workplaces WHERE organisation_id=${c.organisationId}::uuid AND id=${id}::uuid FOR UPDATE`
    const workplace = await tx.workplace.findFirstOrThrow({ where: { organisationId: c.organisationId, id } })
    if (workplace.deletedAt) return
    if (await tx.attendanceSession.findFirst({ where: { ...scope, sessionStatus: 'OPEN' }, select: { id: true } }))
      throw new ApiError('WORKPLACE_IN_USE')
    const now = new Date()
    await tx.workplace.update({ where: { id }, data: { status: 'inactive', deletedAt: now, policyVersion: { increment: 1 } } })
    await tx.workplaceCredential.updateMany({ where: { ...scope, status: 'ACTIVE' },
      data: { status: 'REVOKED', revokedAt: now, pinCiphertext: null } })
    const today = await localDate(tx, c, workplace.timezone)
    await tx.employeeWorkplace.deleteMany({ where: { ...scope, effectiveFrom: { gte: today } } })
    await tx.employeeWorkplace.updateMany({ where: { ...scope, OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }] },
      data: { effectiveTo: new Date(today.getTime() - 86400_000) } })
    await tx.supervisorWorkplace.deleteMany({ where: scope })
    await reconcileFutureShifts(tx, c.organisationId, { workplaceId: id, includeStartedToday: true })
    await audit(tx, c, 'workplace.deleted', id)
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
