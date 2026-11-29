# MASSAJ CRM — Production Release Runbook

Last updated: 2026-11-28  
Backend branch: `final-backend` (`D:/MASSAJ-CRM/MASSAJ-BACKEND`)  
Frontend branch: `final-frontend` (`D:/MASSAJ-CRM/MASSAJ-FRONTEND`)

---

## 1. Pre-Deploy Backup (`pg_dump`)

Before stopping traffic or applying any migration on a target environment:

1. Take a compressed custom-format PostgreSQL snapshot plus checksum:
   ```bash
   BACKUP_FILE="massaj_pre_deploy_$(date +%Y%m%d_%H%M%S).dump"
   pg_dump --format=custom --no-owner --no-privileges \
     --file="$BACKUP_FILE" "$DATABASE_URL"
   sha256sum "$BACKUP_FILE" > "$BACKUP_FILE.sha256"
   pg_restore --list "$BACKUP_FILE" > "$BACKUP_FILE.manifest"
   ```
2. Record pre-deploy row counts and ledger checks using read-only SQL from [`docs/migration-and-reconciliation.md`](./migration-and-reconciliation.md) and store the snapshot off-host before opening the maintenance window.

### Restore rehearsal (separate approval and empty recovery database required)

These are future operator instructions, not actions authorized or executed by final acceptance.
Verify the recovery host/user/database independently; `RESTORE_VERIFY_URL` must identify a dedicated,
newly provisioned empty recovery database, never the source, production, staging or development database.
Do not print connection strings or pass passwords in shell arguments/history.

```bash
sha256sum --check "$BACKUP_FILE.sha256"
pg_restore --exit-on-error --single-transaction --no-owner --no-privileges \
  --dbname="$RESTORE_VERIFY_URL" "$BACKUP_FILE"
```

Record restore duration and compare migration checksums/counts, clinical/financial row counts,
per-parent ledger net, wallet net and payment/charge/refund/reversal totals against the snapshot.
Run the read-only integrity audit on the restored copy; distinguish existing anomalies from new ones.
A dump listing alone is not a successful restore rehearsal. No reset, `--clean`, backfill apply or
destructive cleanup is part of this check. Keep the encrypted backup, checksum and rehearsal evidence private.

---

## 2. Maintenance Window & Traffic Freeze

- Put reverse proxy / Vercel frontend into a brief write-free maintenance window (stop background workers, BullMQ outbox dispatchers, and HTTP writers against the target database).
- Confirm zero active client writes before running migrations or reconciliation scripts.
- Take the final release backup and baseline totals after writers have drained. An earlier backup while
  writes were active is a rehearsal snapshot, not a lossless rollback point.
- Wait for any in-flight HTTP requests to drain before running `prisma migrate deploy`.

---

## 3. Database Migrations (`prisma migrate deploy` ONLY)

**CRITICAL POLICY:**
- **ALWAYS** run:
  ```bash
  npx prisma migrate deploy
  ```
- **NEVER** run `prisma migrate dev` or `prisma migrate reset` against staging or production. `prisma/schema.prisma` intentionally omits partial unique indexes (`WHERE ...`) and SQL `CHECK` constraints managed directly in migration SQL; `migrate dev` will detect shadow drift and risk dropping constraints or data.
  - Ordered migration chain (18 migrations total; legacy recovery details in
    [legacy-payment-migration-fix.md](./legacy-payment-migration-fix.md)):
  1. `20260927195555_init`
  2. `20261003154805_add_employee_and_user_email`
  3. `20261004094649_add_outbox_event_table`
  4. `20261010100000_remove_appointments_and_sessions`
  5. `20261010173000_add_payment_id_to_transaction`
  6. `20261017090000_add_clinical_event_dates`
  7. `20261018085000_link_legacy_payment_transactions`
  8. `20261018090000_restore_appointments_and_finance_integrity`
  9. `20261018090500_preserve_legacy_goals`
  10. `20261018091000_remove_goals`
  11. `20261024120000_phone_identity_and_user_lifecycle`
  12. `20261125100000_p3a_expand_tables_and_columns`
  13. `20261125101000_p3a_relax_legacy_constraints`
  14. `20261125102000_p3a_partial_uniques_and_checks`
  15. `20261125110000_p4_appointment_reschedule_unique`
  16. `20261125120000_p5_billing_enum_free`
  17. `20261125121000_p5_billing_state_cutover`
  18. `20261125130000_p6_reporting_read_indexes`

