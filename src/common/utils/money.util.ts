import { TransactionDirection, TransactionType } from '@prisma/client';

export const MAX_SINGLE_MONEY_UZS = 2_000_000_000;

export interface LedgerRow { amount: number; direction: TransactionDirection; type: TransactionType; parentId: string | null; }
export interface FinancialState { net: number; balance: number; debt: number; }

export function toSafeMoneyNumber(value: bigint | number, label = 'amount'): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${label} exceeds JavaScript safe integer range`);
    }
    return value;
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error(`${label} BigInt exceeds Number.isSafeInteger JSON serialization boundary`);
  }
  return Number(value);
}

export function walletNetToFinancialState(netUZS: bigint): FinancialState {
  const net = toSafeMoneyNumber(netUZS, 'ParentWallet.netUZS');
  return { net, balance: Math.max(net, 0), debt: Math.max(-net, 0) };
}

export function calculateFinancialState(rows: readonly LedgerRow[], parentId: string): FinancialState {
  const netBigInt = rows
    .filter((row) => row.parentId === parentId && row.type !== TransactionType.EXPENSE)
    .reduce(
      (total, row) => total + BigInt(row.direction === TransactionDirection.IN ? row.amount : -row.amount),
      0n,
    );
  return walletNetToFinancialState(netBigInt);
}

export function assertPositiveMoney(amount: number): void {
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_SINGLE_MONEY_UZS) {
    throw new Error(`Amount must be a positive safe integer in UZS up to ${MAX_SINGLE_MONEY_UZS}`);
  }
}
