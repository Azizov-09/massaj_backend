# Legacy PAYMENT migration recovery

Target: `final-backend`, production starting commit `0a64b6f`.
Reported backup: 52 PAYMENT ledger rows, 50 missing paymentId links, zero missing
parents/children or wrong directions. These counts alone do not prove a mapping.
The operator command validates the actual backup and refuses ambiguous data.

## Goals follow-up after e658af5

The VPS rehearsal passed payment reconciliation and finance restoration, then
stopped at the original remove_goals guard. The first SQL error is P0001 when
legacy Goal rows remain; Prisma's subsequent aborted-transaction message masks
it. The earlier 17-migration test had no Goal records. Current populated legacy
coverage corrects that gap and verifies the complete **18-migration chain**.

`20261018090500_preserve_legacy_goals` preserves the original Goal table and its
status enum under `public_legacy_goals` before the unchanged removal migration.
No clinical rows are cleared. The runner recovers both known failed states and
verifies Goal hashes before/after; VPS backup/rehearsal fingerprints now include
these retained clinical rows too. See [Goals preservation](./goals-removal-plan.md).
The named failed rehearsal `massaj_rehearsal_20261129160000_983633` is left intact;
the command creates a fresh clone from a new production backup.

All following phone-identity, P3a, P4, P5 and P6 migrations run through real Prisma
CLI with non-empty assessments/progress/attendance/employees. Later guard errors
are surfaced as `FIRST_SQL_ERROR` with the original SQLSTATE; identities are not
invented and migrations are not skipped. This is local synthetic legacy coverage;
the actual VPS backup must still pass the command's full rehearsal gate.

Current follow-up verification: **19/19 PostgreSQL regression tests**, all
**318/318 unit tests across 38 suites**, typecheck, lint, Prisma validation,
Node/Bash syntax and the **384 MB heap production build PASS**. The first
typecheck attempt exhausted a 384 MB heap; it passed
at 1024 MB without source, assertion or timeout changes. The VPS wrapper builds
successfully at its unchanged 384 MB limit and does not run the test compiler.
All 17 existing migration SQL files, schema, package manifests/lockfile and the
private environment match their starting checksums. The user's frontend diff is
untouched. Current evidence is outside Git at
`D:/MASSAJ-CRM/FINAL-GOALS-MIGRATION-FIX-2026-11-29/`.

## Mapping and preservation

The initial schema has separate Payment receipts and Transaction ledger rows.
`20261010173000` added nullable paymentId without a backfill; `20261018090000`
then enforced the non-null PAYMENT shape and one PAYMENT per receipt.
Historical `7d0eee8` / `0796f3e` seeders created receipts and ledger rows separately
without either idempotency key. The old recordPayment writer instead used
`payment:<Payment.idempotencyKey>`, falling back to `payment:<Payment.id>`.

New migration `20261018085000_link_legacy_payment_transactions` runs between the
clinical-date migration and the unchanged failing migration. It only fills NULL
Transaction.paymentId with an existing Payment.id when parentId, childId and
amount agree and direction is IN. It uses an exact historical key when present;
otherwise BOTH keys must be NULL and the factual tuple must occur exactly once
in each complete set. Existing linked rows participate in uniqueness checks.
No timestamp proximity, row order, description similarity, invented UUID,
receipt/ledger creation, amount change or deletion is used. Every receipt must
have exactly one agreeing PAYMENT. Any mismatch aborts the entire transaction.
Payment and Transaction writes are locked during the operation.

All 16 prior migration files and schema.prisma are unchanged. A database that
already applied later migrations gets the additional idempotent migration;
fresh/legacy chains apply it before the original CHECK. It never removes or
marks the finance constraint as applied without executing its original SQL.

## Failed migration recovery and backfill order