---

## 4. Sequential P3a & P5 Cutover Constraints

- **P3a sequence (`20261125100000` → `20261125101000` → `20261125102000`)**: Must be applied together in the write-free window because `p3a_relax_legacy_constraints` drops legacy unique constraints (`Transaction_appointmentId_key`, `Appointment_specialistId_startAt_key`, `Appointment_childId_startAt_key`) immediately before `p3a_partial_uniques_and_checks` installs the replacement partial unique indexes (`Transaction_appointment_charge_once_key`, `Appointment_*_startAt_active_key`).
- **P5 billing-state cutover (`20261125120000` → `20261125121000`)**: Retires `Transaction_appointment_charge_once_key` and enforces single-active-charge exclusivity in `AppointmentBillingState` (`AppointmentBillingState_appointmentId_key`, `AppointmentBillingState_activeChargeTransactionId_key`, `AppointmentBillingState_state_consistency_check`), enabling append-only `Charge -> Reversal -> Re-charge` (`PRESENT -> ABSENT -> PRESENT`). All legacy `POST /charges` writers are retired (`410 Gone`).

---

## 5. Owner Specialist Link & Legacy Reconciliation Sequence

### Guard Behavior (`scripts/lib/cli-guard.ts`)

Both CLI tools (`link-owner-specialist.ts` and `backfill-billing-state.ts`) enforce `assertSafeCliTarget`:
- Rejects `NODE_ENV=production` or database/host names matching `prod|production|live|main` or `postgres`.
- Requires explicit confirmation flags `--confirm-db=<dbName> --confirm-host=<host>` matching `DATABASE_URL`.
- Rehearse on a staging clone first; on an explicitly approved target maintenance step, ensure env guards match the non-ambiguous target DB/host or execute equivalent reviewed SQL changes rather than bypassing checks blindly.

### Execution Order (Dry-Run → Review → Apply)

1. **Identify exact Owner `User.id`** using read-only SQL query #9 in [`docs/migration-and-reconciliation.md`](./migration-and-reconciliation.md). Never match by phone/name similarity.
2. **Link single owner ↔ specialist** (`scripts/link-owner-specialist.ts`):
   ```bash
   # Step A: Dry-run
   npx ts-node scripts/link-owner-specialist.ts \
     --owner-user-id=<OWNER_UUID> \
     --specialization="Bolalar massaji mutaxassisi" \
     --experience-years=5 \
     --working-days=1,2,3,4,5,6 \
     --confirm-db=<DB_NAME> --confirm-host=<DB_HOST>

   # Step B: Apply (only after inspecting READY_TO_CREATE or ALREADY_LINKED output)
   npx ts-node scripts/link-owner-specialist.ts \
     --owner-user-id=<OWNER_UUID> \
     --specialization="Bolalar massaji mutaxassisi" \
     --experience-years=5 \
     --working-days=1,2,3,4,5,6 \
     --confirm-db=<DB_NAME> --confirm-host=<DB_HOST> \
     --apply
   ```
