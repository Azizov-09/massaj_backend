import { readFileSync } from 'fs';
import { join } from 'path';

describe('clinical migration and Goals removal safety', () => {
  const read = (relativePath: string) => readFileSync(join(process.cwd(), relativePath), 'utf8');

  it('keeps the clinical timestamp migration non-destructive and backfills existing rows', () => {
    const sql = read('prisma/migrations/20261017090000_add_clinical_event_dates/migration.sql');

    expect(sql).not.toMatch(/^\s*(DROP\s|DELETE\s+FROM\s|TRUNCATE\s)/im);
    expect(sql).toContain('UPDATE "Assessment" SET "assessedAt" = "createdAt"');
    expect(sql).toContain('UPDATE "ProgressEntry" SET "occurredAt" = "createdAt"');
    expect(sql).toContain('ON DELETE SET NULL');
  });

  it('has no active Goals route, service query, DTO, portal query, or seed creation', () => {
    const runtimeFiles = [
      'src/modules/clinical/clinical.controller.ts',
      'src/modules/clinical/clinical.service.ts',
      'src/modules/clinical/dto/clinical.dto.ts',
      'src/modules/portals/portals.controller.ts',
      'src/modules/portals/portals.service.ts',
      'src/common/services/access.service.ts',
      'src/modules/children/children.service.ts',
      'src/database/seed.ts',
    ];

    for (const file of runtimeFiles) {
      expect(read(file)).not.toMatch(/\bgoals?\b/i);
    }
  });

  it('isolates non-destructive appointment/finance DDL from the guarded Goals drop', () => {
    const nonDestructive = read(
      'prisma/migrations/20261018090000_restore_appointments_and_finance_integrity/migration.sql',
    );
    const goalsDrop = read('prisma/migrations/20261018091000_remove_goals/migration.sql');

    expect(nonDestructive).toContain('CREATE TABLE "Appointment"');
    expect(nonDestructive).toContain('Transaction_payment_once_key');
    expect(nonDestructive).toContain('ALTER COLUMN "idempotencyKey" TYPE VARCHAR(512)');
    expect(read('prisma/schema.prisma')).toContain('idempotencyKey String?              @unique @db.VarChar(512)');
    expect(nonDestructive).not.toMatch(/DROP\s+(TABLE|TYPE).*Goal/i);
    expect(goalsDrop).toContain(`to_regclass('"Goal"')`);
    expect(goalsDrop).toContain('Goal rows remain');
    expect(goalsDrop).toContain('DROP TABLE IF EXISTS "Goal"');
    expect(goalsDrop).not.toContain('CREATE TABLE "Appointment"');
  });

  it('requires explicit development reset confirmation and verifies the Goals backup checksum', () => {
    const source = read('src/database/reset-development.ts');
    expect(source).toContain("ALLOW_DATABASE_RESET !== 'true'");
    expect(source).toContain("CONFIRM_SEED_ONLY_DATA !== 'true'");
    expect(source).toContain('CONFIRM_DATABASE_NAME');
    expect(source).toContain('storedChecksum !== checksum');
  });

  it('keeps the integrity audit implementation read-only', () => {
    const source = read('src/database/data-integrity.audit.ts');
    expect(source).not.toMatch(/\.\s*(create|createMany|update|updateMany|delete|deleteMany|upsert)\s*\(/i);
    expect(source).not.toMatch(/\$executeRaw|Prisma\.sql`\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER)\b/i);
  });

  it('blocks the phone-only identity migration until legacy identities are safe', () => {
    const sql = read(
      'prisma/migrations/20261024120000_phone_identity_and_user_lifecycle/migration.sql',
    );
    const preflight = sql.indexOf('PHONE_IDENTITY_PREFLIGHT');
    const dropUserEmail = sql.indexOf('ALTER TABLE "User" DROP COLUMN');
    const dropEmployeeEmail = sql.indexOf('ALTER TABLE "Employee" DROP COLUMN');

    expect(preflight).toBeGreaterThanOrEqual(0);
    expect(dropUserEmail).toBeGreaterThan(preflight);
    expect(dropEmployeeEmail).toBeGreaterThan(preflight);
    expect(sql).toContain('duplicate User phones must be resolved');
    expect(sql).toContain('duplicate Employee phones must be resolved');
    expect(sql).toContain('CREATE UNIQUE INDEX "Employee_phone_key"');
  });

  it('keeps P3a additive migrations strictly non-destructive and preserves legacy models/enums', () => {
    const expandFile = 'prisma/migrations/20261125100000_p3a_expand_tables_and_columns/migration.sql';
    const relaxFile = 'prisma/migrations/20261125101000_p3a_relax_legacy_constraints/migration.sql';
    const checksFile = 'prisma/migrations/20261125102000_p3a_partial_uniques_and_checks/migration.sql';
    const p3aFiles = [expandFile, relaxFile, checksFile] as const;

    for (const file of p3aFiles) {
      const sql = read(file);
      expect(sql).not.toMatch(/\bDROP\s+TABLE\b/i);
      expect(sql).not.toMatch(/\bDROP\s+COLUMN\b/i);
      expect(sql).not.toMatch(/\bTRUNCATE\b/i);
      expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
      expect(sql).not.toMatch(/\bDROP\s+TYPE\b/i);
    }

    const expandSql = read(expandFile);
    const relaxSql = read(relaxFile);
    const checksSql = read(checksFile);
    const schema = read('prisma/schema.prisma');

    expect(expandSql).toContain('CREATE TABLE "ServiceAssignment"');
    expect(expandSql).toContain('CREATE TABLE "ParentWallet"');
    expect(expandSql).toContain('"netUZS" BIGINT NOT NULL DEFAULT 0');
    expect(expandSql).toContain('CREATE TABLE "AppointmentBillingState"');
    expect(expandSql).toContain('CREATE TABLE "IdempotencyOperation"');

    expect(relaxSql).toContain('ALTER TABLE "Payment" ALTER COLUMN "childId" DROP NOT NULL');
    expect(relaxSql).toContain('DROP INDEX IF EXISTS "Transaction_appointmentId_key"');

    expect(checksSql).toContain('Transaction_appointment_charge_once_key');
    expect(checksSql).toContain('Transaction_reversesId_key');
    expect(checksSql).toContain('Transaction_reverses_type_check');
    expect(checksSql).toContain('Appointment_specialistId_startAt_active_key');
    expect(checksSql).toContain('Appointment_childId_startAt_active_key');
    expect(checksSql).toContain('Transaction_payment_shape_check');
    expect(checksSql).toContain('ServiceAssignment_workingDays_check');
    expect(checksSql).toContain('Assessment_scores_range_check');

    // Legacy models/enums retained until data migration is verified
    expect(schema).toContain('model Employee');
    expect(schema).toContain('model Announcement');
    expect(schema).toContain('model AnnouncementRecipient');
    expect(schema).toMatch(/enum NotificationType[\s\S]*ANNOUNCEMENT/);
    expect(schema).toMatch(/enum AttendanceStatus[\s\S]*LATE[\s\S]*NO_SHOW/);
  });

  it('keeps P4 reschedule partial-unique migration strictly additive', () => {
    const p4Sql = read('prisma/migrations/20261125110000_p4_appointment_reschedule_unique/migration.sql');
    expect(p4Sql).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(p4Sql).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(p4Sql).not.toMatch(/\bTRUNCATE\b/i);
    expect(p4Sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(p4Sql).toContain('Appointment_rescheduledFromId_active_key');
  });

  it('keeps P5 billing state cutover non-destructive and guards transition before dropping partial unique index', () => {
    const enumSql = read('prisma/migrations/20261125120000_p5_billing_enum_free/migration.sql');
    const cutoverSql = read('prisma/migrations/20261125121000_p5_billing_state_cutover/migration.sql');
    for (const sql of [enumSql, cutoverSql]) {
      expect(sql).not.toMatch(/\bDROP\s+TABLE\b/i);
      expect(sql).not.toMatch(/\bDROP\s+COLUMN\b/i);
      expect(sql).not.toMatch(/\bDROP\s+TYPE\b/i);
      expect(sql).not.toMatch(/\bTRUNCATE\b/i);
      expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    }
    expect(enumSql).toContain("ADD VALUE IF NOT EXISTS 'FREE'");
    expect(cutoverSql).toContain('AppointmentBillingState_activeChargeTransactionId_fkey');
    expect(cutoverSql).toContain('AppointmentBillingState_state_consistency_check');
    expect(cutoverSql).toContain('DROP INDEX IF EXISTS "Transaction_appointment_charge_once_key"');
    const preflightIdx = cutoverSql.indexOf('HAVING COUNT(*) > 1');
    const dropIdx = cutoverSql.indexOf('DROP INDEX IF EXISTS "Transaction_appointment_charge_once_key"');
    expect(preflightIdx).toBeGreaterThanOrEqual(0);
    expect(dropIdx).toBeGreaterThan(preflightIdx);
  });

  it('allows family-level Payment rows with childId IS NULL in data-integrity.audit invalidPaymentRelations check and audits ParentWallet parity', () => {
    const auditSql = read('src/database/data-integrity.audit.ts');
    expect(auditSql).toContain('p."childId" IS NOT NULL AND (c."id" IS NULL OR cp."id" IS NULL)');
    expect(auditSql).toContain('parentWalletLedgerMismatches');
    expect(auditSql).toContain("t.\"type\" <> 'EXPENSE'");
  });

  it('keeps P6 reporting read index migration strictly additive with zero destructive DDL', () => {
    const sql = read('prisma/migrations/20261125130000_p6_reporting_read_indexes/migration.sql');
    expect(sql).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX|TYPE)\b/i);
    expect(sql).not.toMatch(/\bTRUNCATE\b/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(sql).not.toMatch(/\bALTER\s+TABLE\b/i);
    expect(sql).toContain('ActivityLog_createdAt_id_idx');
    expect(sql).toContain('Appointment_scheduledDate_status_idx');
    expect(sql).toContain('Notification_userId_createdAt_id_idx');
    expect(sql).toContain('ParentWallet_netUZS_parentId_idx');
    expect(sql).toContain('Payment_parentId_paidAt_id_idx');
    expect(sql).toContain('Transaction_occurredAt_createdAt_id_idx');
  });
});
