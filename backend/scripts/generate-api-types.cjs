/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('node:fs')
const path = require('node:path')

const specPath = path.resolve(__dirname, '../docs/openapi.v1.json')
const outputPath = path.resolve(__dirname, '../src/generated/api-types.ts')
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))

function literal(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (value === null) return 'null'
  return String(value)
}

function refType(ref) {
  const prefix = '#/components/schemas/'
  if (ref.startsWith(prefix)) return `components['schemas'][${JSON.stringify(ref.slice(prefix.length))}]`
  return 'unknown'
}

function schemaType(schema = {}) {
  let result
  if (schema.$ref) result = refType(schema.$ref)
  else if (schema.oneOf || schema.anyOf) result = (schema.oneOf || schema.anyOf).map(schemaType).join(' | ') || 'unknown'
  else if (schema.allOf) result = schema.allOf.map(schemaType).join(' & ') || 'unknown'
  else if (schema.enum) result = schema.enum.map(literal).join(' | ')
  else if (schema.type === 'array') result = `Array<${schemaType(schema.items || {})}>`
  else if (schema.type === 'object' || schema.properties) {
    const fields = Object.entries(schema.properties || {}).map(([name, child]) => {
      const required = (schema.required || []).includes(name)
      return `    ${JSON.stringify(name)}${required ? '' : '?'}: ${schemaType(child)};`
    })
    const extra = schema.additionalProperties && typeof schema.additionalProperties === 'object'
      ? `    [key: string]: ${schemaType(schema.additionalProperties)};`
      : schema.additionalProperties === true ? '    [key: string]: unknown;' : ''
    result = fields.length || extra
      ? `\n${[...fields, extra].filter(Boolean).join('\n')}\n  `
      : 'Record<string, unknown>'
    if (result.startsWith('\n')) result = `{${result}}`
  } else if (schema.type === 'integer' || schema.type === 'number') result = 'number'
  else if (schema.type === 'boolean') result = 'boolean'
  else if (schema.type === 'string') result = 'string'
  else result = 'unknown'
  if (schema.nullable && !schema.enum?.includes(null)) result = `${result} | null`
  return result
}

function parameterType(operation, location) {
  const params = (operation.parameters || []).filter(param => param.in === location)
  if (!params.length) return null
  const entries = params.map(param => `        ${JSON.stringify(param.name)}${param.required ? '' : '?'}: ${schemaType(param.schema)};`)
  return `      ${location}: {\n${entries.join('\n')}\n      };`
}

function operationType(operation) {
  const sections = []
  const path = parameterType(operation, 'path')
  const query = parameterType(operation, 'query')
  const header = parameterType(operation, 'header')
  const cookie = parameterType(operation, 'cookie')
  const params = [path, query, header, cookie].filter(Boolean)
  if (params.length) sections.push(`    parameters?: {\n${params.join('\n')}\n    };`)
  if (operation.requestBody) {
    const body = Object.entries(operation.requestBody.content || {}).map(([media, content]) => `        ${JSON.stringify(media)}: ${schemaType(content.schema)};`)
    sections.push(`    requestBody${operation.requestBody.required ? '' : '?'}: {\n      content: {\n${body.join('\n')}\n      };\n    };`)
  }
  const responses = Object.entries(operation.responses || {}).map(([status, response]) => {
    const content = Object.entries(response.content || {}).map(([media, value]) => `          ${JSON.stringify(media)}: ${schemaType(value.schema)};`)
    return content.length
      ? `      ${JSON.stringify(status)}: {\n        content: {\n${content.join('\n')}\n        };\n      };`
      : `      ${JSON.stringify(status)}: { content?: never; };`
  })
  sections.push(`    responses: {\n${responses.join('\n')}\n    };`)
  return `  ${JSON.stringify(operation.operationId)}: {\n${sections.join('\n')}\n  };`
}

const schemas = Object.entries(spec.components?.schemas || {}).map(([name, schema]) => `    ${JSON.stringify(name)}: ${schemaType(schema)};`)
const operations = []
const paths = []
for (const [route, pathItem] of Object.entries(spec.paths || {})) {
  const methods = []
  for (const [method, operation] of Object.entries(pathItem)) {
    if (!['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(method)) continue
    operations.push(operationType(operation))
    methods.push(`    ${method}: operations[${JSON.stringify(operation.operationId)}];`)
  }
  if (methods.length) paths.push(`  ${JSON.stringify(route)}: {\n${methods.join('\n')}\n  };`)
}

const generated = `/* Generated from docs/openapi.v1.json by scripts/generate-api-types.cjs. Do not edit by hand. */\nexport interface components {\n  schemas: {\n${schemas.join('\n')}\n  };\n}\n\nexport interface operations {\n${operations.join('\n')}\n}\n\nexport interface paths {\n${paths.join('\n')}\n}\n\nexport type ApiPath = keyof paths;\nexport type OperationId = keyof operations;\n`
fs.mkdirSync(path.dirname(outputPath), { recursive: true })
fs.writeFileSync(outputPath, generated, 'utf8')
process.stdout.write(`Generated ${outputPath}\n`)
