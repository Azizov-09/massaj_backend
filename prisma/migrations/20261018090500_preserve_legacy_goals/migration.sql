-- Retire the legacy runtime name without deleting clinical history.
-- The existing remove_goals migration remains unchanged and executes afterward.
BEGIN;
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE
  source_schema TEXT := current_schema();
  archive_schema TEXT := current_schema() || '_legacy_goals';
  source_goal REGCLASS;
  source_status REGTYPE;
BEGIN
  source_goal := to_regclass(format('%I.%I', source_schema, 'Goal'));
  IF source_goal IS NULL THEN
    RETURN; -- Already retired, including databases that applied remove_goals earlier.
  END IF;
  IF octet_length(archive_schema) > 63 THEN
    RAISE EXCEPTION 'LEGACY_GOALS_BLOCKED: archive schema identifier would be truncated';
  END IF;
  IF to_regclass(format('%I.%I', archive_schema, 'Goal')) IS NOT NULL
     OR to_regtype(format('%I.%I', archive_schema, 'GoalStatus')) IS NOT NULL THEN
    RAISE EXCEPTION 'LEGACY_GOALS_BLOCKED: archive name collision; no merge or overwrite is allowed';
  END IF;
  source_status := to_regtype(format('%I.%I', source_schema, 'GoalStatus'));
  EXECUTE format('LOCK TABLE %I.%I IN ACCESS EXCLUSIVE MODE', source_schema, 'Goal');
  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', archive_schema);
  -- SET SCHEMA preserves table/type OIDs, rows, defaults, indexes, FKs and ACLs.
  EXECUTE format('ALTER TABLE %I.%I SET SCHEMA %I', source_schema, 'Goal', archive_schema);
  IF source_status IS NOT NULL THEN
    EXECUTE format('ALTER TYPE %I.%I SET SCHEMA %I', source_schema, 'GoalStatus', archive_schema);
  END IF;
END $$;

COMMIT;
