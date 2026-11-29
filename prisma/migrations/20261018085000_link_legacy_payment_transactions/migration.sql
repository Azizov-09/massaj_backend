-- Runs after paymentId was added and BEFORE the original finance CHECK migration.
-- Historical migrations stay byte-for-byte unchanged. Only missing FK links change.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE "Payment", "Transaction" IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE legacy_payment_links ON COMMIT DROP AS
WITH receipts AS (
  SELECT p.*, COUNT(*) OVER (PARTITION BY "parentId", "childId", "amount") AS fact_count
  FROM "Payment" p
), ledger AS (
  SELECT t.*, COUNT(*) OVER (PARTITION BY "parentId", "childId", "amount") AS fact_count
  FROM "Transaction" t WHERE "type" = 'PAYMENT'
)
SELECT t."id" AS transaction_id, p."id" AS payment_id
FROM ledger t
JOIN receipts p ON p."parentId" = t."parentId"
  AND p."childId" = t."childId" AND p."amount" = t."amount"
WHERE t."paymentId" IS NULL AND t."direction" = 'IN' AND t."amount" > 0
  AND (
    -- Exact rule used by the historical recordPayment writer, including its UUID fallback.
    t."idempotencyKey" = 'payment:' || COALESCE(NULLIF(p."idempotencyKey", ''), p."id"::text)
    OR (
      -- The old seeder supplied neither key. Accept only a unique pair in BOTH full sets.
      t."idempotencyKey" IS NULL AND p."idempotencyKey" IS NULL
      AND t.fact_count = 1 AND p.fact_count = 1
    )
  );

DO $$
DECLARE
  unresolved BIGINT;
BEGIN
  -- Existing links must already agree with the immutable financial facts.
  IF EXISTS (
    SELECT 1 FROM "Transaction" t
    LEFT JOIN "Payment" p ON p."id" = t."paymentId"
    WHERE t."type" = 'PAYMENT' AND (
      t."direction" <> 'IN' OR t."parentId" IS NULL OR t."amount" <= 0
      OR (t."paymentId" IS NULL AND t."childId" IS NULL)
      OR (t."paymentId" IS NOT NULL AND (
        p."id" IS NULL OR p."parentId" IS DISTINCT FROM t."parentId"
        OR p."childId" IS DISTINCT FROM t."childId" OR p."amount" <> t."amount"
      ))
    )
  ) THEN
    RAISE EXCEPTION 'LEGACY_PAYMENT_LINK_BLOCKED: invalid PAYMENT shape or existing receipt mismatch';
  END IF;

  SELECT COUNT(*) INTO unresolved FROM (
    SELECT t."id" FROM "Transaction" t
    LEFT JOIN legacy_payment_links l ON l.transaction_id = t."id"
    WHERE t."type" = 'PAYMENT' AND t."paymentId" IS NULL
    GROUP BY t."id" HAVING COUNT(l.payment_id) <> 1
  ) missing;
  IF unresolved > 0 THEN
    RAISE EXCEPTION 'LEGACY_PAYMENT_LINK_BLOCKED: % PAYMENT rows have no unique factual receipt mapping; manual reconciliation required', unresolved;
  END IF;

  -- Include previously linked rows: a receipt must never be reused by a second PAYMENT.
  IF EXISTS (
    SELECT p."id" FROM "Payment" p
    LEFT JOIN (
      SELECT "paymentId" AS payment_id FROM "Transaction"
        WHERE "type" = 'PAYMENT' AND "paymentId" IS NOT NULL
      UNION ALL SELECT payment_id FROM legacy_payment_links
    ) links ON links.payment_id = p."id"
    GROUP BY p."id" HAVING COUNT(links.payment_id) <> 1
  ) THEN
    RAISE EXCEPTION 'LEGACY_PAYMENT_LINK_BLOCKED: receipts do not have one-to-one PAYMENT ledger coverage';
  END IF;
END $$;

UPDATE "Transaction" t SET "paymentId" = l.payment_id
FROM legacy_payment_links l
WHERE t."id" = l.transaction_id AND t."type" = 'PAYMENT' AND t."paymentId" IS NULL;

COMMIT;
