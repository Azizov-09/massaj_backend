import { PrismaClient, TransactionDirection, TransactionType } from '@prisma/client';
import { toSafeMoneyNumber } from '../src/common/utils/money.util';
import { assertSafeCliTarget } from './lib/cli-guard';

export interface WalletBackfillTransactionRow {
  id: string;
  parentId: string | null;
  type: TransactionType;
  direction: TransactionDirection;
  amount: number;
  createdAt: Date;
}

export interface WalletBackfillResultItem {
  parentId: string;
  beforeNetUZS: string | null;
  afterNetUZS: string;
  deltaUZS: string;
  transactionCount: number;
  lastTransactionId: string | null;
  action: 'CREATE' | 'UPDATE' | 'UNCHANGED';
}

export function computeParentWalletSnapshots(
  parentIds: readonly string[],
  transactions: readonly WalletBackfillTransactionRow[],
  existingWallets: ReadonlyArray<{ parentId: string; netUZS: bigint; lastTransactionId: string | null }>,
): {
  items: WalletBackfillResultItem[];
  beforeTotalNetUZS: bigint;
  afterTotalNetUZS: bigint;
} {
  const existingMap = new Map(existingWallets.map((w) => [w.parentId, w]));
  const seenTxIds = new Set<string>();
  const computed = new Map<string, { net: bigint; count: number; lastTxId: string | null }>();

  for (const parentId of parentIds) {
    computed.set(parentId, { net: 0n, count: 0, lastTxId: null });
  }

  for (const tx of transactions) {
    if (seenTxIds.has(tx.id)) {
      throw new Error(`Duplicate Transaction.id encountered in memory snapshot: ${tx.id}`);
    }
    seenTxIds.add(tx.id);

    if (!tx.parentId || tx.type === TransactionType.EXPENSE) {
      continue;
    }

    const entry = computed.get(tx.parentId) ?? { net: 0n, count: 0, lastTxId: null };
    const signed = tx.direction === TransactionDirection.IN ? BigInt(tx.amount) : -BigInt(tx.amount);
    entry.net += signed;
    entry.count += 1;
    entry.lastTxId = tx.id;
    computed.set(tx.parentId, entry);
  }

  let beforeTotalNetUZS = 0n;
  let afterTotalNetUZS = 0n;
  const items: WalletBackfillResultItem[] = [];

  for (const [parentId, state] of computed.entries()) {
    toSafeMoneyNumber(state.net, `ParentWallet(${parentId}).netUZS`);
    const prev = existingMap.get(parentId);
    const before = prev ? prev.netUZS : null;
    if (before !== null) {
      beforeTotalNetUZS += before;
    }
    afterTotalNetUZS += state.net;

    const delta = before === null ? state.net : state.net - before;
    const action: WalletBackfillResultItem['action'] =
      prev === undefined
        ? 'CREATE'
        : prev.netUZS !== state.net || prev.lastTransactionId !== state.lastTxId
          ? 'UPDATE'
          : 'UNCHANGED';

    items.push({
      parentId,
      beforeNetUZS: before === null ? null : before.toString(),
      afterNetUZS: state.net.toString(),
      deltaUZS: delta.toString(),
      transactionCount: state.count,
      lastTransactionId: state.lastTxId,
      action,
    });
  }

  return { items, beforeTotalNetUZS, afterTotalNetUZS };
}

export async function backfillWalletOpening(prisma: PrismaClient, apply: boolean) {
  // Integrity pre-check: ensure every Payment matches exactly one PAYMENT ledger row (no double counting).
  const mismatchRows = await prisma.$queryRaw<Array<{ paymentId: string }>>`
    SELECT p."id"::text AS "paymentId"
    FROM "Payment" p
    LEFT JOIN "Transaction" t ON t."paymentId" = p."id" AND t."type" = 'PAYMENT'
    GROUP BY p."id", p."amount", p."parentId"
    HAVING COUNT(t."id") <> 1
      OR COALESCE(SUM(t."amount"), 0) <> p."amount"
      OR COUNT(t."id") FILTER (
        WHERE t."parentId" IS DISTINCT FROM p."parentId"
          OR t."direction" <> 'IN'
      ) > 0
    LIMIT 20
  `;
  if (mismatchRows.length > 0) {
    throw new Error(
      `BLOCKED: Payment <-> PAYMENT ledger mismatch found (sample paymentId=${mismatchRows[0]?.paymentId}). Reconcile ledger before wallet backfill.`,
    );
  }

  const [parents, transactions, existingWallets] = await Promise.all([
    prisma.parent.findMany({ select: { id: true }, orderBy: { id: 'asc' } }),
    prisma.transaction.findMany({
      where: { parentId: { not: null }, type: { not: TransactionType.EXPENSE } },
      select: { id: true, parentId: true, type: true, direction: true, amount: true, createdAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    prisma.parentWallet.findMany({
      select: { parentId: true, netUZS: true, lastTransactionId: true },
    }),
  ]);

  const snapshot = computeParentWalletSnapshots(
    parents.map((p) => p.id),
    transactions,
    existingWallets,
  );

  if (apply) {
    await prisma.$transaction(async (tx) => {
      for (const item of snapshot.items) {
        const netBigInt = BigInt(item.afterNetUZS);
        if (item.action === 'CREATE') {
          await tx.parentWallet.create({
            data: {
              parentId: item.parentId,
              netUZS: netBigInt,
              version: 0,
              lastTransactionId: item.lastTransactionId,
            },
          });
        } else if (item.action === 'UPDATE') {
          await tx.parentWallet.update({
            where: { parentId: item.parentId },
            data: {
              netUZS: netBigInt,
              lastTransactionId: item.lastTransactionId,
              version: { increment: 1 },
            },
          });
        }
      }
    });
  }

  return {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    parentsTotal: snapshot.items.length,
    created: snapshot.items.filter((i) => i.action === 'CREATE').length,
    updated: snapshot.items.filter((i) => i.action === 'UPDATE').length,
    unchanged: snapshot.items.filter((i) => i.action === 'UNCHANGED').length,
    beforeTotalNetUZS: snapshot.beforeTotalNetUZS.toString(),
    afterTotalNetUZS: snapshot.afterTotalNetUZS.toString(),
    parents: snapshot.items,
  };
}

async function main(): Promise<void> {
  const cli = assertSafeCliTarget(process.argv.slice(2));
  const prisma = new PrismaClient();
  try {
    const summary = await backfillWalletOpening(prisma, cli.apply);
    process.stdout.write(
      `${JSON.stringify({ database: cli.databaseName, host: cli.host, ...summary }, null, 2)}\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'backfill-wallet-opening failed'}\n`);
    process.exitCode = 1;
  });
}
