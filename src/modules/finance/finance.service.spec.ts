import { BadRequestException, ConflictException, GoneException, NotFoundException } from '@nestjs/common';
import { PaymentMethod, Role, TransactionDirection, TransactionType, UserStatus } from '@prisma/client';
import { validate } from 'class-validator';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RecordPaymentDto, TopUpWalletDto } from './dto/finance.dto';
import { FinanceService } from './finance.service';

describe('FinanceService (P5 Wallet & Ledger Unit Tests)', () => {
  let service: FinanceService;
  let mockPrisma: any;
  let mockNotifications: any;

  const owner = { id: 'admin-user-id', role: Role.SUPER_ADMIN, tokenVersion: 0, sessionId: 'sess-1' };

  beforeEach(() => {
    mockPrisma = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : Promise.all(cb))),
      user: { findUnique: jest.fn().mockResolvedValue({ status: UserStatus.ACTIVE, role: Role.SUPER_ADMIN }) },
      centerSettings: { findFirst: jest.fn().mockResolvedValue({ timezone: 'Asia/Tashkent' }) },
      idempotencyOperation: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'idem-1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      payment: { findUnique: jest.fn(), create: jest.fn(), findMany: jest.fn(), count: jest.fn() },
      transaction: { findUnique: jest.fn(), create: jest.fn(), findMany: jest.fn(), aggregate: jest.fn(), groupBy: jest.fn().mockResolvedValue([]), count: jest.fn() },
      parentWallet: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn(), update: jest.fn() },
      childParent: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      parent: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
      child: { findUnique: jest.fn() },
      activityLog: { create: jest.fn().mockResolvedValue({}) },
    };

    mockNotifications = {
      create: jest.fn().mockResolvedValue(undefined),
      emitRealtimeNotification: jest.fn(),
    };

    service = new FinanceService(mockPrisma as unknown as PrismaService, mockNotifications as unknown as NotificationsService);
  });

  describe('Family Top-Up & Idempotency', () => {
    it('creates Payment (childId=NULL), PAYMENT transaction, and credits ParentWallet atomically', async () => {
      mockPrisma.parent.findUnique.mockResolvedValue({ id: 'p1', userId: 'parent-user-id', user: { status: UserStatus.ACTIVE } });
      mockPrisma.payment.create.mockResolvedValue({
        id: 'pay-1',
        parentId: 'p1',
        childId: null,
        amount: 500_000,
        method: PaymentMethod.TRANSFER,
        note: 'Family deposit',
        idempotencyKey: 'topup-key-1234',
        paidAt: new Date('2026-11-25T10:00:00Z'),
        createdAt: new Date('2026-11-25T10:00:00Z'),
        parent: { id: 'p1', user: { fullName: 'Malika Aliyeva', phone: '+998901234567' } },
        child: null,
      });
      mockPrisma.transaction.create.mockResolvedValue({ id: 'tx-1' });
      mockPrisma.parentWallet.findUnique.mockResolvedValue(null);
      mockPrisma.parentWallet.upsert.mockResolvedValue({ netUZS: 500_000n });

      const result = await service.topUpWallet(
        {
          parentId: 'p1',
          amount: 500_000,
          method: PaymentMethod.TRANSFER,
          note: 'Family deposit',
          idempotencyKey: 'topup-key-1234',
        },
        owner,
      );

      expect(result.payment.childId).toBeNull();
      expect(result.payment.amount).toBe(500_000);
      expect(result.parentAccount).toEqual({ parentId: 'p1', net: 500_000, balance: 500_000, debt: 0 });
      expect(mockPrisma.transaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          parentId: 'p1',
          childId: null,
          paymentId: 'pay-1',
          type: TransactionType.PAYMENT,
          direction: TransactionDirection.IN,
          amount: 500_000,
        }),
      });
    });

    it('rejects top-up without creating partial rows if ledger insert fails', async () => {
      mockPrisma.parent.findUnique.mockResolvedValue({ id: 'p1', userId: 'parent-u1', user: { status: UserStatus.ACTIVE } });
      mockPrisma.payment.create.mockResolvedValue({ id: 'pay-fail' });
      mockPrisma.transaction.create.mockRejectedValue(new Error('ledger error'));

      await expect(
        service.topUpWallet(
          { parentId: 'p1', amount: 100_000, method: PaymentMethod.CASH, idempotencyKey: 'fail-key-123456' },
          owner,
        ),
      ).rejects.toThrow('ledger error');
      expect(mockNotifications.create).not.toHaveBeenCalled();
    });

    it('retires POST /charges with 410 Gone', () => {
      expect(() => service.retireLegacyCharge()).toThrow(GoneException);
    });
  });

  describe('Refunds & Cumulative Limits', () => {
    it('rejects refund exceeding original payment amount', async () => {
      mockPrisma.payment.findUnique.mockResolvedValue({
        id: 'pay-1',
        parentId: 'p1',
        childId: null,
        amount: 100_000,
        parent: { userId: 'parent-u1' },
      });
      mockPrisma.transaction.aggregate.mockResolvedValue({ _sum: { amount: 80_000 } });

      await expect(
        service.refund('pay-1', { amount: 30_000, note: 'Too much', idempotencyKey: 'refund-key-1234' }, owner),
      ).rejects.toThrow(BadRequestException);
      expect(mockPrisma.transaction.create).not.toHaveBeenCalled();
    });

    it('decrements ParentWallet and creates REFUND transaction linked via paymentId', async () => {
      mockPrisma.payment.findUnique.mockResolvedValue({
        id: 'pay-1',
        parentId: 'p1',
        childId: null,
        amount: 100_000,
        parent: { userId: 'parent-u1' },
      });
      mockPrisma.transaction.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
      mockPrisma.transaction.create.mockResolvedValue({
        id: 'refund-tx-1',
        parentId: 'p1',
        childId: null,
        paymentId: 'pay-1',
        appointmentId: null,
        assignmentId: null,
        reversesId: null,
        type: TransactionType.REFUND,
        direction: TransactionDirection.OUT,
        amount: 50_000,
        description: 'Refund for payment pay-1: Partial',
        occurredAt: new Date(),
        actorUserId: owner.id,
        createdAt: new Date(),
      });
      mockPrisma.parentWallet.findUnique.mockResolvedValue({ id: 'w-1', netUZS: 100_000n });
      mockPrisma.parentWallet.update.mockResolvedValue({ netUZS: 50_000n });

      const res = await service.refund(
        'pay-1',
        { amount: 50_000, note: 'Partial', idempotencyKey: 'refund-key-5678' },
        owner,
      );
      expect(res).toEqual(expect.objectContaining({ type: TransactionType.REFUND, amount: 50_000, reversesId: null }));
    });

    it('throws ConflictException when different refund body reuses committed key', async () => {
      mockPrisma.idempotencyOperation.findUnique.mockResolvedValue({
        requestHash: 'different-hash',
        status: 'COMPLETED',
        result: {},
      });
      await expect(
        service.refund('pay-1', { amount: 20_000, note: 'Changed', idempotencyKey: 'reused-refund-key' }, owner),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('allDebtors & ParentMyTransactions', () => {
    it('lists each indebted parent once with bounded meta pagination even with multiple siblings', async () => {
      mockPrisma.$queryRaw
        .mockResolvedValueOnce([
          { parentId: 'p-1', netUZS: '-150000', fullName: 'Ali Valiyev', phone: '+998901234567' },
        ])
        .mockResolvedValueOnce([{ total: 1 }]);
      mockPrisma.childParent.findMany.mockResolvedValue([
        { parentId: 'p-1', child: { id: 'c-1', firstName: 'Umar', lastName: 'Valiyev' } },
        { parentId: 'p-1', child: { id: 'c-2', firstName: 'Zuhra', lastName: 'Valiyeva' } },
      ]);

      const debtors = await service.allDebtors(1, 50);
      expect(debtors.items).toHaveLength(1);
      expect(debtors.meta).toEqual({ page: 1, limit: 50, total: 1, totalPages: 1 });
      expect(debtors.items[0]).toEqual(
        expect.objectContaining({
          parentId: 'p-1',
          debt: 150_000,
          balance: 0,
          children: expect.arrayContaining([
            expect.objectContaining({ id: 'c-1' }),
            expect.objectContaining({ id: 'c-2' }),
          ]),
        }),
      );
    });

    it('rejects unknown parentId strictly in stateForParent', async () => {
      mockPrisma.parent.findUnique.mockResolvedValue(null);
      await expect(service.stateForParent('missing-parent')).rejects.toThrow(NotFoundException);
    });

    it('excludes the newly inserted transactionId when backfilling a cold ParentWallet in applyWalletDeltaTx', async () => {
      mockPrisma.parentWallet.findUnique.mockResolvedValueOnce(null);
      mockPrisma.transaction.groupBy.mockResolvedValueOnce([
        { direction: TransactionDirection.OUT, _sum: { amount: 150_000 } },
      ]);
      mockPrisma.parentWallet.upsert.mockResolvedValueOnce({ netUZS: 50_000n });

      const result = await service.applyWalletDeltaTx(mockPrisma as never, 'p-1', 200_000n, 'tx-new-1');
      expect(mockPrisma.transaction.groupBy).toHaveBeenCalledWith({
        by: ['direction'],
        where: {
          parentId: 'p-1',
          id: { not: 'tx-new-1' },
          type: { not: TransactionType.EXPENSE },
        },
        _sum: { amount: true },
      });
      expect(mockPrisma.parentWallet.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ netUZS: 50_000n }),
        }),
      );
      expect(result).toEqual({ parentId: 'p-1', net: 50_000, balance: 50_000, debt: 0 });
    });

    it('resolves parent strictly by Parent.id in topUpWallet without findFirst OR fallback', async () => {
      mockPrisma.parent.findUnique.mockResolvedValueOnce(null);

      await expect(
        service.topUpWallet(
          {
            parentId: 'user-id-not-parent-id',
            amount: 100_000,
            method: PaymentMethod.CASH,
            idempotencyKey: 'strict-parent-topup-1',
          },
          owner,
        ),
      ).rejects.toThrow(NotFoundException);

      expect(mockPrisma.parent.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-id-not-parent-id' },
        select: { id: true, userId: true, user: { select: { status: true } } },
      });
      expect(mockPrisma.parent.findFirst).not.toHaveBeenCalled();
    });

    it('presents family-level payments safely when child is null in paymentById', async () => {
      mockPrisma.payment.findUnique.mockResolvedValueOnce({
        id: 'pay-family-1',
        parentId: 'parent-1',
        childId: null,
        amount: 300_000,
        method: PaymentMethod.CARD,
        note: 'Family deposit',
        idempotencyKey: 'fam-key-1234',
        paidAt: new Date('2026-11-25T05:00:00.000Z'),
        createdAt: new Date('2026-11-25T05:00:01.000Z'),
        parent: {
          id: 'parent-1',
          user: { fullName: 'Malika Aliyeva', phone: '+998903000001' },
        },
        child: null,
      });

      const presented = await service.paymentById('pay-family-1');
      expect(presented.child).toBeNull();
      expect(presented.payer).toEqual({
        id: 'parent-1',
        fullName: 'Malika Aliyeva',
        phone: '+998903000001',
      });
    });

    it('applies Asia/Tashkent date range bounds on payments and transactions queries', async () => {
      mockPrisma.payment.findMany.mockResolvedValueOnce([]);
      mockPrisma.payment.count.mockResolvedValueOnce(0);
      await service.payments('p-1', 'c-1', 1, 20, '2026-10-01', '2026-10-10');
      expect(mockPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            parentId: 'p-1',
            childId: 'c-1',
            paidAt: {
              gte: new Date('2026-09-30T19:00:00.000Z'),
              lte: new Date('2026-10-10T18:59:59.999Z'),
            },
          }),
        }),
      );

      mockPrisma.transaction.findMany.mockResolvedValueOnce([]);
      mockPrisma.transaction.count.mockResolvedValueOnce(0);
      await service.transactions('p-1', 'c-1', 1, 20, '2026-10-01', '2026-10-10');
      expect(mockPrisma.transaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            AND: expect.arrayContaining([
              { parentId: 'p-1' },
              { childId: 'c-1' },
            ]),
          }),
        }),
      );
    });
  });
});

describe('Finance DTO validation (P5)', () => {
  it('allows RecordPaymentDto without childId (optional) and enforces positive bounds', async () => {
    const dto = Object.assign(new RecordPaymentDto(), {
      parentId: 'a8098c1a-f86e-11da-bd1a-00112444be1e',
      amount: 2_000_000_000,
      method: PaymentMethod.CASH,
      note: '',
      idempotencyKey: 'payment-request-1',
    });
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it.each([
    ['parentId', { parentId: 'not-a-uuid' }],
    ['amount', { amount: 0 }],
    ['amount', { amount: -10 }],
    ['amount', { amount: 2_000_000_001 }],
    ['method', { method: 'BITCOIN' }],
    ['idempotencyKey', { idempotencyKey: 'short' }],
  ])('rejects invalid TopUpWalletDto field %s', async (property, bad) => {
    const base = {
      parentId: 'a8098c1a-f86e-11da-bd1a-00112444be1e',
      amount: 100_000,
      method: PaymentMethod.CASH,
      idempotencyKey: 'topup-request-1',
    };
    const dto = Object.assign(new TopUpWalletDto(), base, bad);
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === property)).toBe(true);
  });
});
