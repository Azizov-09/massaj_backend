# MASSAJ CRM backend

NestJS API for a children's massage and rehabilitation center with one owner who
also performs treatment, plus a separate parent workspace. It manages clients,
children, service courses, appointments, attendance, family wallets, payments,
refunds/reversals, clinical history, reports and private notifications.

## Local setup

Use Node.js 24 and npm with the committed lockfile. PostgreSQL is required;
Redis is optional when outbox and Socket.IO are disabled.

```sh
npm ci
npm run prisma:generate
npm run start:dev
```

Before starting, create a private `.env` from `.env.example` and configure an
explicitly approved local database, independent JWT secrets, frontend origin,
cookie settings and owner bootstrap variables. Never commit credentials.
Use `AUTO_SEED=false`, `SMS_ENABLED=false`, `REDIS_URL=`, `OUTBOX_ENABLED=false`
and `SOCKET_ENABLED=false` for the local profile without external integrations.
The API base is `http://127.0.0.1:3000/api/v1`; the frontend development server
is `http://localhost:3001` and must be allowed by backend CORS configuration.

## Database setup and maintenance

Preserve `prisma/schema.prisma` and all 16 migrations. Provision an approved
empty local database separately, review the migration chain and backup policy,
then use `npm run prisma:deploy` only when database changes are authorized.
Do not use migration reset to resolve drift: partial indexes and CHECK
constraints are maintained in SQL migrations.

The final cleanup does not authorize migrations, resets, seed/backfill apply,
production/staging/development database connections or destructive cleanup.
Verification may target only `p3b_tester@127.0.0.1:5432/massaj_p3b_test`, with a
separately supplied private connection string. Every DB command must verify that
target first. Shadow databases remain read-only.

The schema, seeders, CLI guards, backfills, backup/restore instructions and all
tests are retained. Development reset instructions are historical maintenance
guidance requiring their own authorization, not a normal setup step.

## Checks

```sh
npm run typecheck
npm run lint
npm run build
npm run prisma:validate
npm test
```

Prisma validation needs no database connection. If the CLI attempts a blocked
engine download on Windows, point the process variable
`PRISMA_SCHEMA_ENGINE_BINARY` at the installed
`node_modules/@prisma/engines/schema-engine-windows.exe`.

The guarded non-destructive real PostgreSQL harness is
`npx ts-node scripts/run-p9a1-pg-verify.ts`, with an inline, verified Variant B
`DATABASE_URL`. Do not run the complete legacy integration or E2E runners during
this cleanup: P5 T16 applies a backfill, and isolated E2E includes destructive
schema/row cleanup. Review and select safe legacy tests individually.

For live security checks, explicitly disable offline mode; this machine's
default offline audit returns a misleading empty report:

```sh
npm audit --offline=false
npm audit --omit=dev --offline=false
```

## Production artifacts and release

`npm run build` produces runtime JavaScript in `dist/`; tests, development
seed/reset/test runners, declarations, source maps and compiler cache are
excluded. Retain `dist/database/super-admin.seed.js`, the guarded owner bootstrap
used by application startup, and the read-only integrity audit.

Deploy only the compiled output, required production dependencies, generated
Prisma Client/native engine, schema and **all migration files**. Health checks
read the migration directory at runtime. Test sources, local `.env`, private
backups, caches, reports and screenshots are not deployment artifacts.

Production remains **BLOCKED**: frontend Zod has an open high advisory; verified
backend HTTPS/proxy configuration, browser acceptance and a separately
approved backup/restore rehearsal are outstanding. The frontend 503 safety gate
must remain until HTTPS is independently verified. No push or deploy is part of
this work.

- [Final release status](docs/final-release-status.md)
- [Production runbook](docs/production-runbook.md)
- [Dependency security](docs/release-security.md)
- [Frontend API contract](docs/frontend-api-contract.md)
- [Migration and reconciliation](docs/migration-and-reconciliation.md)
- [Concurrency verification and lock order](docs/p9a1-postgresql-verification.md)
- [Service assignments](docs/service-assignments.md)
- [Manual smoke checklist](docs/manual-smoke-test.md)

Historical audit/refactor reports have checksum-verified external archive copies.
After explicit approval on 2026-11-29, all three originals were removed only after
their archive checksums were reverified. They remain historical evidence, not the
current release decision.