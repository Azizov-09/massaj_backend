# Backend final regression — 2026-12-13

Continuation on final-backend; earlier edits preserved. No agents, frontend changes, VPS access, production database operations or automatic deployment. Snapshot: D:/MASSAJ-CRM/FINAL-BACKEND-RESUME-2026-12-13 (private, outside Git).

**Local regression: PASS — 463/463, FAIL 0, BLOCKED 0. Production release: CONDITIONAL, operator deployment and recovery validation remain unexecuted.** Test counts exclude reruns, setup/migration commands and individual assertions within scenario tests. The machine-readable evidence is [backend-regression-results-2026-12-13.json](backend-regression-results-2026-12-13.json). Commit SHA and push status are supplied in the final handoff after committing this report.

## Unique test cases

| Suite / area | Total | PASS | FAIL | BLOCKED |
| --- | ---: | ---: | ---: | ---: |
| Unit | 325 | 325 | 0 | 0 |
| Full family business / admin concurrency | 2 | 2 | 0 | 0 |
| DB constraints / integrity | 16 | 16 | 0 | 0 |
| Assignments / appointments | 4 | 4 | 0 | 0 |
| Attendance / finance | 10 | 10 | 0 | 0 |
| Reports / portals / pagination | 6 | 6 | 0 | 0 |
| Security / auth / IDOR / outbox | 9 | 9 | 0 | 0 |
| UTC / session boundaries | 2 | 2 | 0 | 0 |
| PostgreSQL financial races / rollback | 22 | 22 | 0 | 0 |
| E2E | 43 | 43 | 0 | 0 |
| Legacy migration upgrade / preservation | 19 | 19 | 0 | 0 |
| Deployment failure / rollback gates | 5 | 5 | 0 | 0 |
| Total | 463 | 463 | 0 | 0 |

## Unit tests by module

Cross-module real-PostgreSQL scenarios appear separately above and are never counted twice.

| Module | Tests | PASS | FAIL | BLOCKED |
| --- | ---: | ---: | ---: | ---: |
| admins | 7 | 7 | 0 | 0 |
| appointments | 54 | 54 | 0 | 0 |
| auth | 25 | 25 | 0 | 0 |
| clinical | 18 | 18 | 0 | 0 |
| common / controllers | 21 | 21 | 0 | 0 |
| common / filters | 6 | 6 | 0 | 0 |
| common / guards | 4 | 4 | 0 | 0 |
| common / idempotency | 4 | 4 | 0 | 0 |
| common / openapi | 3 | 3 | 0 | 0 |
| common / services | 13 | 13 | 0 | 0 |
| common / time | 6 | 6 | 0 | 0 |
| common / utils | 33 | 33 | 0 | 0 |
| finance | 19 | 19 | 0 | 0 |
| health | 4 | 4 | 0 | 0 |
| notifications | 11 | 11 | 0 | 0 |
| platform | 3 | 3 | 0 | 0 |
| portals | 6 | 6 | 0 | 0 |
| profiles | 8 | 8 | 0 | 0 |
| reporting | 7 | 7 | 0 | 0 |
| service-assignments | 5 | 5 | 0 | 0 |
| src/config | 10 | 10 | 0 | 0 |
| src/database | 31 | 31 | 0 | 0 |
| src/infrastructure | 21 | 21 | 0 | 0 |
| children | 6 | 6 | 0 | 0 |

## Findings fixed