3. **Backfill `AppointmentBillingState` from unambiguous legacy charges** (`scripts/backfill-billing-state.ts`):
   ```bash
   # Step A: Dry-run (inspect creates, blocked, reviewRequired)
   npx ts-node scripts/backfill-billing-state.ts \
     --confirm-db=<DB_NAME> --confirm-host=<DB_HOST>

   # Step B: Apply safe unambiguous creates ONLY after manual triage of reviewRequired/blocked
   npx ts-node scripts/backfill-billing-state.ts \
     --confirm-db=<DB_NAME> --confirm-host=<DB_HOST> \
     --apply
   ```
   - Items in `reviewRequired` (`PRESENT_NO_BILLING_STATE_NO_CHARGE`, `COMPLETED_WITHOUT_ATTENDANCE_NO_CHARGE`, `LEGACY_ZERO_PRICE_UNVERIFIED`) are **never** auto-charged or marked `FREE`; owner/finance sign-off is required before manual remediation.

---

## 6. Data Integrity Audit Gate (`src/database/data-integrity.audit.ts`)

Run the read-only 30-check audit before opening traffic:

```bash
npx ts-node src/database/data-integrity.audit.ts
```

- Exit `0`: All 30 integrity checks passed (`failedChecks: 0`).
- Exit `2`: Issues found (`ISSUES_FOUND`). Inspect exact failing check names (`multipleActiveChargesPerAppointment`, `parentWalletLedgerMismatches`, `billingStateChargedInconsistencies`, etc.) and resolve or formally accept legacy read-only items before opening production traffic.

---

## 7. Required Backend Production Environment Variables (`src/config/env.validation.ts`)

Enforced at startup by Joi validation (`NODE_ENV=production` fails fast if violated):

| Variable | Production Requirement | Notes |
|---|---|---|
| `NODE_ENV` | `production` | Activates strict HTTPS, cookie, and admin validations |
| `PORT` | `3000` (default) | Loopback port behind Nginx |
| `DATABASE_URL` | `postgresql://...` | Dedicated least-privilege runtime DB user |
| `DB_CONNECT_TIMEOUT_S`, `DB_POOL_TIMEOUT_S`, `DB_POOL_LIMIT`, `DB_STATEMENT_TIMEOUT_MS` | Defaults `10`, `10`, `10`, `15000` | Explicit Postgres pool & query budgets |
| `TX_MAX_WAIT_MS`, `TX_TIMEOUT_MS` | Defaults `5000`, `15000` | `Serializable` transaction bounds |
| `FRONTEND_URL` | `https://...` (HTTPS required in prod) | Canonical CORS & redirect origin |
| `FRONTEND_ORIGINS` | Comma-separated additional `https://` origins | Optional; HTTPS enforced in prod |
| `TRUST_PROXY` | `1` (behind Nginx) | Required when Nginx proxies `X-Forwarded-*` headers |
| `JWT_ACCESS_SECRET` | `>= 32` chars, `>= 8` unique chars, no weak placeholders | Must differ from refresh secret |
| `JWT_REFRESH_SECRET` | `>= 32` chars, strictly `!== JWT_ACCESS_SECRET` | HS256 refresh cookie signing |
| `JWT_ACCESS_EXPIRES_IN` | e.g. `15m` | Short-lived in-memory access token |
| `JWT_REFRESH_EXPIRES_IN` | e.g. `7d` | HttpOnly cookie TTL |
| `COOKIE_SECURE` | `true` (required in prod) | HTTPS-only cookies |
| `COOKIE_SAMESITE` | `lax` or `none` (`none` only if cross-site with `COOKIE_SECURE=true`) | Prefer custom apex/subdomain so `lax` suffices |
| `COOKIE_DOMAIN` | e.g. `.massaj.uz` or empty | Leave empty for host-only same-origin proxy |
| `REDIS_URL` | `redis://...` or `rediss://...` (optional, leave `""` if disabled) | Enables BullMQ outbox & Socket.IO when set |
| `OUTBOX_ENABLED`, `SOCKET_ENABLED` | `true`/`false` (both require `REDIS_URL`) | Disabled automatically if `REDIS_URL` is blank |
| `THROTTLE_TTL`, `THROTTLE_LIMIT` | `60000`, `100` (defaults) | Global rate limiter |
| `LOGIN_THROTTLE_TTL`, `LOGIN_THROTTLE_LIMIT` | `60000`, `5` (defaults) | Strict brute-force limit on `/auth/login` |
| `SMS_ENABLED` | `false` for first release | In-app notifications remain enabled; do not configure a live provider |
| `SUPER_ADMIN_PHONE`, `SUPER_ADMIN_PASSWORD`, `SUPER_ADMIN_FULL_NAME` | All required in prod (`PASSWORD` min `12` chars) | Single owner bootstrap (`super-admin.seed.ts`) |
| `SWAGGER_ENABLED` | `false` | Keep disabled in production |
| `AUTO_SEED` | `false` | Never auto-seed in production |

