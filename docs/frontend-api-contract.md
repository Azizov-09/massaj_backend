# Massaj CRM Backend Contract

Status: finalization contract for the current backend worktree.

Base URL: `/api/v1`. Protected endpoints require `Authorization: Bearer <accessToken>`. Monetary values are positive whole UZS integers; clients must not multiply or divide them by 100.

## 1. Create payment

`POST /payments` — roles: `SUPER_ADMIN`, `ADMIN`.

```json
{
  "parentId": "parent-profile-uuid",
  "childId": "child-uuid",
  "amount": 150000,
  "method": "CASH",
  "note": "Optional operator note",
  "paidAt": "2026-10-17T10:00:00.000Z",
  "idempotencyKey": "client-generated-unique-key"
}
```

`parentId` should be the Parent profile UUID. A User UUID is temporarily resolved for backward compatibility. `amount` must be an integer from 1 through 2,000,000,000. `idempotencyKey` is required, 8–255 characters, and must be reused only when retrying the identical logical request.

## 2. Payment success

Status `201`. The response is the committed Payment row; success is never returned before the Payment, ledger transaction, notification, and audit log transaction commits.

```json
{
  "id": "payment-uuid",
  "parentId": "parent-profile-uuid",
  "childId": "child-uuid",
  "amount": 150000,
  "method": "CASH",
  "note": "Optional operator note",
  "idempotencyKey": "client-generated-unique-key",
  "paidAt": "2026-10-17T10:00:00.000Z",
  "createdAt": "2026-10-17T10:00:01.000Z"
}
```

An identical retry returns the existing payment. Reusing the same key for a different parent, child, amount, or method returns `409`.

## 3. Validation error

```json
{
  "statusCode": 400,
  "timestamp": "2026-10-17T10:00:00.000Z",
  "path": "/api/v1/payments",
  "message": ["childId must be a UUID"],
  "error": "Bad Request"
}
```

Validation failures, future payment dates, and invalid parent-child relations are final until the request is corrected. Do not show a success toast for any non-2xx response.

Failed payment requests are not persisted as Payment rows. The database transaction rolls back the Payment, ledger row, notification, and audit log together, so failed requests never change balance and never create a success notification.

## 4. Debtor payment

Debtor payment uses the same `POST /payments` request. Obtain `parentId` and `childId` from `GET /debtors`; do not derive either identifier from a display name. Partial and full payments use the real amount received. The ledger calculates the remaining balance/debt atomically.

`GET /debtors` — roles: `SUPER_ADMIN`, `ADMIN`. The response is an array ordered by highest debt first:

```json
[
  {
    "parentId": "parent-profile-uuid",
    "debt": 400000,
    "parent": { "id": "parent-profile-uuid", "user": { "fullName": "Ali Valiyev", "phone": "+998901234567" } },
    "children": [
      { "id": "child-uuid", "firstName": "Umar", "lastName": "Valiyev", "fullName": "Umar Valiyev", "debt": 400000 }
    ]
  }
]
```

## 5. Assessment list and detail

- `GET /assessments?page=1&limit=50&childId=<uuid>&specialistId=<uuid>&from=<ISO>&to=<ISO>`
- `GET /assessments/:id`

```json
{
  "id": "assessment-uuid",
  "childId": "child-uuid",
  "specialistId": "specialist-uuid",
  "assessmentDate": "2026-10-15T09:00:00.000Z",
  "child": { "id": "child-uuid", "firstName": "Umar", "lastName": "Karimov", "fullName": "Umar Karimov" },
  "specialist": { "id": "specialist-uuid", "fullName": "Nilufar Ahmedova", "user": { "fullName": "Nilufar Ahmedova" } }
}
```

List responses wrap records in `{ "items": [], "meta": { "page": 1, "limit": 50, "total": 0, "totalPages": 0 } }`. Access is restricted to administrators, the assigned specialist, or a linked parent.

## 6. Progress list and detail

- `GET /progress?page=1&limit=50&childId=<uuid>&specialistId=<uuid>&from=<ISO>&to=<ISO>`
- `GET /progress/:id`

The relation shape matches assessments, with `progressDate` sourced from `occurredAt`. `specialist` is the treating specialist; `recordedBy` identifies the user who created the record and may be `null` for historical rows. Creating or updating a progress record with a future `occurredAt` returns `400`. Progress records are clinical events and intentionally do not require an appointment identifier.

## 7. Appointment calendar

- `POST /appointments` — roles: `SUPER_ADMIN`, `ADMIN`
- `GET /appointments?page=1&limit=50&childId=<uuid>&specialistId=<uuid>&status=<status>&from=<ISO>&to=<ISO>`
- `GET /appointments/:id`
- `PATCH /appointments/:id`
- `PATCH /appointments/:id/status`

Course appointments use the same non-empty `courseKey` plus unique `sequenceNumber` values. The backend calculates `endAt` from the selected Service duration and rejects overlapping child or specialist appointments.

## 8. Payment list and detail

