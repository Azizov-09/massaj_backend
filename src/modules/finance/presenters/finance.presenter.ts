import { PaymentMethod, Prisma, TransactionDirection, TransactionType } from '@prisma/client';

export interface ParentAccountDto {
  parentId: string;
  net: number;
  balance: number;
  debt: number;
}

export const PAYMENT_SELECT = {
  id: true,
  parentId: true,
  childId: true,
  amount: true,
  method: true,
  note: true,
  idempotencyKey: true,
  paidAt: true,
  createdAt: true,
  parent: {
    select: {
      id: true,
      user: { select: { fullName: true, phone: true } },
    },
  },
  child: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
    },
  },
} satisfies Prisma.PaymentSelect;

export type SelectedPaymentRow = Prisma.PaymentGetPayload<{ select: typeof PAYMENT_SELECT }>;

export interface PaymentDto {
  id: string;
  parentId: string;
  parentName: string;
  parentPhone: string;
  payer: { id: string; fullName: string; phone: string };
  childId: string | null;
  childName: string | null;
  child: { id: string; firstName: string; lastName: string; fullName: string } | null;
  amount: number;
  method: PaymentMethod;
  note: string | null;
  paidAt: string;
  date: string;
  createdAt: string;
  transactionId?: string;
}

export function presentPaymentDto(row: SelectedPaymentRow, transactionId?: string): PaymentDto {
  const paidIso = row.paidAt.toISOString();
  return {
    id: row.id,
    parentId: row.parentId,
    parentName: row.parent.user.fullName,
    parentPhone: row.parent.user.phone,
    payer: {
      id: row.parent.id,
      fullName: row.parent.user.fullName,
      phone: row.parent.user.phone,
    },
    childId: row.childId,
    childName: row.child ? `${row.child.firstName} ${row.child.lastName}`.trim() : null,
    child: row.child
      ? {
          id: row.child.id,
          firstName: row.child.firstName,
          lastName: row.child.lastName,
          fullName: `${row.child.firstName} ${row.child.lastName}`.trim(),
        }
      : null,
    amount: row.amount,
    method: row.method,
    note: row.note,
    paidAt: paidIso,
    date: paidIso,
    createdAt: row.createdAt.toISOString(),
    ...(transactionId ? { transactionId } : {}),
  };
}

export const TRANSACTION_SELECT = {
  id: true,
  parentId: true,
  childId: true,
  paymentId: true,
  appointmentId: true,
  assignmentId: true,
  reversesId: true,
  type: true,
  direction: true,
  amount: true,
  description: true,
  occurredAt: true,
  actorUserId: true,
  createdAt: true,
} satisfies Prisma.TransactionSelect;

export type SelectedTransactionRow = Prisma.TransactionGetPayload<{
  select: typeof TRANSACTION_SELECT;
}>;

export interface TransactionDto {
  id: string;
  parentId: string | null;
  childId: string | null;
  paymentId: string | null;
  appointmentId: string | null;
  assignmentId: string | null;
  reversesId: string | null;
  type: TransactionType;
  direction: TransactionDirection;
  amount: number;
  description: string;
  occurredAt: string;
  date: string;
  createdAt: string;
  createdBy: string;
}

export function presentTransactionDto(row: SelectedTransactionRow): TransactionDto {
  const effectiveDate = (row.occurredAt ?? row.createdAt).toISOString();
  return {
    id: row.id,
    parentId: row.parentId,
    childId: row.childId,
    paymentId: row.paymentId,
    appointmentId: row.appointmentId,
    assignmentId: row.assignmentId,
    reversesId: row.reversesId,
    type: row.type,
    direction: row.direction,
    amount: row.amount,
    description: row.description,
    occurredAt: effectiveDate,
    date: effectiveDate,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.actorUserId ?? 'system',
  };
}