---

## 8. Required Frontend Build & Runtime Environment (`MASSAJ-FRONTEND`)

Configure cleanly in Vercel project environment variables before building (`npm run build`):

- `VITE_API_URL=/api/v1` (uses `${window.location.origin}/api/v1` browser same-origin path via Vercel/proxy rewrites to avoid browser CORS/mixed-content issues when cookies proxy through the same host).
- `VITE_CLINIC_WORKFLOW_CONTRACT` (**REQUIRED** — without this JSON string, `api.workflow.enabled` evaluates to `false`, disabling service assignments, appointments, attendance commit, and cash top-up):
  ```json
  {"version":1,"atomicAttendanceBilling":true,"familyWallet":true,"currencyUnit":"UZS","assignments":"/children/{childId}/service-assignments","createAssignment":"/service-assignments","extendAssignment":"/service-assignments/{assignmentId}/extend","appointments":"/appointments","createAppointment":"/appointments","commitAttendance":"/appointments/{appointmentId}/attendance","topUp":"/payments/top-up","myTransactions":"/parent/my-transactions"}
  ```
- **SECURITY RULE:** Never place database URLs, JWT secrets, API keys, or admin passwords in any `VITE_*` variable (`VITE_*` is bundled publicly into browser JavaScript).
- `vite.config.ts` now rejects builds with missing/disabled/incomplete workflow configuration or an HTTP
  API URL. Local Vite development keeps its loopback proxy. A relative API base does not prove HTTPS
  upstream readiness: the committed Vercel gate intentionally returns 503 until the TLS release step.

---

## 9. TLS, Reverse Proxy & Vercel Upstream Hardening

1. Obtain an explicitly approved backend domain, DNS and valid TLS certificate. No backend HTTPS URL
   has been confirmed by final acceptance. After separate operational authorization, the operator can run:
   ```bash
   sudo bash scripts/setup-ssl.sh <approved-api-domain> <operator-email> 3000 https://<approved-frontend-domain>
   ```
   - `scripts/setup-ssl.sh` installs Nginx + Certbot HTTPS termination, writes HSTS + proxy headers (`X-Forwarded-Proto`), and sets `COOKIE_SECURE=true` + `TRUST_PROXY=1` + `FRONTEND_URL` in `/root/massaj-backend/.env`.
2. Update `MASSAJ-FRONTEND/vercel.json` before production go-live:
   - The HTTP upstream has been removed. The first `routes` rule returns 503 for `/api` and all its
     descendants, for every method, before filesystem/SPA handling. It has no upstream destination.
   - Only after verifying the real certificate, hostname and HTTPS health response, replace this gate
     with the approved HTTPS proxy rule. Preserve asset serving and SPA fallback. Never restore an HTTP upstream.
   - Verify cookie/SameSite behavior: either serve frontend + `/api/v1/*` proxy on one HTTPS Vercel origin with `COOKIE_SAMESITE=lax`, or if calling cross-site `https://api.<domain>` directly with credentials, set `COOKIE_SAMESITE=none` + `COOKIE_SECURE=true` and add both frontend origins to `FRONTEND_ORIGINS`.

---

## 10. Redis, BullMQ Outbox Worker & Socket.IO Notes