- `GET /payments` — roles: `SUPER_ADMIN`, `ADMIN`
- `GET /payments/:id` — roles: `SUPER_ADMIN`, `ADMIN`

```json
{
  "id": "payment-uuid",
  "payer": { "id": "parent-profile-uuid", "fullName": "Ali Valiyev", "phone": "+998901234567" },
  "child": { "id": "child-uuid", "firstName": "Umar", "lastName": "Valiyev", "fullName": "Umar Valiyev" },
  "amount": 150000,
  "method": "CASH",
  "paidAt": "2026-10-17T10:00:00.000Z"
}
```

## 9. Notification

`GET /notifications?page=1&limit=50` returns `{ "items": [], "meta": { ... } }` scoped to the authenticated user. The server ignores client-supplied user identifiers.

```json
{
  "id": "notification-uuid",
  "type": "PAYMENT",
  "priority": "NORMAL",
  "title": "Payment received",
  "message": "A payment of 150,000 UZS was recorded.",
  "relatedEntity": "Payment",
  "relatedEntityId": "payment-uuid",
  "readAt": null,
  "createdAt": "2026-10-17T10:00:01.000Z"
}
```

A payment success notification is created inside the same database transaction. Realtime `notification:new` is emitted only after commit.

## 10. Refresh endpoint

`POST /auth/refresh`. Preferred transport is the `refresh_token` HttpOnly cookie with `credentials: "include"`. A body token remains supported during the coordinated migration:

```json
{ "refreshToken": "optional-legacy-token" }
```

Success returns `{ "accessToken": "..." }` and rotates the HttpOnly cookie. The refresh token is intentionally not returned in JSON. Access tokens are bound to the backing session; logout or revocation invalidates them immediately.

Frontend requests must use `credentials: "include"`. Production uses `Secure; SameSite=None`; local HTTP development uses `SameSite=Lax`. `FRONTEND_URL` and optional comma-separated `FRONTEND_ORIGINS` are the only credentialed HTTP/WebSocket origins.

## 11. Status and retry rules

| Status | Meaning | Client action |
|---|---|---|
| 400 | Invalid DTO, relation, date, or business rule | Correct input; do not retry unchanged |
| 401 | Missing, expired, invalid, or revoked session | Attempt one refresh, then return to login |
| 403 | Authenticated but insufficient role/resource ownership | Do not retry; hide/disable the action |
| 404 | Referenced resource does not exist | Refresh local data |
| 409 | Idempotency key conflict or duplicate operation | If request differs, generate a new key; otherwise fetch the existing record |
| 429 | Rate limit exceeded | Retry with exponential backoff |
| 500/503 | Unexpected or dependency failure | Keep the idempotency key and retry with bounded exponential backoff |

Breaking changes in this release are mandatory payment/refund/charge idempotency keys, cookie-only refresh responses, and session-bound access JWTs. Frontend and backend must be released together; users with pre-release access tokens will need to log in again.

## 12. Phone-only identity (breaking change)

`email` has been removed from Prisma, every create/update DTO, API selections, bootstrap configuration, and seed data. Frontend forms must not send an `email` property. Because global whitelist validation remains strict, an old payload containing `email` returns `400` with `property email should not exist`.

All account phones are stored in canonical Uzbekistan form: `+998XXXXXXXXX`. Inputs such as `90 123 45 67` are normalized before uniqueness checks. A duplicate phone returns `409`:

```json
{
  "statusCode": 409,
  "message": "Phone is already registered"
}
```

Login remains:

```http
POST /auth/login
```

```json
{ "phone": "+998901234567", "password": "StrongPassword123" }
```

There is intentionally no email recovery route. Password recovery is blocked until an OTP-backed SMS provider and one-time challenge store are approved. Frontend must not show an email recovery flow or claim that an SMS was sent. Administrators may provision a new password through the controlled account-management process; that operation must revoke all existing sessions.

## 13. Parent contract

- `POST /parents` — create User + Parent atomically.
- `GET /parents` and `GET /parents/:id` — list/detail; archived parents are excluded from the default list.
- `PATCH /parents/:id` — update `fullName`, `phone`, and/or `address`.
- `PATCH /parents/:id/status` — body `{ "status": "ACTIVE" | "INACTIVE" }`.
- `POST /parents/:id/archive` — soft delete; children, ChildParent links, payments, debt, transactions, appointments, documents, and consents remain intact.
- `DELETE /parents/:id` — compatibility alias for the same soft archive operation; it never hard-deletes.
- `POST /parents/:id/restore` — restore an archived parent to `ACTIVE`.

Create example:

```json
{
  "fullName": "Malika Aliyeva",
  "phone": "90 123 45 67",
  "password": "StrongPassword123",
  "address": "Toshkent, Chilonzor"
}
```

Every Parent status transition increments `tokenVersion`, revokes unrevoked refresh sessions, writes an ActivityLog, and returns the updated nested `user.status`. `INACTIVE` and `ARCHIVED` accounts cannot log in or use an old access/refresh token.

## 14. Specialist contract

