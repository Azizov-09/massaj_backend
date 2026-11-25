# P4 Service Assignments & Appointments Architecture

## Configuration
- `MAX_ASSIGNMENT_SESSIONS` (integer `1..365`, default `100`): Maximum number of sessions allowed when creating a `ServiceAssignment` via `POST /api/v1/service-assignments` or cumulative sessions after extending via `POST /api/v1/service-assignments/:id/extend`. Configured in `src/config/configuration.ts` (`assignment.maxSessions`) and validated by `src/config/env.validation.ts`.

## Calendar & Timezone Semantics
- Clinic timezone defaults to `Asia/Tashkent` (`CenterSettings.timezone`).
- Reservation dates (`startDate`, `date`, `from`/`to` YYYY-MM-DD) undergo strict calendar validation (impossible dates such as `2026-02-31` are rejected with `400 INVALID_DATE`).
- `ServiceAssignment.workingDays` uses JavaScript `0..6` weekday numbering (`0 = Sunday .. 6 = Saturday`), disallowing empty arrays and duplicate days.

## Idempotency & Concurrency Guarantees
- Mutating endpoints (`POST /service-assignments`, `POST /service-assignments/:id/extend`, `POST /appointments`) persist canonical request hashes in `IdempotencyOperation (scope, operationType, clientKey)` atomically within `Serializable` transactions.
- Authorization and active user/specialist state are re-verified on every retry before replaying any stored response.
- Same `clientKey` + different normalized payload returns `409 IDEMPOTENCY_KEY_CONFLICT`.
- Timed bookings acquire canonical sorted `pg_advisory_xact_lock` locks (`assignment -> child -> reschedule -> specialist`) inside `Serializable` transactions, reinforced by PostgreSQL partial unique indexes (`Appointment_specialistId_startAt_active_key`, `Appointment_childId_startAt_active_key`, `Appointment_rescheduledFromId_active_key`).
- P4 performs zero wallet charges, zero payments, and zero `completedSessions` increments (deferred to P5).