1. **Migration harness timeout / wrong schema.** The old preclinical run lasted 3,761,206 ms despite a 180,000 ms test budget; a subsequent fixture run reached public.Transaction and failed 23514. Explicit URL search_path options now propagate to child tools, a current_schema identity assertion runs before seeding, SQL lock/statement/query timeouts bound waits, and asynchronous subprocesses have a 90-second limit with Windows descendant termination. The test budget was not increased. All 19 legacy finance/goals/preclinical/invalid-phone cases pass in PostgreSQL 16 (72 seconds for the complete migration suite). Original 18 migration SQL files and Prisma schema remain unchanged.
2. **Dependency security.** Earlier online report: 1 critical, 3 high, 20 moderate (24 affected package entries, not necessarily 24 independent CVEs). Patched cross-spawn, engine.io/ws (including inherited socket.io-adapter risk), terser, glob and minimatch while retaining Prisma's existing effect/deepmerge-ts overrides. Final full and runtime public-registry online audits: 0 vulnerabilities; dependency tree valid. No audit ignore, force upgrade or validation removal.
3. **Missing Swagger wire contracts and error statuses.** All 114 operations now have success/retired status metadata and generated response definitions. Public refresh 403 and oversized-request 413 are documented. Nullable scalar requests and numeric pagination are corrected in documentation; HTTP payloads and routes are unchanged.
4. **Prisma mapped fields omitted from Swagger.** Properties without AST declarations were silently skipped. Resolve the instantiated containing type instead. A regression test fails against the original generated file, then passes with 212 component schemas and no unresolved fields.
5. **Swagger validator ESM/CJS incompatibility.** The real SwaggerParser runs in a native Node subprocess, outside Jest's CJS VM. Document/schema/reference validation is retained.
6. **Concurrent last-owner protection response.** Admin updates/status transitions now use the existing bounded Serializable retry utility. On conflict the last-owner check runs again; exactly one simultaneous cross-disable succeeds, one returns 403, and one active SUPER_ADMIN survives. Two focused unit cases failed before the fix. The former exact [200,403] expectation was restored instead of accepting 409.

No outstanding reproducible application bug was found by the completed suites. These six groups include test/tooling and documentation defects; they are not presented as six separate financial calculation bugs. The business debt formula is preserved: ledger net = non-expense IN minus OUT, balance=max(net,0), debt=max(-net,0). Reservation creates no charge; PRESENT charges the assignment snapshot price; ABSENT does not consume a session.

## Financial reconciliation (UZS)

The following 13 checkpoints belong to one full business-flow case, not 13 extra tests. Each compares API balance/debt, family wallet, non-expense ledger, debtor inclusion, both children, parent portal, analytics and financial report.

| Scenario | Expected net | Actual net | Debt | Balance | Result |
| --- | ---: | ---: | ---: | ---: | --- |
| Course reservation creates no debt | 0 | 0 | 0 | 0 | PASS |
| No payment: first PRESENT charge | -50000 | -50000 | 50000 | 0 | PASS |
| Sibling ABSENT: no charge | -50000 | -50000 | 50000 | 0 | PASS |
| Partial payment | -30000 | -30000 | 30000 | 0 | PASS |
| Full payment closes debt | 0 | 0 | 0 | 0 | PASS |
| Overpayment becomes family balance | 70000 | 70000 | 0 | 70000 | PASS |
| Sibling PRESENT uses shared wallet | 20000 | 20000 | 0 | 20000 | PASS |
| New service on existing family balance creates debt | -30000 | -30000 | 30000 | 0 | PASS |
| Concurrent partial payments close debt exactly once | 0 | 0 | 0 | 0 | PASS |
| Concurrent duplicate deposit creates one payment | 10000 | 10000 | 0 | 10000 | PASS |
| Refund reopens debt without deleting original receipt | -10000 | -10000 | 10000 | 0 | PASS |
| PRESENT to ABSENT reverses charge | 40000 | 40000 | 0 | 40000 | PASS |
| ABSENT to PRESENT charges once | -10000 | -10000 | 10000 | 0 | PASS |

P9's 22 additional PostgreSQL cases cover independent concurrent connections, duplicate idempotency keys, refund limits, assignment price snapshots, free services, session capacity, cancellation/attendance races, rollback of nine tables after injected failure, and clean read-only integrity checks. Archiving retains receipts and ledger and revokes the parent's session. P6 checks exact reporting windows, expenses exclusion, shared report predicates, and pagination over 101+ rows. The clean business fixture has 0 failed integrity checks; anomaly fixtures must be detected rather than passed as clean.