- `POST /specialists` — create User + Specialist atomically.
- `PATCH /specialists/:id` — update profile fields plus `fullName`, `phone`, `bio`, and `workingDays`; `status` is deliberately rejected here.
- `PATCH /specialists/:id/status` — body `{ "status": "ACTIVE" | "INACTIVE" }`.
- `POST /specialists/:id/archive` — archive and revoke sessions.
- `POST /specialists/:id/restore` — restore to `ACTIVE`.

`bio` is optional. `"bio": ""` is normalized to `null`. `workingDays` is a unique integer array using ISO weekday values (`1=Monday` through `7=Sunday`); all seven values are supported and `[]` means the specialist has no bookable workday.

```json
{
  "fullName": "Dilnoza Karimova",
  "phone": "+998901112233",
  "password": "StrongPassword123",
  "specialization": "Bolalar massaji",
  "experienceYears": 8,
  "bio": "",
  "workingDays": [1, 2, 3, 4, 5, 6, 7]
}
```

Appointment create/reschedule rejects an inactive/archived specialist, an inactive/archived parent, or a date outside `workingDays`. Weekday calculation uses `CenterSettings.timezone` (default `Asia/Tashkent`).

## 15. Admin and Employee lifecycle

Admin endpoints are `SUPER_ADMIN` only:

- `POST /admins`, `GET /admins`, `GET /admins/:id`, `PATCH /admins/:id`
- `POST /admins/:id/activate`
- `POST /admins/:id/deactivate`
- `POST /admins/:id/archive`
- `POST /admins/:id/restore`

The current Super Admin cannot deactivate/archive itself, and the last active Super Admin cannot be demoted, deactivated, or archived. Security changes revoke sessions and invalidate access JWTs through `tokenVersion`.

Employee records are phone-only and expose the same explicit activate/deactivate/archive/restore operations under `/employees/:id/*`. Employee phone is unique and normalized; duplicate values return `409`.

## 16. Unified lifecycle semantics

| State/operation | Meaning | Login | Default lists | History |
|---|---|---:|---:|---:|
| `ACTIVE` | Account may use permitted features | Allowed | Included | Preserved |
| `INACTIVE` | Temporarily disabled | Denied | Included | Preserved |
| `ARCHIVED` | Soft-deleted from ordinary workflows | Denied | Excluded | Preserved |
| restore | Explicit `ARCHIVED -> ACTIVE` transition | Allowed after new login | Included | Preserved |

Archive is never a hard delete. Any future hard-delete endpoint must be separate, Super Admin-only, dependency-checked, and audited.

## 17. Appointment schedule and detail contract

`GET /appointments` returns `{ items, meta }`. `GET /appointments/:id` returns one item with the same relation shape. The frontend must read the nested fields below; it must not replace a present relation with `Noma'lum` because it expected a different key.

```json
{
  "id": "appointment-uuid",
  "childId": "child-uuid",
  "specialistId": "specialist-uuid",
  "serviceId": "service-uuid",
  "startAt": "2026-10-24T05:00:00.000Z",
  "endAt": "2026-10-24T05:45:00.000Z",
  "status": "COMPLETED",
  "notes": "Optional appointment note",
  "child": {
    "id": "child-uuid",
    "firstName": "Ali",
    "lastName": "Valiyev",
    "fullName": "Ali Valiyev"
  },
  "specialist": {
    "id": "specialist-uuid",
    "fullName": "Dilnoza Karimova",
    "user": { "fullName": "Dilnoza Karimova" }
  },
  "service": {
    "id": "service-uuid",
    "name": "Bolalar massaji",
    "durationMinutes": 45,
    "price": 150000
  },
  "attendance": null
}
```

Canonical display mappings are `child.fullName` (or `firstName + lastName`), `specialist.fullName` (the compatibility path `specialist.user.fullName` remains present), and `service.name`. `startAt` and `endAt` are ISO timestamps; render them in the center timezone. A relation-integrity failure is a server error and is never silently rewritten to `Noma'lum`.

## 18. Paginated attendance contract

Use `GET /attendance` for the global Attendance screen. Supported query fields are `childId`, `specialistId`, `appointmentId`, `status`, `from`, `to`, `page`, and `limit` (maximum 100). Admins see all accessible rows, specialists only their rows, and parents only rows for linked children.

```json
{
  "items": [
    {
      "id": "attendance-uuid",
      "status": "PRESENT",
      "date": "2026-10-24T05:45:00.000Z",
      "note": "Session completed",
      "child": {
        "id": "child-uuid",
        "firstName": "Ali",
        "lastName": "Valiyev",
        "fullName": "Ali Valiyev"
      },
      "specialist": {
        "id": "specialist-uuid",
        "fullName": "Dilnoza Karimova",
        "user": { "fullName": "Dilnoza Karimova" }
      },
      "appointment": {
        "id": "appointment-uuid",
        "startAt": "2026-10-24T05:00:00.000Z",
        "endAt": "2026-10-24T05:45:00.000Z",
        "status": "COMPLETED",
        "service": {
          "id": "service-uuid",
          "name": "Bolalar massaji",
          "durationMinutes": 45
        }
      }
    }
  ],
  "meta": { "page": 1, "limit": 50, "total": 1, "totalPages": 1 }
}
```

