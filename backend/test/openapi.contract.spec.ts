import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { SwaggerModule } from '@nestjs/swagger'
import { apiSpec, createApp } from '../src/http'
import type { operations } from '../src/generated/api-types'

type Operation = {
  operationId: string
  security?: Record<string, unknown>[]
  parameters?: { name: string; in: string; required?: boolean; schema?: { type?: string; format?: string } }[]
  requestBody?: { content?: Record<string, { schema?: { $ref?: string } }> }
  responses?: Record<string, { content?: Record<string, unknown> }>
}

function operations(document: unknown) {
  const paths = (document as { paths: Record<string, Record<string, Operation>> }).paths
  return Object.entries(paths).flatMap(([path, item]) => Object.entries(item)
    .filter(([method]) => ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(method))
    .map(([method, operation]) => ({ key: `${method.toUpperCase()} ${path}`, operation })))
    .sort((a, b) => a.key.localeCompare(b.key))
}

type AttendanceReceipt = operations['AttendanceController_submit']['responses']['201']['content']['application/json']

function attendanceReceiptOutcome(receipt: AttendanceReceipt): string {
  if (receipt.success) return receipt.data.attendanceStatus
  return receipt.error.code
}

type ContractSchema = {
  type?: string
  format?: string
  nullable?: boolean
  properties?: Record<string, ContractSchema & { $ref?: string; allOf?: unknown[]; enum?: unknown[]; description?: string; required?: string[] }>
  required?: string[]
}

function componentSchema(document: unknown, name: string): ContractSchema {
  return (document as { components: { schemas: Record<string, ContractSchema> } }).components.schemas[name]
}