## Swagger evidence

114 operations and 212 schemas validated structurally with SwaggerParser. Real requests exercised 114/114 operations across 300 distinct method/route/status contracts, with **0 mismatches**. 69/114 operations had successful 2xx responses checked; the rest of the observed operations were exercised through error/permission paths. This is not 100% successful-response-variant coverage. Type/enumeration/nullability checks use serialized JSON; date/UUID format checking is not enabled in the HTTP observer. Shared error validators are cached, preserving the original 5-second RBAC-matrix test budget.

## Final checks

Typecheck, ESLint (zero warnings), production build, Prisma validate, generated-contract freshness, full online npm audit, runtime online npm audit, npm dependency tree and Git whitespace check: PASS. No formatter configuration exists; no project-wide formatting rewrite was introduced. Unit-only Istanbul coverage: lines 70.42%, statements 68.95%, branches 58.95%, functions 52.5%. Coverage is not claimed for all business functions.

Reproduce on a local machine with PostgreSQL 16 binaries:

```powershell
$env:MASSAJ_PG_BIN='C:/Program Files/PostgreSQL/16/bin'
npm run test:regression
npm run typecheck
npm run lint
npm run build
npm run prisma:validate
npm run openapi:check
npm audit --offline=false --registry=https://registry.npmjs.org
npm audit --omit=dev --offline=false --registry=https://registry.npmjs.org
```

The harness owns a fresh authenticated loopback cluster and never reads .env for connection credentials. It checks server version 16 and data_directory ownership before database replacement, resets only its own test DB between suites, records evidence under ignored .local-backups, and stops its cluster. Installed test binaries: [EDB PostgreSQL binaries](https://www.enterprisedb.com/download-postgresql-binaries), PostgreSQL 16.16; downloaded archive SHA-256 0e826c1a89861d42ebd2cbbb39a98a6ee500e5a4777851b28649351813a9dd96 (matched vendor checksum).

## Operator deployment and rollback

Use [scripts/deploy-backend-safe.sh](../scripts/deploy-backend-safe.sh) with the full reviewed commit SHA, as the same OS user who owns the existing PM2 daemon. The one-copy launcher is supplied in the final handoff. Script requires Node 24+, PostgreSQL server/client 16, an existing backend .env, one identified online backend, clean tracked source and the reviewed origin/final-backend SHA. If multiple backends are online, specify MASSAJ_PM2_NAME. It does not rewrite the active checkout.

It prepares an isolated release, locked npm install, typecheck/build/schema validation and online security gate before stopping the backend. During an operator maintenance window, pause all external writers too; a remaining-client check refuses to migrate otherwise. It creates a custom-format DB backup, streaming SHA-256 checksum and archive manifest, rehearses migration preflight, applies the guarded migrations, runs read-only integrity checks, restarts PM2 with the new path, verifies local readiness/migration parity, and saves PM2 state. Private backup/config/log files remain outside Git.

Generated backup-directory rollback.sh restores the prior PM2 configuration automatically when schema history is unchanged. A changed migration history keeps writers stopped; the script refuses automatic destructive DB restore. For DB rollback, create a separate empty recovery database and restore before.dump with pg_restore --exit-on-error --single-transaction --no-owner --no-privileges, using PG environment variables for that recovery target. Then supply its URL as MASSAJ_ROLLBACK_DATABASE_URL to rollback.sh; it verifies the backup checksum, recovered migration history, restarts the previous code against that separate database, and checks health. Review/reconcile any writes after the backup before database recovery. No original production database is automatically overwritten.

Five isolated orchestration tests cover success and build/backup/migration/health failures; Bash, embedded Node and generated rollback syntax pass. A backup archive listing is not a restore rehearsal. Actual VPS resources, PM2/Nginx/TLS, backup restoration, Redis/SMS delivery and production health remain unexecuted by instruction. These are release gates, not hidden passing tests.