`GET /children/:childId/attendance`, `GET /children/:childId/assessments`, and `GET /children/:childId/progress` all enforce `AccessService.assertChildAccess`, accept `{ from?, to?, page=1, limit=50..100 }`, return `{ items, meta: { page, limit, total, totalPages } }` in stable descending order with `id` tie-breakers. `PRESENT` and `LATE` attendance set the linked appointment to `COMPLETED`; `ABSENT` and `NO_SHOW` set it to `NO_SHOW`.

## 19. Service management contract

| Operation | Method and path | Body | Success |
|---|---|---|---:|
| Update | `PATCH /services/:id` | Any of `name`, `description`, `durationMinutes`, `price` | 200 |
| Archive | `POST /services/:id/archive` | none | 200 |
| Restore | `POST /services/:id/restore` | none | 200 |

Archive changes the service status to `ARCHIVED`. Existing appointment and ledger references remain intact, but new appointments with that service return `400`. Restore changes it back to `ACTIVE`. These mutations require `ADMIN` or `SUPER_ADMIN`.

## 20. Canonical account lifecycle endpoints

Do not infer `/activate` or `/deactivate` routes for Parent and Specialist; those routes do not exist. Use the following exact contract:

| Account | Activate/deactivate | Archive | Restore |
|---|---|---|---|
| Parent | `PATCH /parents/:id/status` with `{ "status": "ACTIVE" | "INACTIVE" }` | `POST /parents/:id/archive` | `POST /parents/:id/restore` |
| Specialist | `PATCH /specialists/:id/status` with `{ "status": "ACTIVE" | "INACTIVE" }` | `POST /specialists/:id/archive` | `POST /specialists/:id/restore` |
| Admin | `POST /admins/:id/activate` or `/deactivate` | `POST /admins/:id/archive` | `POST /admins/:id/restore` |
| Employee | `POST /employees/:id/activate` or `/deactivate` | `POST /employees/:id/archive` | `POST /employees/:id/restore` |

All account status/archive transitions are server-authorized and audited. Security-sensitive transitions increment `tokenVersion` and revoke active refresh sessions, so clients must treat the next `401` as a forced re-login.

---

## 21. P4 & P5 Course Scheduling, Atomic Attendance, and Family Wallet Contract

### 21.1 Service Assignments (`POST /service-assignments`, `POST /service-assignments/:id/extend`)
- Roles: `SUPER_ADMIN`, `ADMIN` (owner with active `Specialist` profile).
- `POST /service-assignments` (`201 Created`): creates a `ServiceAssignment` with immutable service snapshots (`serviceNameSnapshot`, `priceSnapshot`, `durationMinutesSnapshot`), resolves the canonical single primary guardian (`billingParent`), and reserves `N = totalSessions` appointments (exact calendar date calculation in `CenterSettings.timezone`, default `Asia/Tashkent`, JS weekdays `0=Sunday..6=Saturday`). `startTime` may be `null` (date-only queue) or `"HH:mm"`. Does not change money or `completedSessions`.
- `POST /service-assignments/:id/extend` (`200 OK`): adds `additionalSessions` (`1..MAX_ASSIGNMENT_SESSIONS`) idempotently.
- Request requires `idempotencyKey` (`8..255` chars). Replay with identical body returns original result; same key with different payload returns `409 IDEMPOTENCY_KEY_CONFLICT`.

### 21.2 Appointments (`POST /appointments`, `GET /appointments`, `PATCH /appointments/:id/status`)
- `POST /appointments` (`201 Created`, owner): books one slot linked to `assignmentId`, optionally rescheduling an existing slot via `rescheduledFrom` (`1` active replacement per cancelled/absent slot). `courseKey`/`sequenceNumber` are removed from DTO (`400` if sent).
- `PATCH /appointments/:id` is retired (`410 Gone`, `LEGACY_APPOINTMENT_PATCH_RETIRED`).
- `PATCH /appointments/:id/status` returns `409 ATTENDANCE_ALREADY_COMMITTED` once attendance has been committed via `POST /appointments/:id/attendance`.

### 21.3 Atomic Attendance Commit (`POST /appointments/:id/attendance`)
- Roles: `SUPER_ADMIN`, `ADMIN` (owner with active `Specialist` profile). Returns `200 OK`.
- Request:
  ```json
  {
    "status": "PRESENT",
    "note": "",
    "expectedVersion": 0,
    "idempotencyKey": "att-commit-uuid-v4"
  }
  ```
