/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('node:fs')
const path = require('node:path')
const { DocumentBuilder, SwaggerModule } = require('@nestjs/swagger')
const { createApp } = require('../dist/http.js')

async function main() {
  // Contract generation discovers routes and Swagger metadata from the app. These
  // values satisfy configuration validation only; this script makes no DB calls.
  process.env.APP_ORIGIN ||= 'http://localhost:3000'
  process.env.DATABASE_URL ||= 'postgresql://nthawi_app:contract-generation@127.0.0.1:5432/nthawi'
  process.env.NODE_ENV = 'contract-generation'

  const app = await createApp()
  try {
    const config = new DocumentBuilder()
      .setTitle('Nthawi API')
      .setVersion('1')
      .setDescription('Nthawi API v1. Protected operations use the HTTP-only ws_session cookie and are scoped to the caller’s active organisation membership. Platform administration requires a session created with a valid single-use TOTP code. Every write request must include X-Nthawi-Request: 1 (the legacy X-WorkSure-Request: 1 is also accepted); writes are additionally checked against APP_ORIGIN.')
      .addCookieAuth('ws_session', { type: 'apiKey', in: 'cookie', name: 'ws_session', description: 'Opaque HTTP-only session cookie; set by POST /api/v1/auth/login.' }, 'ws_session')
      .build()
    const document = SwaggerModule.createDocument(app, config)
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
