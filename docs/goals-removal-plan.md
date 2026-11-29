# Legacy Goals preservation and migration recovery

## Current state

Runtime Goals controllers, DTOs, service methods, portal queries, seed creation
and Prisma model/relations remain removed. Historical clinical rows are retained
in the database and are not reintroduced as an application feature.

The unchanged `20261018091000_remove_goals` guard raises **SQLSTATE P0001** while
Goal rows remain. Prisma 6 may subsequently expose only **25P02 / current
transaction is aborted**, hiding the first exception. A populated legacy fixture
reproduces `Goals removal blocked: 50 Goal rows remain`. The earlier e658af5
17-migration fixture had an empty Goal table; that coverage gap is corrected.

## Data-preserving migration

New migration `20261018090500_preserve_legacy_goals` runs after finance restoration
and before the original Goals migration. For the production public schema it
moves `Goal` and `GoalStatus` to **public_legacy_goals** using
[`ALTER TABLE SET SCHEMA`](https://www.postgresql.org/docs/18/sql-altertable.html)
and [`ALTER TYPE SET SCHEMA`](https://www.postgresql.org/docs/18/sql-altertype.html).
The existing table, rows, IDs, timestamps, enum labels, defaults, indexes,
constraints and foreign keys survive. No copying/recreating clinical records,
DELETE, TRUNCATE, CASCADE, reset or constraint disabling is used.

The archive name is `<active_schema>_legacy_goals`, isolating test schemas too.
The operation is transactional and idempotent; name collisions stop it without
merging or overwriting. Existing fully migrated databases without Goal do not
need data invented or restored. Full pg_dump backups include the archive schema.

The old removal migration then runs unchanged against the retired public names.
It is never marked as applied to skip its SQL. The earlier 17 migration files
and Prisma schema remain byte-for-byte unchanged.

## Recovery and complete-chain verification

The existing guarded recovery runner now accepts the known failed finance OR
Goals migration. It dry-runs preservation and the original failed SQL, verifies
Goal count/content fingerprints, and rolls back the preflight before resolving
only that failed record as rolled back. Normal `migrate deploy` executes all
pending migrations. Any later failure is replayed inside a rolled-back diagnostic
transaction to report its first SQLSTATE/message rather than only 25P02. Unknown
history and ambiguous identity data are not automatically repaired or skipped.

Regression coverage now includes 50 Goals, 52 assessments, 52 progress entries,
52 legacy attendance rows (including LATE/NO_SHOW), employees and 52 payment
receipts. All **18 migrations** are rehearsed through real Prisma CLI from failed
finance, failed Goals and pre-clinical-date legacy states. Full clinical and
financial fingerprints agree; archive object OIDs and FK enforcement are tested.
An intentionally invalid legacy phone remains unchanged and reports the later
phone-identity guard's original P0001. No identity is guessed to force migration.

## VPS execution

Use the one-copy command in [legacy-payment-migration-fix.md](./legacy-payment-migration-fix.md).
It takes a fresh private backup, restores into a new rehearsal database and
requires the complete chain plus financial AND Goal fingerprints to pass before
production migration. The previously failed rehearsal database is retained.
Nginx, SSL and domain settings are not changed. The coding agent does not connect
to the production or VPS rehearsal database.

There is no automatic destructive rollback. Never clear clinical Goals to make
this migration pass, and never use the development reset workflow on production.
Recovery uses the retained full backup and verified archive, not guessed records.
