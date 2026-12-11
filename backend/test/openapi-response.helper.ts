import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Schema = {
  $ref?: string
  type?: string
  format?: string
  nullable?: boolean
  enum?: unknown[]
  const?: unknown
  pattern?: string
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
  required?: string[]
  properties?: Record<string, Schema>
  items?: Schema
  oneOf?: Schema[]
  allOf?: Schema[]
  additionalProperties?: boolean | Schema
}

type OpenApiOperation = {
  operationId?: string
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>
}

type OpenApi = {
  paths: Record<string, Record<string, OpenApiOperation>>
  components: { schemas: Record<string, Schema> }
}

const contract = JSON.parse(readFileSync(resolve(__dirname, '../docs/openapi.v1.json'), 'utf8')) as OpenApi

function resolveReference(ref: string): Schema {
  const parts = ref.replace(/^#\//, '').split('/')
  let value: unknown = contract
  for (const part of parts) value = (value as Record<string, unknown>)[part]
  return value as Schema
}

function schemaErrors(value: unknown, schema: Schema, path: string, strict = false): string[] {
  if (schema.$ref) return schemaErrors(value, resolveReference(schema.$ref), path, strict)
  if (schema.nullable && value === null) return []

  const errors: string[] = []
  if (schema.oneOf) {
    const matches = schema.oneOf.filter(branch => schemaErrors(value, branch, path, strict).length === 0).length
    if (matches !== 1) errors.push(`${path} matched ${matches} oneOf branches; expected exactly one`)
  }
  for (const branch of schema.allOf ?? []) errors.push(...schemaErrors(value, branch, path, strict))
  if (errors.length && (schema.oneOf || schema.allOf)) return errors

  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${path} must be an object`]
    const object = value as Record<string, unknown>
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(object, key)) errors.push(`${path}.${key} is required`)
    }
    for (const [key, property] of Object.entries(schema.properties ?? {})) {
      if (Object.prototype.hasOwnProperty.call(object, key)) errors.push(...schemaErrors(object[key], property, `${path}.${key}`, strict))
    }
    // Strict mode: a runtime field the contract does not declare is a mismatch.
    if (schema.additionalProperties === false || (strict && schema.additionalProperties === undefined && schema.properties)) {
      for (const key of Object.keys(object)) {
        if (!Object.prototype.hasOwnProperty.call(schema.properties ?? {}, key)) errors.push(`${path}.${key} is not allowed`)
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) return [`${path} must be an array`]
    if (schema.items) value.forEach((item, index) => errors.push(...schemaErrors(item, schema.items!, `${path}[${index}]`, strict)))
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') return [`${path} must be a string`]
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path} is shorter than minLength`)
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path} is longer than maxLength`)
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path} does not match pattern`)
    if (schema.format === 'uuid' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) errors.push(`${path} is not a UUID`)
    if (schema.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) errors.push(`${path} is not a date`)
    if (schema.format === 'date-time' &&
      (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) || !Number.isFinite(Date.parse(value)))) {
      errors.push(`${path} is not a date-time`)
    }
    if (schema.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) errors.push(`${path} is not an email`)
    if (schema.format === 'uri') {
      try { new URL(value) } catch { errors.push(`${path} is not a URI`) }
    }
  } else if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return [`${path} must be an integer`]
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return [`${path} must be a number`]
  } else if (schema.type === 'boolean' && typeof value !== 'boolean') {
    return [`${path} must be a boolean`]
  }

  if (schema.enum && !schema.enum.some(item => item === value)) errors.push(`${path} is not an allowed enum value`)
  if (schema.const !== undefined && value !== schema.const) errors.push(`${path} does not match const`)
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} is below minimum`)
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} is above maximum`)
  }
  return errors
}

export function expectOpenApiResponse(operationId: string, status: number, value: unknown, mediaType = 'application/json', strict = false) {
  const operation = Object.values(contract.paths).flatMap(path => Object.values(path))
    .find(candidate => candidate.operationId === operationId)
  expect(operation).toBeDefined()
  const response = operation?.responses?.[String(status)]
  expect(response).toBeDefined()
  const schema = response?.content?.[mediaType]?.schema
  expect(schema).toBeDefined()
  expect(schemaErrors(value, schema!, '$response', strict)).toEqual([])
}

/** Also rejects response fields that the contract does not declare. */
export function expectStrictOpenApiResponse(operationId: string, status: number, value: unknown) {
  expectOpenApiResponse(operationId, status, value, 'application/json', true)
}