Prisma refuses pending migrations while a failed history record exists.
`scripts/deploy-legacy-payment-fix.cjs` therefore checks the exact failed name and
that its transactional Appointment/type/column/index changes left no remnants.
Prisma 6 can leave logs NULL and print only "current transaction is aborted".
The runner dry-runs BOTH the repair and the entire unchanged failed migration in
a transaction that is rolled back before it can use `migrate resolve --rolled-back`.
It then executes `migrate deploy`, including the new data migration and the
original finance constraint. Unknown failures or partial DDL remain BLOCKED.
See [Prisma recovery guidance](https://www.prisma.io/docs/orm/v6/prisma-migrate/workflows/patching-and-hotfixing).

Order: payment FK reconciliation -> original finance CHECK -> remaining schema
migrations -> normal reviewed P3b backfill dry-runs/reconciliation. Existing
wallet-opening and billing-state CLIs are not bypassed or automatically applied
by this narrow repair. Their production guards remain unchanged. Legacy ledger
balance/debt calculations remain the source of truth; no wallet or billing-state
rewrite is part of this fix.

## Initial e658af5 verification (superseded by populated Goals coverage above)

- Local PostgreSQL only: p3b_tester@127.0.0.1:5432/massaj_p3b_test, unique schemas.
- Actual original DDL reproduces 23514 / Transaction_payment_shape_check.
- 52 synthetic receipts/ledger rows reproduce the reported shape; 50 links are
  recovered, the original CHECK and unique index both enforce invalid writes.
- Before/after receipt, immutable ledger and per-parent net fingerprints agree.
  Ambiguity, conflicting keys, receipt reuse and inconsistent existing links fail
  without partial writes or migration-history recovery.
- Actual Prisma CLI rehearsal covers failed-history recovery and all 17 migrations,
  dry-run rollback and repeat application. Existing public test data is unchanged.
- **13/13 PostgreSQL regressions, 318/318 unit tests, typecheck, lint, Prisma
  validate and the 384 MB heap build PASS**. Bash/Node syntax checks PASS.
  The first sandboxed unit run hit EPERM in the unchanged Prisma child-process
  test; the complete rerun with subprocess permission passed all 318 assertions.
- No production connection or deployment is performed by the coding agent.
- npm 11.19.0 lock synchronization adds missing root @emnapi optional peer entries
  and normalizes peer metadata. Existing package versions and Prisma security
  overrides remain unchanged. A clean Linux x64 `npm ci --ignore-scripts` passed;
  postinstall/runtime generation is separately covered by build/Prisma checks.
  npm deprecation warnings for existing tooling remain in the evidence log.

Acceptance logs are outside Git at `D:/MASSAJ-CRM/FINAL-MIGRATION-FIX-2026-11-29/`.

## One-copy VPS command (root, Ubuntu 24.04)

```bash
cd /var/www/massaj_backend_next && test "$(git branch --show-current)" = final-backend && git pull --ff-only origin final-backend && bash scripts/deploy-vps-migration-fix.sh
```

Requires the prepared private .env, PostgreSQL client binaries and PM2. It stops
the old/new named writers, takes a fresh private custom-format backup plus SHA256,
restores it into a new retained rehearsal database owned by the app role, and
verifies financial fingerprints before and after the full migration rehearsal.
Only after REHEARSAL_PASS can it migrate child_rehab_crm. It rechecks financial
fingerprints, starts massaj-backend-next and checks live/ready health endpoints.
The 384 MB Node heap limit accommodates the stated 512 MB RAM + 2 GB swap server.

For this local-only stage, the new process binds **127.0.0.1:13000**. Port 3000 and
Nginx/HTTPS configuration are not repointed; the old writer remains stopped after
a successful cutover. This intentionally leaves public traffic in maintenance.
HOST is now a validated optional listen-address setting; its normal default
remains 0.0.0.0 and the normal PORT default remains 3000. No private .env is edited.
On rehearsal failure the previous processes are restarted with production DB
unchanged. After production migration begins, failure keeps writers stopped;
there is no automatic destructive rollback. Backups and rehearsal DBs are retained.