- Response: `{ appointment, attendance, assignment, parentAccount: { parentId, net, balance, debt } }`.
- Behavior (single PostgreSQL `Serializable` transaction with lock order `1_wallet -> 2_assignment -> 3_appointment`):
  - `UNMARKED -> PRESENT`: creates/updates single `Attendance`, increments `completedSessions`, records `SESSION_CHARGE` (`OUT`) + updates `ParentWallet` + `AppointmentBillingState(CHARGED)` (or `FREE` with `0` ledger rows if `priceSnapshot === 0`).
  - `UNMARKED -> ABSENT`: sets `NO_SHOW` / `ABSENT`, zero ledger or session mutations.
  - `PRESENT -> PRESENT` / `ABSENT -> ABSENT`: note-only update, increments `Appointment.version` only.
  - `PRESENT -> ABSENT`: decrements `completedSessions`, creates compensating `SESSION_CHARGE` (`IN`, `reversesId`), sets `AppointmentBillingState(REVERSED)`, credits family wallet.
  - `ABSENT -> PRESENT`: blocked (`409 ABSENT_ALREADY_RESCHEDULED`) if non-cancelled replacement exists; re-charges and restores earliest `actualArrivalTime`.
  - If an unreversed legacy `SESSION_CHARGE` exists without `AppointmentBillingState`, returns `409 LEGACY_CHARGE_EXISTS` without double-charging.

### 21.4 Family Wallet Top-Up, Refunds & Parent Transactions
- `POST /payments/top-up` (`201 Created`, `SUPER_ADMIN`/`ADMIN`): accepts `{ parentId, amount, method, note?, paidAt?, idempotencyKey }`. **Rejects `childId` (`400`)**. Returns `{ payment, parentAccount: { parentId, net, balance, debt } }`.
- `POST /payments` (`201 Created`, compatibility alias): `childId` optional; delegates atomically to `topUpWallet` and returns `{ payment, parentAccount }`.
- `POST /payments/:id/refund` (`201 Created`, `SUPER_ADMIN`/`ADMIN`): validates cumulative refund limit (`REFUND_LIMIT_EXCEEDED`), acquires `1_wallet:<parentId>` lock, creates `REFUND` (`OUT`), decrements `ParentWallet.netUZS`, returns `{ ...transaction, parentAccount }`.
- `GET /debtors` (`SUPER_ADMIN`/`ADMIN`): reads `ParentWallet` (1 row per indebted family, combined across siblings).
- `GET /parent/my-transactions` (`PARENT`, `page`, `limit <= 100`, `from`, `to`): returns `{ items, meta }` strictly for the authenticated `Parent.id` in `occurredAt DESC, createdAt DESC, id DESC` order.
- Retired legacy write routes returning `410 Gone`: `POST /attendance`, `PATCH /attendance/:id` (`LEGACY_ATTENDANCE_RETIRED`), and `POST /charges` (`LEGACY_CHARGES_RETIRED`).

### 21.5 P4/P5 Domain Error Codes & Retry Semantics
| HTTP | `code` | Meaning / Client Action |
|---|---|---|
| `409` | `VERSION_CONFLICT` | Stale `expectedVersion`; reload appointment and retry with new `idempotencyKey` |
| `409` | `IDEMPOTENCY_KEY_CONFLICT` | Reused `idempotencyKey` with different request body |
| `409` | `LEGACY_CHARGE_EXISTS` | Unreversed legacy `SESSION_CHARGE` exists without `AppointmentBillingState` |
| `409` | `BILLING_STATE_MISSING` | `PRESENT -> ABSENT` blocked because legacy appointment lacks `AppointmentBillingState` (run backfill audit first) |
| `409` | `BILLING_STATE_INCONSISTENT` | `AppointmentBillingState` pointer/status conflicts with ledger (`Transaction`); fail-closed without counter or wallet mutation |
| `409` | `PRICE_SNAPSHOT_MISSING` / `ASSIGNMENT_REQUIRED` | Legacy appointment lacks assignment/price snapshot |
| `409` | `ATTENDANCE_ALREADY_COMMITTED` | Status change blocked after attendance commit |
| `409` | `ABSENT_ALREADY_RESCHEDULED` | Replacement slot exists; cannot re-open as `PRESENT` |
| `409` | `ASSIGNMENT_COMPLETED_EXCEEDED` / `ASSIGNMENT_CAPACITY_EXCEEDED` | Session quota exhausted |
| `410` | `LEGACY_ATTENDANCE_RETIRED` / `LEGACY_CHARGES_RETIRED` / `LEGACY_APPOINTMENT_PATCH_RETIRED` | Use canonical P4/P5 routes |
| `503` | `SERIALIZATION_RETRY_EXHAUSTED` | `Serializable` TX exhausted max 3 retries (`P2034`/`40P01`); `retryable: true` — safe to auto-retry with exact same `idempotencyKey` |

