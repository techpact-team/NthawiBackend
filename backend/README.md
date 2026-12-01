# Local nthawi API

Use Node 22 LTS and pnpm 10.28.2. Copy `backend/.env.example` to `backend/.env` and replace the database password placeholders with independent random **URL-safe** values. Generate `CREDENTIAL_KEY` using the command in the example. If you already configured the API in the root `.env`, move its backend settings to `backend/.env`, keeping the existing credentials for your database volume.

Run these commands from the repository root:

```sh
pnpm install --frozen-lockfile
cd backend
docker compose up -d --wait db mail
pnpm migrate
pnpm dev
```

Installation generates the Prisma client. After editing `backend/prisma/schema.prisma`, run `pnpm --dir backend generate` from the repository root to refresh its types. Both `pnpm dev` and `pnpm start` load `backend/.env` locally; production reads its environment from the deployment.

The API listens at `http://localhost:3001/api/v1`. Set `APP_ORIGIN` to the external frontend’s exact origin (default `http://localhost:3000`). A frontend can proxy `/api/v1` to the API, or call it directly with credentials as described in the [browser integration contract](docs/api-contract.md).

Alternatively, from `backend/`, `docker compose --profile api up --build` runs the API and migration runner in containers. `/api/v1/health/live` checks the process; `/api/v1/health/ready` checks PostgreSQL, PostGIS and schema access. The non-production OpenAPI document is at `/api/v1/docs-json`.

Migration and runtime processes must receive **different** database URLs; only the migration script reads `MIGRATION_DATABASE_URL`. The PostGIS image installs the privileged extension at initialisation; migration SQL declares the extension dependency explicitly. The application refuses a privileged login.

From the root, `pnpm test`, `pnpm typecheck`, `pnpm lint` and `pnpm build` target the backend. For integration tests, provision a separate Compose project (`-p nthawi-test --env-file ...`) with `POSTGRES_DB=nthawi_test`, different loopback ports and independent passwords. Export the matching database, origin and mail settings; from `backend/`, run `pnpm migrate` then `pnpm test:integration`. Tests refuse database names not ending in `_test`. To reuse an existing database after the rename, see the [deployment guide](docs/deployment.md#existing-installations).

Generate `CREDENTIAL_KEY` as indicated in `.env.example`. Keep it in the secret manager and backup recovery kit: it protects transactional mail payloads, QR credentials and TOTP seeds. Run local Mailpit for activation and recovery; the identity integration test uses its HTTP API (`MAILPIT_TEST_URL`, default `http://127.0.0.1:58025`). Use authenticated TLS SMTP in production.

For first admin provisioning, verify the user's email first. On the restricted operator host, inject `MIGRATION_DATABASE_URL`, `CREDENTIAL_KEY`, `ADMIN_EMAIL` and a newly enrolled, securely transferred 160-bit Base32 `ADMIN_TOTP_SECRET` through the secret manager. Run `node dist/modules/auth/provision-admin.js` from the built API. This refuses duplicate provisioning, revokes existing sessions, and never prints the seed. All subsequent admin logins require a fresh six-digit authenticator code.
