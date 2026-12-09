import { applyDecorators, Type } from '@nestjs/common'
import { ApiCookieAuth, ApiExtraModels, ApiHeader, ApiParam, ApiQuery, ApiResponse, getSchemaPath } from '@nestjs/swagger'
import { ApiErrorResponse } from './api-contract.dto'

export function ApiContractErrors(options: { rateLimited?: boolean; unavailable?: boolean } = {}) {
  const statuses = [400, 401, 403, 404, 408, 409, 413, 500, 503, 504, ...(options.rateLimited ? [429] : [])]
  return applyDecorators(...statuses.map(status => ApiResponse({
    status,
    type: ApiErrorResponse,
    description: ({
      400: 'Invalid request input or business-rule validation failure.',
      401: 'The session is missing, expired, invalid, or credentials were rejected.',
      403: 'The account lacks permission, tenant membership, or the required write-request header/origin.',
      404: 'The requested resource does not exist in the accessible scope.',
      409: 'The operation conflicts with the current resource state.',
      408: 'The request timed out.',
      504: 'The service transaction timed out.',
      413: 'The JSON request exceeds the 32 KB limit.',
      429: 'The endpoint rate limit was reached.',
      500: 'The request failed. The response does not include internal error details.',
      503: 'The service or export storage is unavailable.',
    } as Record<number, string>)[status],
  })))
}

export function ApiCookieSession(description = 'Requires the ws_session HTTP-only session cookie.') {
  // Controller operation descriptions explain additional requirements (such as admin MFA).
  // The OpenAPI security scheme carries the shared cookie-session description.
  void description
  return ApiCookieAuth('ws_session')
}

export function ApiWriteRequestHeader() {
  return ApiHeader({
    name: 'X-Nthawi-Request',
    required: true,
    enum: ['1'],
    description: 'Required for every write operation. X-WorkSure-Request: 1 remains an accepted legacy alias.',
  })
}

export function ApiOrganisationPath() {
  return ApiParam({ name: 'org', required: true, description: 'Organisation UUID or slug.', schema: { type: 'string' } })
}

export function ApiUuidPath(name = 'id') {
  return ApiParam({ name, required: true, format: 'uuid', description: 'Resource UUID.' })
}

export function ApiCredentialKindPath() {
  return ApiParam({ name: 'kind', required: true, enum: ['qr', 'pin', 'both'], description: 'Credential fields to rotate.' })
}

export function ApiRangeQuery() {
  return applyDecorators(
    ApiQuery({ name: 'from', required: true, schema: { type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, description: 'Inclusive local work date.' }),
    ApiQuery({ name: 'to', required: true, schema: { type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, description: 'Inclusive local work date; no more than 366 days from from.' }),
    ApiQuery({ name: 'workplaceId', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Optional workplace filter, subject to the caller’s role scope.' }),
    ApiQuery({ name: 'employeeId', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Optional employee filter. Ignored for employees; supervisors remain limited to assigned workplaces.' }),
  )
}

export function ApiContractResponse(status: number, type: Type<unknown> | [Type<unknown>], description: string, options: { rateLimited?: boolean; unavailable?: boolean } = {}) {
  return applyDecorators(
    ApiResponse({ status, type, description }),
    ApiContractErrors(options),
  )
}

export function ApiContractNoContent(status: number, description: string, options: { rateLimited?: boolean } = {}) {
  return applyDecorators(
    ApiResponse({ status, description }),
    ApiContractErrors(options),
  )
}

export function ApiContractCsv(description: string) {
  return applyDecorators(
    ApiResponse({ status: 200, description, content: { 'text/csv': { schema: { type: 'string' } } } }),
    ApiContractErrors(),
  )
}

export function ApiContractOneOfResponse(status: number, types: Type<unknown>[], description: string) {
  return applyDecorators(
    ApiExtraModels(...types),
    ApiResponse({ status, description, schema: { oneOf: types.map(type => ({ $ref: getSchemaPath(type) })) } }),
    ApiContractErrors(),
  )
}