describe('generated OpenAPI contract completeness', () => {
  let app: Awaited<ReturnType<typeof createApp>>
  let runtime: ReturnType<typeof SwaggerModule.createDocument>
  let saved: ReturnType<typeof SwaggerModule.createDocument>

  beforeAll(async () => {
    process.env.APP_ORIGIN ||= 'http://localhost:3000'
    process.env.DATABASE_URL ||= 'postgresql://nthawi_app:contract-test@127.0.0.1:55432/nthawi_contract_test'
    process.env.NODE_ENV = 'test'
    app = await createApp()
    runtime = SwaggerModule.createDocument(app, apiSpec())
    saved = JSON.parse(readFileSync(resolve(__dirname, '../docs/openapi.v1.json'), 'utf8'))
  })

  afterAll(async () => { await app?.close() })

  it('keeps all 106 operations in sync with Nest route metadata', () => {
    const actual = operations(runtime).map(item => item.key)
    const checkedIn = operations(saved).map(item => item.key)
    expect(actual).toHaveLength(106)
    expect(saved).toEqual(JSON.parse(JSON.stringify(runtime)))
    expect(checkedIn).toEqual(actual)
  })

  it('defines non-empty DTO schemas for every request body', () => {
    const schemas = runtime.components?.schemas ?? {}
    for (const { operation } of operations(runtime)) {
      const body = operation.requestBody
      if (!body) continue
      const schema = Object.values(body.content ?? {}).map(value => value.schema).find(Boolean)
      const ref = schema?.$ref
      if (ref) {
        const name = ref.split('/').at(-1)!
        expect(schemas[name]).toBeDefined()
        expect(Object.keys((schemas[name] as { properties?: object }).properties ?? {}).length).toBeGreaterThan(0)
      } else {
        expect(schema).toBeDefined()
      }
    }
    for (const [name, schema] of Object.entries(schemas)) {
      if (/Input|Submit|Review|Manage|Settlement|ReadInput|Credential|Location/.test(name)) {
        const model = schema as { properties?: object; allOf?: unknown[]; oneOf?: unknown[] }
        expect(Object.keys(model.properties ?? {}).length + (model.allOf?.length ?? 0) + (model.oneOf?.length ?? 0)).toBeGreaterThan(0)
      }
    }
  })

  it('documents nullable fields with their runtime scalar types and preserves structured nullable objects', () => {
    const scalarNullable: Record<string, Record<string, { type: string; format?: string }>> = {
      SafeUserResponse: { phone: { type: 'string' } },
      OrganisationResponse: {
        businessType: { type: 'string' }, contactPhone: { type: 'string' }, logoKey: { type: 'string' },
        onboardingCompletedAt: { type: 'string', format: 'date-time' },
      },
      WorkspaceDetailResponse: {
        businessType: { type: 'string' }, contactPhone: { type: 'string' }, industry: { type: 'string' },
        logoKey: { type: 'string' }, onboardingCompletedAt: { type: 'string', format: 'date-time' },
      },
      AuditLogResponse: { actorUserId: { type: 'string', format: 'uuid' } },
      WorkplaceResponse: {
        locationSource: { type: 'string' }, locationAccuracyMetres: { type: 'number' },
        locationCapturedAt: { type: 'string', format: 'date-time' }, locationConfirmedAt: { type: 'string', format: 'date-time' },
        locationConfirmedBy: { type: 'string', format: 'uuid' },
      },
      PlanResponse: { maxEmployees: { type: 'integer' }, monthlyPrice: { type: 'number' } },
      EmployeeResponse: {
        membershipId: { type: 'string', format: 'uuid' }, phone: { type: 'string' },
        employmentEndDate: { type: 'string', format: 'date' }, workplaceId: { type: 'string', format: 'uuid' },
        scheduleId: { type: 'string', format: 'uuid' },
      },
      AttendanceRecordResponse: { sessionStatus: { type: 'string' }, grossDurationSeconds: { type: 'integer' } },
      AttendanceScheduleDayResponse: { startTime: { type: 'string' }, endTime: { type: 'string' } },
      AttendanceAttemptListItemResponse: {
        workplaceId: { type: 'string', format: 'uuid' }, rejectionReason: { type: 'string' },
        reason: { type: 'string' }, distanceMeters: { type: 'number' },
      },
      CorrectionHistoryItemResponse: { note: { type: 'string' } },
      CorrectionResponse: {
        attendanceSessionId: { type: 'string', format: 'uuid' }, originalCheckInAt: { type: 'string', format: 'date-time' },
        originalCheckOutAt: { type: 'string', format: 'date-time' }, proposedCheckInAt: { type: 'string', format: 'date-time' },
        proposedCheckOutAt: { type: 'string', format: 'date-time' }, reviewedBy: { type: 'string', format: 'uuid' },
        reviewComment: { type: 'string' }, reviewedAt: { type: 'string', format: 'date-time' },
      },
      DashboardSummaryResponse: { attendancePercent: { type: 'number' }, punctualityPercent: { type: 'number' } },
      DashboardTrendResponse: { attendancePercent: { type: 'number' }, punctualityPercent: { type: 'number' } },
      SubscriptionResponse: { trialEndsAt: { type: 'string', format: 'date-time' }, currentPeriodEnd: { type: 'string', format: 'date-time' } },
      PaymentResponse: { reviewedAt: { type: 'string', format: 'date-time' } },
      NotificationResponse: { workplaceId: { type: 'string', format: 'uuid' }, readAt: { type: 'string', format: 'date-time' } },
      PlatformOrganisationResponse: { trialEndsAt: { type: 'string', format: 'date-time' } },
      EmployeeInput: { workplaceId: { type: 'string', format: 'uuid' }, scheduleId: { type: 'string', format: 'uuid' } },
    }
    for (const [schemaName, fields] of Object.entries(scalarNullable)) {
      const schema = componentSchema(saved, schemaName)
      for (const [fieldName, expected] of Object.entries(fields)) {
        const field = schema.properties?.[fieldName]
        expect(field).toMatchObject({ ...expected, nullable: true })
      }
    }

    for (const [schemaName, fieldName] of [
      ['WorkplaceResponse', 'credentials'],
      ['AttendanceContextResponse', 'workplace'],
      ['AttendanceContextResponse', 'schedule'],
      ['AttendanceContextResponse', 'scheduleDay'],
    ]) {
      const field = componentSchema(saved, schemaName).properties?.[fieldName]
      expect(field?.nullable).toBe(true)
      expect(Boolean(field?.$ref || field?.allOf?.length || field?.type === 'object' && field?.properties)).toBe(true)
    }

    for (const [name, schema] of Object.entries(saved.components?.schemas ?? {})) {
      const model = schema as ContractSchema
      const properties = model.properties ?? {}
      for (const [fieldName, field] of Object.entries(properties)) {
        if (field.nullable && field.type === 'object') {
          expect(`${name}.${fieldName}`).toMatch(/^(WorkplaceResponse\.credentials|PlatformAuthAuditResponse\.metadata|AttendanceContextResponse\.(workplace|schedule|scheduleDay|openSession))$/)
        }
        if (field.nullable) {
          const optionalNullable = name === 'EmployeeInput' || name === 'CorrectionHistoryItemResponse' && fieldName === 'note' ||
            ['CreateWorkplaceInput','WorkplaceInput'].includes(name) && fieldName === 'locationAccuracyMetres'
          expect(model.required?.includes(fieldName)).toBe(!optionalNullable)
        }
      }
    }

    const responseDateFormats: Record<string, Record<string, 'date' | 'date-time'>> = {
      OrganisationResponse: { onboardingCompletedAt: 'date-time', createdAt: 'date-time', updatedAt: 'date-time' },
      WorkplaceResponse: { createdAt: 'date-time', updatedAt: 'date-time' },
      CredentialsResponse: { updatedAt: 'date-time' },
      EmployeeResponse: {
        employmentStartDate: 'date', employmentEndDate: 'date', createdAt: 'date-time', updatedAt: 'date-time',
      },
      ScheduleResponse: { createdAt: 'date-time' },
      AttendanceEventResponse: { at: 'date-time' },
      AttendanceRecordResponse: { date: 'date', scheduledStartAt: 'date-time', scheduledEndAt: 'date-time' },
      AttendanceAttemptListItemResponse: { serverReceivedAt: 'date-time', at: 'date-time' },
      CorrectionHistoryItemResponse: { at: 'date-time' },
      CorrectionResponse: {
        date: 'date', originalCheckInAt: 'date-time', originalCheckOutAt: 'date-time',
        proposedCheckInAt: 'date-time', proposedCheckOutAt: 'date-time', reviewedAt: 'date-time',
        createdAt: 'date-time', submittedAt: 'date-time',
      },
      AuditLogResponse: { createdAt: 'date-time' },
      SubscriptionResponse: { trialEndsAt: 'date-time', currentPeriodEnd: 'date-time' },
      PaymentResponse: { submittedAt: 'date-time', reviewedAt: 'date-time' },
      NotificationResponse: { createdAt: 'date-time', readAt: 'date-time' },
      PlatformOrganisationResponse: { registeredAt: 'date-time', trialEndsAt: 'date-time' },
      PlatformHealthResponse: { checkedAt: 'date-time' },
      DashboardTrendResponse: { date: 'date' },
    }
    for (const [schemaName, fields] of Object.entries(responseDateFormats)) {
      const schema = componentSchema(saved, schemaName)
      for (const [fieldName, format] of Object.entries(fields)) {
        expect(schema.properties?.[fieldName]).toMatchObject({ type: 'string', format })
      }
    }
    expect(componentSchema(saved, 'EmployeeResponse').required).toEqual(expect.arrayContaining([
      'employmentStartDate', 'employmentEndDate',
    ]))
    expect(componentSchema(saved, 'Submit').properties?.date).toMatchObject({ type: 'string', format: 'date' })
  })

  it('matches runtime response requiredness, nullability, receipt discriminators and money units', () => {
    const apiError = componentSchema(saved, 'ApiErrorResponse')
    expect(apiError.required).toEqual(expect.arrayContaining(['success', 'error', 'message']))
    expect(apiError.properties?.success).toMatchObject({ enum: [false] })
    expect(apiError.properties?.error?.$ref).toContain('ApiErrorDetailResponse')
    const nestedError = componentSchema(saved, 'ApiErrorDetailResponse')
    expect(nestedError.required).toEqual(expect.arrayContaining(['code', 'message']))

    const accepted = componentSchema(saved, 'AcceptedAttendanceReceiptResponse')
    const rejected = componentSchema(saved, 'RejectedAttendanceReceiptResponse')
    expect(accepted.properties?.success).toMatchObject({ enum: [true] })
    expect(rejected.properties?.success).toMatchObject({ enum: [false] })
    expect(accepted.required).toEqual(expect.arrayContaining(['success', 'data']))
    expect(rejected.required).toEqual(expect.arrayContaining(['success', 'attemptId', 'verificationStatus', 'error']))
    expect(componentSchema(saved, 'AttendanceRejectionErrorResponse').required)
      .toEqual(expect.arrayContaining(['code', 'canRetry', 'canRequestCorrection']))
    expect(componentSchema(saved, 'AcceptedAttendanceReceiptDataResponse').required).toEqual(expect.arrayContaining([
      'attemptId', 'attendanceId', 'action', 'verificationStatus', 'method', 'distanceMetres', 'workplace', 'timezone', 'attendanceStatus', 'record',
    ]))
    expect(componentSchema(saved, 'AcceptedAttendanceReceiptDataResponse').properties?.workplace?.$ref)
      .toContain('AttendanceReceiptWorkplaceResponse')
    expect(componentSchema(saved, 'AttendanceReceiptWorkplaceResponse').required).toContain('name')

    const attendance = componentSchema(saved, 'AttendanceRecordResponse')
    expect(attendance.required).toContain('sessionStatus')
    expect(attendance.required).toContain('grossDurationSeconds')
    expect(attendance.required).not.toContain('checkIn')
    expect(attendance.required).not.toContain('checkOut')
    expect(componentSchema(saved, 'WorkplaceResponse').required).toContain('credentials')
    expect(componentSchema(saved, 'WorkplaceResponse').properties?.locationSource?.enum).toContain(null)
    expect(componentSchema(saved, 'CreateWorkplaceInput').required).toContain('locationSource')
    expect(componentSchema(saved, 'WorkplaceInput').required).not.toContain('locationSource')
    expect(componentSchema(saved, 'AttendanceContextResponse').required).toEqual(expect.arrayContaining(['workplace', 'schedule']))
    expect(componentSchema(saved, 'CorrectionHistoryItemResponse').required).not.toContain('note')
    expect(componentSchema(saved, 'CorrectionResponse').required).not.toContain('proposedCheckIn')
    expect(componentSchema(saved, 'CorrectionResponse').required).not.toContain('proposedCheckOut')
    expect(componentSchema(saved, 'PaymentResponse').required).toContain('organisationName')
    expect(componentSchema(saved, 'SubscriptionResponse').required).toContain('employeeLimitEnforced')
    expect(componentSchema(saved, 'SubscriptionResponse').properties?.employeeLimitEnforced).toMatchObject({ type: 'boolean' })
    expect(componentSchema(saved, 'SubscriptionResponse').properties?.employeeLimitEnforced?.nullable).not.toBe(true)
    expect(componentSchema(saved, 'MembershipResponse').required).not.toContain('employeeId')
    expect(componentSchema(saved, 'MembershipResponse').properties?.employeeId).toMatchObject({ type: 'string', format: 'uuid' })
    expect(componentSchema(saved, 'MembershipResponse').properties?.employeeId?.nullable).not.toBe(true)
    expect(componentSchema(saved, 'CredentialsResponse').required).not.toContain('pin')
    expect(componentSchema(saved, 'CredentialsResponse').properties?.pin?.nullable).not.toBe(true)
    expect(componentSchema(saved, 'CorrectionHistoryItemResponse').properties?.note).toMatchObject({ type: 'string', nullable: true })
    expect(componentSchema(saved, 'CorrectionResponse').properties?.proposedCheckIn).toMatchObject({ type: 'string' })
    expect(componentSchema(saved, 'CorrectionResponse').properties?.proposedCheckIn?.nullable).not.toBe(true)

    const planPrice = componentSchema(saved, 'PlanResponse').properties?.monthlyPrice
    const paymentAmount = componentSchema(saved, 'PaymentResponse').properties?.amount
    expect(planPrice).toMatchObject({ description: expect.stringContaining('whole MWK') })
    expect(paymentAmount).toMatchObject({ description: expect.stringContaining('whole MWK') })

    const acceptedReceipt = { success: true, data: { attendanceStatus: 'ON_TIME' } } as AttendanceReceipt
    const rejectedReceipt = { success: false, error: { code: 'invalid_qr' } } as AttendanceReceipt
    expect(attendanceReceiptOutcome(acceptedReceipt)).toBe('ON_TIME')
    expect(attendanceReceiptOutcome(rejectedReceipt)).toBe('invalid_qr')
  })

  it('documents success and error responses, response bodies, security and write headers', () => {
    const publicOperations = new Set([
      'GET /api/v1/health/live', 'GET /api/v1/health/ready',
      'POST /api/v1/auth/register', 'POST /api/v1/auth/login', 'POST /api/v1/auth/forgot-password',
      'POST /api/v1/auth/reset-password', 'POST /api/v1/auth/verify-email', 'GET /api/v1/plans',
      'POST /api/v1/auth/invitation', 'POST /api/v1/auth/accept-invitation',
      'POST /api/v1/platform/auth/login',
      'POST /api/v1/platform/auth/invitations/preview', 'POST /api/v1/platform/auth/invitations/enrol',
      'POST /api/v1/platform/auth/invitations/activate', 'POST /api/v1/platform/auth/forgot-password',
      'POST /api/v1/platform/auth/reset-password',
    ])
    const emptySuccesses = new Set(['AuthController_register', 'AuthController_recover', 'PlatformAuthController_recover', 'SchedulesController_archive'])
    for (const { key, operation } of operations(saved)) {
      const responses = operation.responses ?? {}
      const successCodes = Object.keys(responses).filter(status => status.startsWith('2'))
      expect(successCodes.length).toBeGreaterThan(0)
      for (const [status, response] of Object.entries(responses)) {
        expect(response).toHaveProperty('description')
        if (status.startsWith('2') && status !== '204' && !emptySuccesses.has(operation.operationId)) {
          expect(Object.keys(response.content ?? {}).length).toBeGreaterThan(0)
        }
        if (!status.startsWith('2')) expect(response.content).toHaveProperty('application/json')
      }
      if (publicOperations.has(key)) expect(operation.security ?? []).toHaveLength(0)
      else expect(operation.security?.some(security => Object.hasOwn(security,key.includes('/v1/platform/')?'ws_admin_session':'ws_session'))).toBe(true)
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(key.split(' ')[0])) {
        expect(operation.parameters?.some(parameter => parameter.in === 'header' && parameter.name === 'X-Nthawi-Request' && parameter.required)).toBe(true)
      }
    }
  })

  it('documents range filters and preserves CSV media types', () => {
    const rangeRoutes = [
      'GET /api/v1/organisations/{org}/attendance/me/history',
      'GET /api/v1/organisations/{org}/attendance', 'GET /api/v1/organisations/{org}/attendance/live',
      'GET /api/v1/organisations/{org}/attendance/records', 'GET /api/v1/organisations/{org}/timesheets',
      'GET /api/v1/organisations/{org}/attendance-attempts', 'GET /api/v1/organisations/{org}/dashboard/summary',
      'GET /api/v1/organisations/{org}/dashboard/analytics',
      'GET /api/v1/organisations/{org}/reports/attendance', 'GET /api/v1/organisations/{org}/reports/punctuality',
      'GET /api/v1/organisations/{org}/reports/working-hours', 'GET /api/v1/organisations/{org}/reports/export',
      'POST /api/v1/organisations/{org}/exports',
    ]
    for (const key of rangeRoutes) {
      const operation = operations(saved).find(item => item.key === key)?.operation
      expect(operation).toBeDefined()
      for (const name of ['from', 'to']) expect(operation?.parameters?.some(p => p.in === 'query' && p.name === name && p.required)).toBe(true)
      for (const name of ['from', 'to']) {
        expect(operation?.parameters?.find(p => p.in === 'query' && p.name === name)?.schema)
          .toMatchObject({ type: 'string', format: 'date' })
      }
      for (const name of ['workplaceId', 'employeeId']) expect(operation?.parameters?.some(p => p.in === 'query' && p.name === name && !p.required)).toBe(true)
    }
    const reportExport = (saved.paths['/api/v1/organisations/{org}/reports/export'] as unknown as Record<string, Operation>).get!
    expect(reportExport.responses?.['200'].content).toHaveProperty('text/csv')
  })
})