- First release: `SMS_ENABLED=false`, `REDIS_URL=` (empty), `OUTBOX_ENABLED=false`, `SOCKET_ENABLED=false`.
  This profile was exercised by the existing Chromium run and the final ten-session PostgreSQL test;
  financial writes and private in-app notification persistence work without Redis/SMS.
- `InfrastructureModule.forRoot()` activates BullMQ (`outbox` queue) and Socket.IO (`RealtimeGateway`) **only** when `REDIS_URL` is non-empty.
- When `REDIS_URL` is empty, the core REST API boots normally; `/api/v1/health/ready` reports `redis: { optional: true, enabled: false, connected: false, status: "disabled" }` and still returns HTTP `200`.
- When `REDIS_URL` is configured:
  - `OutboxService` runs a `@Cron('* * * * *')` sweep recovering stale `PROCESSING` rows older than 5 minutes (`STALE_PROCESSING_AGE_MS`) up to `MAX_OUTBOX_ATTEMPTS = 5`, then claiming `PENDING` rows with `FOR UPDATE SKIP LOCKED`.
  - Ensure only authorized SMS credentials (`SMS_ENABLED=true`) are supplied if SMS dispatch is enabled; keep Redis on private network / localhost / TLS (`rediss://`) with ACL password.

---

## 11. Post-Deploy Smoke Verification

Execute immediately after bringing backend + frontend online:

1. **Liveness & Readiness**:
   - `GET /api/v1/health/live` → `200 { status: "ok" }`
   - `GET /api/v1/health/ready` → `200 { status: "ok", database: "up", migrations: { status: "up", unfinishedCount: 0, pendingCount: 0 } }`
2. **Swagger check**: Confirm `/api/docs` returns `404` when `SWAGGER_ENABLED=false`.
3. **Cookie & Auth check**:
   - Sign in as Owner via browser (`/login`), verify zero JWTs in `localStorage`/`sessionStorage`, verify HttpOnly refresh cookie flags (`HttpOnly`, `Secure`, `SameSite`).
   - Hard-reload page (`F5`) → session restores via `/api/v1/auth/refresh` (`200`).
4. **Core Workflow & Financial Canary**:
   - Verify 7-item single-owner sidebar renders cleanly, create or inspect a test parent/child, verify `api.workflow.enabled` banners do **not** show unavailable warnings.
   - Verify top-up (`POST /api/v1/payments/top-up`) and attendance `PRESENT` → `ABSENT` → `PRESENT` or read balance consistency.
   - Sign in as a test parent and confirm parent portal isolation (returns `403` on `/api/v1/activity-logs` and foreign resources).
5. **Re-run Data Integrity Audit**: confirm zero unexpected regressions (`npx ts-node src/database/data-integrity.audit.ts`).

---

## 12. Rollback Policy (Forward-Fix Only)

- **DO NOT** run destructive rollbacks (`DROP TABLE`, `DROP COLUMN`, `DELETE`, `TRUNCATE`, or `prisma migrate reset`) against production data. Ledger (`Transaction`), receipt (`Payment`), and `IdempotencyOperation` tables are strictly append-only financial audit history.
- **`IdempotencyOperation` Retention**: Never prune rows for `RECORD_PAYMENT`, `REFUND`, `SESSION_CHARGE`, `REVERSE_CHARGE`, `COMMIT_ATTENDANCE`, or `TOP_UP`; ledger foreign keys (`idempotencyOperationId`) and idempotent replay safety depend on preserving them.
- If a post-deploy defect occurs:
  1. Immediately disable external writes via maintenance page / upstream toggle.
  2. Restore from pre-deploy `pg_dump` **only** if a catastrophic data corruption occurred before any legitimate post-deploy financial writes were committed; otherwise keep the live DB intact.
  3. Ship an application hotfix or an **additive/corrective forward migration** (`npx prisma migrate deploy`) verified first against a staging snapshot, followed by `data-integrity.audit.ts`.

Dependency security remains a separate release gate: see [release-security.md](./release-security.md).
No production connection, migration, backfill apply, restore, push or deploy was performed during final acceptance.
