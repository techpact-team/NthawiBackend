/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('node:fs')
const path = require('node:path')
const { SwaggerModule } = require('@nestjs/swagger')
const { createApp,apiSpec } = require('../dist/http.js')

async function main() {
  // Contract generation discovers routes and Swagger metadata from the app. These
  // values satisfy configuration validation only; this script makes no DB calls.
  process.env.APP_ORIGIN ||= 'http://localhost:3000'
  process.env.DATABASE_URL ||= 'postgresql://nthawi_app:contract-generation@127.0.0.1:5432/nthawi'
  process.env.NODE_ENV = 'contract-generation'

  const app = await createApp()
  try {
    const document = SwaggerModule.createDocument(app, apiSpec())
    const destination = path.resolve(__dirname, '../docs/openapi.v1.json')
    fs.writeFileSync(destination, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    process.stdout.write(`Generated ${destination}\n`)
  } finally {
    await app.close()
  }
}

main().catch(error => {
  process.stderr.write(`OpenAPI generation failed: ${error instanceof Error ? error.message : 'unknown error'}\n`)
  process.exitCode = 1
})
