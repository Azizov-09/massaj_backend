# P9a.1.1 PostgreSQL Verification & Lock Strategy Record

Date: 2026-11-27  
Branch: `p9a1-db-verification` (from `p9a1-financial-integrity` @ `4a64a35`)

## 1. Canonical Advisory Lock Hierarchy (Global Deadlock-Free Total Order)

All transactional writers inside `src/modules/` acquire PostgreSQL transaction-scoped advisory locks (`pg_advisory_xact_lock(hashtextextended(key, 0))`) via `acquireCanonicalAdvisoryLocks` in strict ascending codepoint order (`'1_' < '2_' < '3_' < '4_' < '5_'`):

| Rank | Canonical Key Helper (`src/common/idempotency/idempotency.util.ts`) | Namespace Format |
|---:|---|---|
| 1 | `walletLockKey(parentId)` | `1_wallet:<parentId>` |
| 2 | `assignmentLockKey(assignmentId)` | `2_assignment:<assignmentId>` |
| 3 | `appointmentLockKey(appointmentId)` | `3_appointment:<appointmentId>` |
| 4 | `childLockKey(childId)` | `4_child:<childId>` |
| 5 | `specialistLockKey(specialistId)` | `5_specialist:<specialistId>` |

### Financial & Scheduling Writers Alignment

- **`AttendanceCommitService.commit`**: `Serializable` + `[1_wallet, 2_assignment, 3_appointment]`
- **`AppointmentsService.updateStatus`**: `Serializable` + `[3_appointment]` before read + conditional `updateMany`
- **`AppointmentsService.create`**: `Serializable` + `[2_assignment, (3_appointment if rescheduledFrom), 4_child]` -> `[5_specialist]`
- **`ServiceAssignmentsService.create`**: `Serializable` + `[4_child, 5_specialist]`
- **`ServiceAssignmentsService.extend`**: `Serializable` + `[2_assignment]` -> `[4_child, 5_specialist]`
- **`FinanceService.topUpWallet` / `refund`**: `Serializable` + `[1_wallet]`

Prior namespace drift (`assignment:*`, `reschedule:*`, `child:*`, `specialist:*`) in `AppointmentsService.create` and `ServiceAssignmentsService` was unified onto the canonical helpers so reschedule, capacity, status transition, and attendance commits serialize cleanly on identical lock keys without lock inversion.

## 2. Non-Destructive PostgreSQL Integration Harness

- Runner: `scripts/run-p9a1-pg-verify.ts` (enforces `assertP3bIntegrationDatabaseUrl`, `p3b_tester@127.0.0.1:5432/massaj_p3b_test`, Redis disabled)
- Jest Config: `test/jest.p9a1-pg.config.cjs`
- Suite: `test/p9a1-financial-verification.pg-verify.ts` (E1–E20 across dual independent `PrismaService` connections)
- Policy: Zero `DELETE`, `DROP`, `TRUNCATE`, or `deleteMany`. Every run creates unique `runId`-scoped synthetic fixtures, uses two independent PostgreSQL backends for parallel lock/race verification, and verifies pre-existing records remain untouched.

## 3. Backfill Dry-Run Classification (`scripts/backfill-billing-state.ts`)

Dry-run scanning covers both charge-bearing appointments AND `COMPLETED` / `PRESENT` / `LATE` appointments missing `AppointmentBillingState`:

- **`creates`**: Single unambiguous unreversed outgoing `SESSION_CHARGE` -> `CHARGED`
- **`blocked`**: Malformed ledger, duplicate active charges, orphaned/duplicate reversals, or `CANCELLED` + active charge
- **`reviewRequired`** (never auto-charged, never auto-inferred as `FREE`):
  - `PRESENT_NO_BILLING_STATE_NO_CHARGE`
  - `COMPLETED_WITHOUT_ATTENDANCE_NO_CHARGE`
  - `LEGACY_ZERO_PRICE_UNVERIFIED`

## 4. Remaining Release Gates

1. Existing `test/*.integration-spec.ts` suites (P3b–P7, 47 tests) remain blocked under the no-`deleteMany` policy unless explicitly authorized on isolated test DBs or migrated to non-destructive harnesses.
2. Frontend `FIN-005` (`MASSAJ-FRONTEND` pending-operation version/retry UX and `BILLING_STATE_MISSING` / `BILLING_STATE_INCONSISTENT` handling) requires a coordinated frontend hotfix on `p8-frontend-adapter`.
3. P9a.2 security hotfix & remediation policy for any pre-deployment `COMPLETED` / missing-`AppointmentBillingState` rows.