#### Retry va Conflict qoidalari (Frontend Adapter majburiyati)
- **`503 SERIALIZATION_RETRY_EXHAUSTED`**: **Avtomatik qayta urinish ruxsat (`max 3 marta`, exponential backoff + jitter bilan)**, lekin **aynan o'sha `idempotencyKey` va bir xil request body** saqlanishi shart (`POST /service-assignments`, `POST /service-assignments/:id/extend`, `POST /appointments`, `POST /appointments/:id/attendance`, `POST /payments/top-up`, `POST /payments`, `POST /payments/:id/refund`). 3 marta urinishdan keyin ham `503` qaytsa, backend xabari va `requestId` foydalanuvchiga ko'rsatiladi (pending amal state'i o'chirilmaydi, operator qayta urina oladi).
- **`409 VERSION_CONFLICT`**: **Hech qachon avtomatik qayta urinilmaydi**. Stale `expectedVersion` sababli mijoz yangi appointment/assignment holatini serverdan qayta yuklashi (`reload`) va operator tasdig'idan keyin **yangi `idempotencyKey`** bilan yuborishi kerak.
- **`409 IDEMPOTENCY_KEY_CONFLICT`**: **Hech qachon avtomatik qayta urinilmaydi**. Bir xil `idempotencyKey` boshqa payload bilan yuborilgan; so'rov to'xtatilib foydalanuvchiga aniq xato va `requestId` ko'rsatiladi.
- **Refresh Cookie (`COOKIE_SAMESITE`)**: `COOKIE_SAMESITE` env o'zgaruvchisi (`lax | strict | none`, default `lax`) refresh cookie siyosatini boshqaradi. `COOKIE_SAMESITE=none` faqat `COOKIE_SECURE=true` (yoki `NODE_ENV=production`) bo'lganda ruxsat etiladi; cross-site deploy qilinmasa default `lax` saqlanadi.

---

## 22. P6 Read APIs, Unified Reporting, Portals & AUD-16..20 Contract

### 22.1 Dashboard & Analytics (`GET /analytics/*`)
- **Calendar bounds (`CenterSettings.timezone`, default `Asia/Tashkent`)**:
  - `last7Days`: exact 7 local calendar days ending today (`[today - 6d 00:00, tomorrow 00:00)`).
  - `thisWeek`: Monday-first ISO week (`[monday 00:00, tomorrow 00:00)`).
  - `debt`, `attendance`, `children` endpoints now also forward custom `from` and `to` query params.
- **Financial separation (AUD-20)**:
  - **Cash receipts** (`todayReceipts`, `monthlyReceipts`, `totalReceipts`, `cashReceipts`): `SUM(Payment.amount)` anchored on `Payment.paidAt`.
  - **Net performed service fees** (`netPerformedServiceFees`, `todayPerformedServiceFees`, `monthlyPerformedServiceFees`): `SESSION_CHARGE(OUT, reversesId IS NULL) - SESSION_CHARGE(IN, reversesId IS NOT NULL)`.
  - **Family wallet receivables & credit**: `familyDebt`, `debtorCount` (1 count per indebted `Parent.id`), `familyDepositCredit` (positive wallets).
  - **Refunds vs Reversals vs Expenses**: cash refunds (`REFUND OUT` with `paymentId`) are reported separately from `chargeReversals`; `EXPENSE` rows are always excluded from parent wallet debt/balance.
  - Misleading derived keys (`monthlyDebt`, `newDebtInPeriod`, `overdueDays`) are removed from the API contract.
- **`GET /analytics/dashboard` (`SUPER_ADMIN`/`ADMIN`)**:
  ```json
  {
    "timeZone": "Asia/Tashkent",
    "localToday": "2026-11-25",
    "activeChildren": 12,
    "activeSpecialists": 1,
    "todayAppointments": 5,
    "todayPresent": 3,
    "todayAbsent": 1,
    "todayPending": 1,
    "todayAttendanceSummary": { "total": 5, "present": 3, "absent": 1, "pending": 1 },
    "todayReceipts": 500000,
    "monthlyReceipts": 1500000,
    "totalReceipts": 4200000,
    "todayPerformedServiceFees": 450000,
    "monthlyPerformedServiceFees": 1200000,
    "netPerformedServiceFees": 3800000,
    "grossPerformedServiceFees": 4000000,
    "totalChargeReversals": 200000,
    "totalRefunds": 100000,
    "familyDebt": 450000,
    "debtorCount": 1,
    "familyDepositCredit": 733000,
    "attendanceRate": "75.0",
    "absenceRate": "25.0",
    "noShowRate": "0.0"
  }
  ```

### 22.2 Financial Report (`GET /reports/financial`)
- Query parameters: `from`, `to`, `parentId`, `childId`, `type` (`PAYMENT | SESSION_CHARGE | REFUND | ADJUSTMENT | EXPENSE`), `status` (backward-compat alias for `type`), `page` (`>= 1`), `limit` (`1..100`).
- `items`, `meta.total`, and `summary` all share the exact same SQL `WHERE` predicate (including `type`/`status`; `EXPENSE` never alters `totalIn`/`totalOut`/`net`, while `summary.expensesTotal` reports expenses).
- `summary`: `{ totalIn, totalOut, net, cashReceiptsByPaidAt, paymentsTotal, refundsTotal, grossSessionChargesTotal, chargeReversalsTotal, netPerformedServiceFees, adjustmentsNet, expensesTotal }`.

### 22.3 Bounded List Endpoints (`page >= 1`, `limit <= 100`)
- **`GET /debtors?page=1&limit=50`**: now returns `{ items, meta }` instead of an unbounded array (each item represents 1 indebted `Parent.id` ordered by `netUZS ASC, parentId ASC`).
- **`GET /payments`, `GET /transactions`, `GET /appointments`, `GET /activity-logs`, `GET /notifications`**: all return `{ items, meta: { page, limit, total, totalPages } }` with deterministic `id` tie-breakers and `limit <= 100` (`400` if `limit > 100`).

### 22.4 Parent Portal (`/parent/*`) — Strictly Scoped & Co-Guardian Safe
- Every list route enforces `page` + `limit <= 100`, returns `{ items, meta }`, and scopes data strictly by the authenticated user's `Parent.id`:
  - `GET /parent/my-children` -> flat `Child` DTO (`id === childId`, never `ChildParent.id`).
  - `GET /parent/my-payments`, `GET /parent/my-transactions`, `GET /parent/my-balance` (`{ parentId, balance, debt, net }`), `GET /parent/my-debt` (`{ parentId, debt, balance, net }`) -> **parent-owned wallet/payments only** (zero co-guardian wallet leak).
  - `GET /children/:childId/balance` (for `Role.PARENT`) -> returns `[ { parentId, net, balance, debt } ]` for the caller's own wallet only (`403` if child is not linked).
  - `GET /parent/my-attendances`, `GET /parent/my-assessments`, `GET /parent/my-progress` -> scoped to linked children (`child: { parents: { some: { parentId } } }`).

### 22.5 Clinical DTO Updates (AUD-16 & AUD-17)
- **Assessments (`AUD-16`)**:
  - `POST /assessments` & `PATCH /assessments/:id` accept both legacy text notes (`movement`..`sessionResponse`) and nullable `1..5` integers (`movementScore`, `coordinationScore`, `flexibilityScore`, `activityToleranceScore`, `sessionResponseScore`).
  - Read responses always preserve `null` when scores were never recorded (never synthetic `3` or `NaN`), alongside structured `scores: { ... }` and `legacyText: { ... }` objects.
- **Progress (`AUD-17`)**:
  - Read DTO returns `recordedBy: string | null` (human-readable author `fullName`), plus `authorUserId: string | null` and `author: { id, fullName, role } | null`.

### 22.6 Notifications (AUD-18) & Activity Logs (AUD-19)
- **`GET /notifications?page=1&limit=20`**: returns `{ items, meta, unreadCount }` (real DB `unreadCount`).
- **`PATCH /notifications/:id/unread`**: owner-checked toggle resetting `readAt = null` (`isRead: false`).
- **Notification DTO**: `type` is normalized to lowercase (`'appointment' | 'payment' | 'debt' | 'session' | 'assessment' | 'progress' | 'system' | 'security'`, mapping legacy `ANNOUNCEMENT` to `'system'`), `isRead: readAt !== null`, `relatedEntity: { type, id } | null` (plus `relatedEntityId` / `relatedEntityType`), `userId`, `recipientUserId`, `createdAt` (ISO). Planned appointments never emit `"bajarilgan"`/`"completed"` labels.
- **`GET /activity-logs?page=1&limit=20&entity?&action?`**: returns `{ items, meta }` with real `actorId`, `actorName`, `actorRole`, `action`, `entity`, `entityId`, `description`, `timestamp` (`null` on system logs when `userId IS NULL`; never `'Sistema'` or `'ADMIN'` fallback).
- **`GET /children/:childId/attendance`, `GET /children/:childId/assessments`, `GET /children/:childId/progress`**: now accept `{ from?, to?, page=1, limit=50..100 }` and return `{ items, meta }` with stable ordering (`date/assessedAt/occurredAt DESC, id DESC`).

---

## 23. BREAKING o'zgarishlar ro'yxati (eski -> yangi shakl) & Coordinated Release qaydi

> **Coordinated Release Note (Backend + Frontend bitta release)**: Ushbu bo'limdagi response shakli va endpoint o'zgarishlari tufayli backend va frontend **bitta sinxron relizda** chiqarilishi shart. Eski frontend adapterlari (`Array.isArray(res)` yoki eski KPI/clinical/notification kalitlariga tayanadigan joylar) yangilanmasdan P6/P7 backendga ulansa UI ma'lumotlari buziladi.

| Endpoint / Obyekt | Eski shakl (Legacy) | Yangi shakl (P4–P7 Canonical) |
|---|---|---|
| `GET /debtors` | `Debtor[]` (cheklanmagan massiv) | `{ items: Debtor[], meta: { page, limit, total, totalPages } }` (`limit <= 100`) |
| `GET /parent/my-children`, `my-attendances`, `my-assessments`, `my-progress`, `my-payments` | `Item[]` (cheklanmagan massiv) | `{ items, meta: { page, limit, total, totalPages } }` (`limit <= 100`) |
| `GET /children/:childId/attendance`, `assessments`, `progress` | `Item[]` (cheklanmagan massiv) | `{ items, meta: { page, limit, total, totalPages } }` (`limit <= 100`) |
| `GET /parent/my-balance`, `my-debt` | `{ balance }` / `{ debt }` | `{ parentId, balance, debt, net }` |
| `GET /analytics/dashboard` | `totalRevenue`, `todayRevenue`, `monthlyRevenue`, `totalDebt`, `monthlyDebt` | `todayReceipts`, `monthlyReceipts`, `totalReceipts`, `todayPerformedServiceFees`, `netPerformedServiceFees`, `familyDebt`, `debtorCount`, `todayAppointments`, `todayPresent`, `todayAbsent`, `todayPending` |
| `GET /analytics/debt` | `newDebtInPeriod`, `totalDebt`, `totalDebtors` | `familyDebt`, `debtorCount`, `familyDepositCredit`, `performedServiceFeesInPeriod`, `grossSessionChargesInPeriod`, `chargeReversalsInPeriod`, `refundsInPeriod` |
| `POST /payments/top-up` | `childId` ba'zan yuborilardi | `childId` qat'iy rad etiladi (`400`), hamyon faqat `parentId` bo'yicha |
| `Assessment` read DTO | Faqat matn / frontendda `3` default | `movementScore..sessionResponseScore` (`number \| null`, bo'sh bo'lsa `null`), `scores`, `legacyText` |
| `ProgressEntry` read DTO | `recordedBy: { id, fullName, role } \| null` | `recordedBy: string \| null`, `authorUserId: string \| null`, `author: { id, fullName, role } \| null` |
| `Notification` DTO & `GET /notifications` | `type: UPPERCASE`, `{ items, meta }` | `type: lowercase` (`'system'` legacy `ANNOUNCEMENT` uchun), `isRead: boolean`, `relatedEntity: { type, id } \| null`, top-level `unreadCount` + `PATCH /notifications/:id/unread` |
| `ActivityLog` DTO | Ba'zi fallback `'Sistema'` / `'ADMIN'` | `actorId`, `actorName`, `actorRole` (`null` tizim loglarida `userId = null` bo'lganda) |
| `PATCH /auth/me` (P7 + Final) | Parolsiz telefon o'zgartirish | Telefon raqami o'zgarsa `currentPassword` majburiy, `tokenVersion` oshadi, **BARCHA** aktiv sessiyalar yopiladi va `refresh_token` cookie tozalanadi (foydalanuvchi qayta login qiladi); faqat `fullName` uchun parol shart emas |
| `GET /documents/:id` & `/children/:childId/documents` (P7) | Ochiq `fileKey` qaytardi | Private `fileKey` olib tashlangan (`hasFile: true`, `storageProtected: true`) |
| Cookie-auth mutatsiyalar (`POST /auth/refresh`, `/logout`) | `Origin` tekshiriladi; ba'zi non-browser mijozlarda `Origin` bo'lmasligi mumkin | Browserda `Origin` (yoki `Referer`) `FRONTEND_URL`/`FRONTEND_ORIGINS` allowlistga mos bo'lishi shart; bo'sh `Origin: ""` qat'iy rad etiladi; `POST /auth/logout` `@Public()` bo'lib muddati tugagan access token bilan ham cookie/sessiyani idempotent yopadi |

---

## 24. Production Security & Release Blockers (`SEC-002`, `.env`, Migrations)

- **HTTPS API Proxy Blocker (SEC-002)**: The committed frontend vercel.json returns 503 for /api and every descendant for all methods, before filesystem/SPA routing. There is no HTTP upstream. Production remains BLOCKED until an independently verified HTTPS backend replaces this safety gate.
- **Tracked Frontend `.env` (`SEC-002`)**: `MASSAJ-FRONTEND/.env` `git rm --cached .env` bilan git indeksidan olib tashlandi va `.gitignore` ga `!.env.example` qo'shildi. Lokal `.env` ichida sirli parol/kalit yo'q (`VITE_API_URL`, `BACKEND_URL`), biroq tarixda qolgan qiymatlar/konfiglar uchun deploy muhitidagi barcha sirli kalitlar (backend `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, DB/Redis parollari, SMS API kalitlari) production oldidan majburiy **rotatsiya** qilinishi tavsiya etiladi.
- **Health Migration Parity (`DEV-001`)**: `GET /health` diskdagi `prisma/migrations` papkalarini `_prisma_migrations` jadvalidagi `finished_at IS NOT NULL` qatorlar bilan solishtiradi; kutilayotgan migratsiya qolsa (`pendingCount > 0`) `healthy: false` qaytaradi.
- **Legacy Integration Tests**: The full suite is not authorized during final cleanup: P5 T16 calls backfillBillingState with apply=true. E2E separately uses deleteMany and DROP SCHEMA. Select safe legacy tests only after target/source review; the non-destructive scripts/run-p9a1-pg-verify.ts harness is the preferred financial verification. On 2026-11-29 the approved Variant B target was verified using the prior local credential source: P9a.1 has 22 PASS and five selected safe legacy files have 37 PASS. P5 T16 and destructive E2E remain unexecuted.



