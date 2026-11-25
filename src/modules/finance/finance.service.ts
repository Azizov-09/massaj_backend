import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  NotificationType,
  Prisma,
  Role,
  TransactionDirection,
  TransactionType,
  UserStatus,
} from '@prisma/client';
import { DomainErrorCode } from '../../common/errors/domain-codes';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { acquireCanonicalAdvisoryLocks, walletLockKey } from '../../common/idempotency/idempotency.util';
import { DEFAULT_CENTER_TIMEZONE, parseQueryRangeBound } from '../../common/time/center-time.util';
import { RequestUser } from '../../common/types/request-user.type';
import { toSafeMoneyNumber, walletNetToFinancialState } from '../../common/utils/money.util';
import { PrismaService } from '../../database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ParentTransactionsQueryDto, RecordPaymentDto, RefundDto, TopUpWalletDto } from './dto/finance.dto';
import {
  PAYMENT_SELECT,
  ParentAccountDto,
  PaymentDto,
  TRANSACTION_SELECT,
  presentPaymentDto,
  presentTransactionDto,
} from './presenters/finance.presenter';

export interface TopUpResultDto {
  payment: PaymentDto;
  parentAccount: ParentAccountDto;
}

@Injectable()
export class FinanceService {
  private readonly idempotency: IdempotencyService;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() idempotency?: IdempotencyService,
  ) {
    this.idempotency = idempotency ?? new IdempotencyService(prisma);
  }

  private async authorizeFinancialAdmin(actor: RequestUser | string): Promise<string> {
    if (typeof actor === 'string') return actor;
    if (actor.role !== Role.SUPER_ADMIN && actor.role !== Role.ADMIN) {
      throw new ForbiddenException({
        code: DomainErrorCode.FORBIDDEN,
        message: 'Ushbu moliya amali faqat markaz egasi (ADMIN / SUPER_ADMIN) uchun ruxsat etilgan',
      });
    }
    const dbUser = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { status: true, role: true },
    });
    if (!dbUser || dbUser.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException({
        code: DomainErrorCode.UNAUTHORIZED,
        message: 'Foydalanuvchi hisobi faol emas',
      });
    }
    if (dbUser.role !== Role.SUPER_ADMIN && dbUser.role !== Role.ADMIN) {
      throw new ForbiddenException({
        code: DomainErrorCode.FORBIDDEN,
        message: 'Ushbu moliya amali faqat markaz egasi uchun ruxsat etilgan',
      });
    }
    return actor.id;
  }

  /**
   * Race-free wallet balance mutation helper (caller must hold 1_wallet:<parentId> lock inside tx).
   */
  async applyWalletDeltaTx(
    tx: Prisma.TransactionClient,
    parentId: string,
    deltaUZS: bigint,
    transactionId: string,
  ): Promise<ParentAccountDto> {
    const existing = await tx.parentWallet.findUnique({
      where: { parentId },
      select: { id: true, netUZS: true },
    });

    let nextNet: bigint;
    if (!existing) {
      // Backfill prior legacy transactions (excluding the newly inserted transactionId) before applying delta
      const baseState = await this.computeLedgerNetBigInt(tx, parentId, transactionId);
      const created = await tx.parentWallet.upsert({
        where: { parentId },
        create: {
          parentId,
          netUZS: baseState + deltaUZS,
          version: 0,
          lastTransactionId: transactionId,
        },
        update: {
          netUZS: { increment: deltaUZS },
          version: { increment: 1 },
          lastTransactionId: transactionId,
        },
        select: { netUZS: true },
      });
      nextNet = created.netUZS;
    } else {
      const updated = await tx.parentWallet.update({
        where: { parentId },
        data: {
          netUZS: { increment: deltaUZS },
          version: { increment: 1 },
          lastTransactionId: transactionId,
        },
        select: { netUZS: true },
      });
      nextNet = updated.netUZS;
    }

    return {
      parentId,
      ...walletNetToFinancialState(nextNet),
    };
  }

  async readParentAccount(
    parentId: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<ParentAccountDto> {
    const wallet = await db.parentWallet.findUnique({
      where: { parentId },
      select: { netUZS: true },
    });
    if (wallet) {
      return {
        parentId,
        ...walletNetToFinancialState(wallet.netUZS),
      };
    }

    const netBigInt = await this.computeLedgerNetBigInt(db, parentId);
    return {
      parentId,
      ...walletNetToFinancialState(netBigInt),
    };
  }

  async topUpWallet(dto: TopUpWalletDto | RecordPaymentDto, actor: RequestUser | string): Promise<TopUpResultDto> {
    const actorId = await this.authorizeFinancialAdmin(actor);
    const maybeChildId = 'childId' in dto && dto.childId ? dto.childId : null;
    const normalizedNote = dto.note?.trim() ? dto.note.trim() : null;
    const paidAt = dto.paidAt ? new Date(dto.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime())) {
      throw new BadRequestException({
        code: DomainErrorCode.INVALID_DATE,
        message: "To'lov sanasi noto'g'ri",
      });
    }
    if (paidAt.getTime() > Date.now()) {
      throw new BadRequestException({
        code: DomainErrorCode.INVALID_DATE,
        message: "To'lov sanasi kelajakda bo'lishi mumkin emas",
      });
    }

    let postCommitNotification: { userId: string; payload: unknown } | null = null;

    const { response, replayed } = await this.idempotency.execute<TopUpResultDto>({
      scope: `user:${actorId}`,
      operationType: 'TOP_UP',
      clientKey: dto.idempotencyKey,
      normalizedPayload: {
        parentId: dto.parentId,
        childId: maybeChildId,
        amount: dto.amount,
        method: dto.method,
        note: normalizedNote,
        paidAt: dto.paidAt ? paidAt.toISOString() : null,
      },
      authorize: async () => {
        await this.authorizeFinancialAdmin(actor);
      },
      run: async (tx, idempotencyOperationId) => {
        await acquireCanonicalAdvisoryLocks(tx, [walletLockKey(dto.parentId)]);

        const parent = await tx.parent.findUnique({
          where: { id: dto.parentId },
          select: { id: true, userId: true, user: { select: { status: true } } },
        });
        if (!parent) {
          throw new NotFoundException({
            code: DomainErrorCode.PARENT_NOT_FOUND,
            message: 'Ota-ona profili topilmadi',
          });
        }

        if (maybeChildId) {
          const relation = await tx.childParent.findUnique({
            where: { childId_parentId: { childId: maybeChildId, parentId: parent.id } },
            select: { id: true },
          });
          if (!relation) {
            throw new BadRequestException({
              code: DomainErrorCode.VALIDATION_ERROR,
              message: "Ko'rsatilgan bola ushbu ota-onaga bog'lanmagan",
            });
          }
        }

        const payment = await tx.payment.create({
          data: {
            parentId: parent.id,
            childId: maybeChildId,
            amount: dto.amount,
            method: dto.method,
            note: normalizedNote,
            paidAt,
            idempotencyKey: dto.idempotencyKey,
          },
          select: PAYMENT_SELECT,
        });

        const ledgerTx = await tx.transaction.create({
          data: {
            parentId: parent.id,
            childId: maybeChildId,
            paymentId: payment.id,
            type: TransactionType.PAYMENT,
            direction: TransactionDirection.IN,
            amount: dto.amount,
            description: normalizedNote
              ? `Hisob to'ldirish (${dto.method}): ${normalizedNote}`
              : `Hisob to'ldirish (${dto.method})`,
            idempotencyKey: `payment:${dto.idempotencyKey}`,
            idempotencyOperationId,
            occurredAt: paidAt,
            actorUserId: actorId,
          },
        });

        const parentAccount = await this.applyWalletDeltaTx(
          tx,
          parent.id,
          BigInt(dto.amount),
          ledgerTx.id,
        );

        if (this.notifications) {
          const notif = await this.notifications.create(
            {
              userId: parent.userId,
              type: NotificationType.PAYMENT,
              title: "Hisob to'ldirildi",
              message: `Oilaviy hisobingizga ${dto.amount.toLocaleString()} UZS kirim qilindi.`,
              relatedEntity: 'Payment',
              relatedEntityId: payment.id,
              dedupeKey: `payment-received:${payment.id}`,
              allowSms: false,
            },
            tx,
          );
          if (notif) {
            postCommitNotification = { userId: parent.userId, payload: notif };
          }
        }

        await tx.activityLog.create({
          data: {
            userId: actorId,
            action: 'WALLET_TOP_UP',
            entity: 'Payment',
            entityId: payment.id,
            description: `Topped up parent ${parent.id} wallet by ${dto.amount} UZS (${dto.method})`,
            metadata: {
              parentId: parent.id,
              amount: dto.amount,
              method: dto.method,
              newBalance: parentAccount.balance,
              newDebt: parentAccount.debt,
            },
          },
        });

        return {
          response: {
            payment: presentPaymentDto(payment, ledgerTx.id),
            parentAccount,
          },
          resourceType: 'Payment',
          resourceId: payment.id,
        };
      },
    });

    if (!replayed && postCommitNotification && this.notifications) {
      const notif = postCommitNotification as { userId: string; payload: unknown };
      this.notifications.emitRealtimeNotification(notif.userId, notif.payload);
    }

    return response;
  }

  retireLegacyCharge(): never {
    throw new GoneException({
      code: DomainErrorCode.LEGACY_CHARGES_RETIRED,
      message:
        "To'g'ridan-to'g'ri sarf yozish (POST /charges) bekor qilingan. Sarf faqat POST /appointments/:id/attendance orqali yoziladi",
    });
  }

  async refund(paymentId: string, dto: RefundDto, actor: RequestUser | string) {
    const actorId = await this.authorizeFinancialAdmin(actor);
    const normalizedNote = dto.note?.trim() ? dto.note.trim() : null;
    const now = new Date();
    let postCommitNotification: { userId: string; payload: unknown } | null = null;

    const { response, replayed } = await this.idempotency.execute({
      scope: `user:${actorId}`,
      operationType: 'PAYMENT_REFUND',
      clientKey: dto.idempotencyKey,
      normalizedPayload: {
        paymentId,
        amount: dto.amount,
        note: normalizedNote,
      },
      authorize: async () => {
        await this.authorizeFinancialAdmin(actor);
      },
      run: async (tx, idempotencyOperationId) => {
        const paymentRef = await tx.payment.findUnique({
          where: { id: paymentId },
          select: { id: true, parentId: true, childId: true, amount: true, parent: { select: { userId: true } } },
        });
        if (!paymentRef) {
          throw new NotFoundException({
            code: DomainErrorCode.PAYMENT_NOT_FOUND,
            message: "To'lov topilmadi",
          });
        }

        await acquireCanonicalAdvisoryLocks(tx, [walletLockKey(paymentRef.parentId)]);

        // Re-check cumulative refund sum under wallet lock
        const agg = await tx.transaction.aggregate({
          where: {
            type: TransactionType.REFUND,
            OR: [
              { paymentId: paymentRef.id },
              { description: { startsWith: `Refund for payment ${paymentRef.id}` } },
            ],
          },
          _sum: { amount: true },
        });
        const alreadyRefunded = agg._sum.amount ?? 0;
        if (alreadyRefunded + dto.amount > paymentRef.amount) {
          throw new BadRequestException({
            code: DomainErrorCode.REFUND_LIMIT_EXCEEDED,
            message: "Qaytariladigan summa asl to'lov summasidan oshib ketdi",
          });
        }

        const refundTx = await tx.transaction.create({
          data: {
            parentId: paymentRef.parentId,
            childId: paymentRef.childId,
            paymentId: paymentRef.id,
            type: TransactionType.REFUND,
            direction: TransactionDirection.OUT,
            amount: dto.amount,
            description: `Refund for payment ${paymentRef.id}${normalizedNote ? `: ${normalizedNote}` : ''}`,
            idempotencyKey: `refund:${paymentRef.id}:${dto.idempotencyKey}`,
            idempotencyOperationId,
            occurredAt: now,
            actorUserId: actorId,
          },
          select: TRANSACTION_SELECT,
        });

        const parentAccount = await this.applyWalletDeltaTx(
          tx,
          paymentRef.parentId,
          -BigInt(dto.amount),
          refundTx.id,
        );

        if (this.notifications) {
          const notif = await this.notifications.create(
            {
              userId: paymentRef.parent.userId,
              type: NotificationType.PAYMENT,
              title: "To'lov qaytarildi",
              message: `${dto.amount.toLocaleString()} UZS miqdorida qaytarish (refund) amalga oshirildi.`,
              relatedEntity: 'Transaction',
              relatedEntityId: refundTx.id,
              dedupeKey: `refund:${refundTx.id}`,
              allowSms: false,
            },
            tx,
          );
          if (notif) {
            postCommitNotification = { userId: paymentRef.parent.userId, payload: notif };
          }
        }

        await tx.activityLog.create({
          data: {
            userId: actorId,
            action: 'PAYMENT_REFUNDED',
            entity: 'Transaction',
            entityId: refundTx.id,
            description: `Refunded ${dto.amount} UZS for payment ${paymentRef.id}`,
            metadata: {
              paymentId: paymentRef.id,
              parentId: paymentRef.parentId,
              amount: dto.amount,
              newBalance: parentAccount.balance,
              newDebt: parentAccount.debt,
            },
          },
        });

        return {
          response: {
            ...presentTransactionDto(refundTx),
            parentAccount,
          },
          resourceType: 'Transaction',
          resourceId: refundTx.id,
        };
      },
    });

    if (!replayed && postCommitNotification && this.notifications) {
      const notif = postCommitNotification as { userId: string; payload: unknown };
      this.notifications.emitRealtimeNotification(notif.userId, notif.payload);
    }

    return response;
  }

  async paymentById(id: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      select: PAYMENT_SELECT,
    });
    if (!payment) {
      throw new NotFoundException({
        code: DomainErrorCode.PAYMENT_NOT_FOUND,
        message: "To'lov topilmadi",
      });
    }
    return presentPaymentDto(payment);
  }

  async transactionById(id: string) {
    const tx = await this.prisma.transaction.findUnique({
      where: { id },
      select: TRANSACTION_SELECT,
    });
    if (!tx) {
      throw new NotFoundException({
        code: DomainErrorCode.NOT_FOUND,
        message: 'Tranzaksiya topilmadi',
      });
    }
    return presentTransactionDto(tx);
  }

  async payments(parentId?: string, childId?: string, page = 1, limit = 50, from?: string, to?: string) {
    const safeLimit = Math.min(100, Math.max(1, limit));
    const paidAtRange = await this.buildInstantRange(from, to);
    const where: Prisma.PaymentWhereInput = {
      parentId,
      childId,
      ...(paidAtRange ? { paidAt: paidAtRange } : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.payment.findMany({
        where,
        select: PAYMENT_SELECT,
        orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.payment.count({ where }),
    ]);
    return {
      items: items.map((item) => presentPaymentDto(item)),
      meta: { page, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
    };
  }

  async transactions(parentId?: string, childId?: string, page = 1, limit = 50, from?: string, to?: string) {
    const safeLimit = Math.min(100, Math.max(1, limit));
    const dateWhere = await this.buildTransactionDateFilter(from, to);
    const andFilters: Prisma.TransactionWhereInput[] = [];
    if (parentId) andFilters.push({ parentId });
    if (childId) andFilters.push({ childId });
    if (dateWhere) andFilters.push(dateWhere);
    const where: Prisma.TransactionWhereInput = andFilters.length ? { AND: andFilters } : {};

    const [items, total] = await this.prisma.$transaction([
      this.prisma.transaction.findMany({
        where,
        select: TRANSACTION_SELECT,
        orderBy: [{ occurredAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.transaction.count({ where }),
    ]);
    return {
      items: items.map((row) => presentTransactionDto(row)),
      meta: { page, limit: safeLimit, total, totalPages: Math.ceil(total / safeLimit) },
    };
  }

  async parentMyTransactions(userId: string, query: ParentTransactionsQueryDto) {
    const parent = await this.prisma.parent.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!parent) {
      throw new NotFoundException({
        code: DomainErrorCode.PARENT_NOT_FOUND,
        message: 'Ota-ona profili topilmadi',
      });
    }

    const safeLimit = Math.min(100, Math.max(1, query.limit));
    const dateWhere = await this.buildTransactionDateFilter(query.from, query.to);
    const where: Prisma.TransactionWhereInput = dateWhere
      ? { AND: [{ parentId: parent.id }, dateWhere] }
      : { parentId: parent.id };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.transaction.findMany({
        where,
        select: TRANSACTION_SELECT,
        orderBy: [{ occurredAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.transaction.count({ where }),
    ]);

    return {
      items: items.map((row) => presentTransactionDto(row)),
      meta: {
        page: query.page,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async stateForParent(parentId: string): Promise<ParentAccountDto> {
    const parent = await this.prisma.parent.findUnique({
      where: { id: parentId },
      select: { id: true },
    });
    if (!parent) {
      throw new NotFoundException({
        code: DomainErrorCode.PARENT_NOT_FOUND,
        message: 'Ota-ona profili topilmadi',
      });
    }
    return this.readParentAccount(parentId);
  }

  async allDebtors() {
    const [wallets, legacyGrouped] = await Promise.all([
      this.prisma.parentWallet.findMany({
        select: { parentId: true, netUZS: true },
      }),
      this.prisma.transaction.groupBy({
        by: ['parentId', 'direction'],
        where: { type: { not: TransactionType.EXPENSE }, parentId: { not: null } },
        _sum: { amount: true },
        orderBy: { parentId: 'asc' },
      }),
    ]);

    const walletParentIds = new Set(wallets.map((w) => w.parentId));
    const netByParent = new Map<string, bigint>();

    for (const wallet of wallets) {
      netByParent.set(wallet.parentId, wallet.netUZS);
    }

    for (const row of legacyGrouped) {
      if (!row.parentId || walletParentIds.has(row.parentId)) continue;
      const amount = BigInt(row._sum?.amount ?? 0);
      const current = netByParent.get(row.parentId) ?? 0n;
      netByParent.set(
        row.parentId,
        current + (row.direction === TransactionDirection.IN ? amount : -amount),
      );
    }

    const debtorRows = Array.from(netByParent.entries())
      .filter(([, net]) => net < 0n)
      .map(([parentId, net]) => ({
        parentId,
        debt: toSafeMoneyNumber(-net, 'debt'),
        balance: 0,
        net: toSafeMoneyNumber(net, 'net'),
      }))
      .sort((a, b) => b.debt - a.debt);

    if (debtorRows.length === 0) return [];

    const parents = await this.prisma.parent.findMany({
      where: { id: { in: debtorRows.map((d) => d.parentId) } },
      select: {
        id: true,
        user: { select: { fullName: true, phone: true } },
        children: {
          select: {
            child: { select: { id: true, firstName: true, lastName: true } },
          },
        },
      },
    });
    const parentMap = new Map(parents.map((p) => [p.id, p]));

    return debtorRows.map((d) => {
      const parent = parentMap.get(d.parentId);
      const children = (parent?.children ?? []).map(({ child }) => ({
        id: child.id,
        firstName: child.firstName,
        lastName: child.lastName,
        fullName: `${child.firstName} ${child.lastName}`.trim(),
      }));
      return {
        parentId: d.parentId,
        debt: d.debt,
        balance: d.balance,
        net: d.net,
        parent: parent
          ? {
              id: parent.id,
              fullName: parent.user.fullName,
              phone: parent.user.phone,
            }
          : null,
        children,
      };
    });
  }

  async parentBalance(parentId: string, user: RequestUser): Promise<ParentAccountDto> {
    this.assertFinancialRole(user);
    if (user.role === Role.PARENT) {
      const parent = await this.prisma.parent.findUnique({ where: { userId: user.id }, select: { id: true } });
      if (!parent || parent.id !== parentId) {
        throw new ForbiddenException({
          code: DomainErrorCode.FORBIDDEN,
          message: 'Boshqa oilaning hisobini ko‘rishga ruxsat yo‘q',
        });
      }
    }
    return this.stateForParent(parentId);
  }

  async financialSummary(parentId: string, user: RequestUser) {
    this.assertFinancialRole(user);
    if (user.role === Role.PARENT) {
      const parent = await this.prisma.parent.findUnique({ where: { userId: user.id }, select: { id: true } });
      if (!parent || parent.id !== parentId) {
        throw new ForbiddenException({
          code: DomainErrorCode.FORBIDDEN,
          message: 'Boshqa oilaning moliyaviy xulosasini ko‘rishga ruxsat yo‘q',
        });
      }
    }
    const [state, recentPayments, recentTransactions] = await Promise.all([
      this.stateForParent(parentId),
      this.prisma.payment.findMany({
        where: { parentId },
        select: PAYMENT_SELECT,
        orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
        take: 10,
      }),
      this.prisma.transaction.findMany({
        where: { parentId },
        select: TRANSACTION_SELECT,
        orderBy: [{ occurredAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
        take: 20,
      }),
    ]);
    return {
      ...state,
      recentPayments: recentPayments.map((p) => presentPaymentDto(p)),
      recentTransactions: recentTransactions.map((t) => presentTransactionDto(t)),
    };
  }

  async stateForChild(childId: string, user: RequestUser): Promise<ParentAccountDto[]> {
    this.assertFinancialRole(user);
    if (user.role === Role.PARENT) {
      const parentProfile = await this.prisma.parent.findUnique({ where: { userId: user.id }, select: { id: true } });
      if (!parentProfile) {
        throw new ForbiddenException({
          code: DomainErrorCode.FORBIDDEN,
          message: 'Ota-ona profili topilmadi',
        });
      }
      const relation = await this.prisma.childParent.findUnique({
        where: { childId_parentId: { childId, parentId: parentProfile.id } },
        select: { id: true },
      });
      if (!relation) {
        throw new ForbiddenException({
          code: DomainErrorCode.FORBIDDEN,
          message: "Boshqa oilaning bolasi hisobiga kirish taqiqlangan",
        });
      }
      return [await this.readParentAccount(parentProfile.id)];
    }

    const child = await this.prisma.child.findUnique({ where: { id: childId }, select: { id: true } });
    if (!child) {
      throw new NotFoundException({
        code: DomainErrorCode.CHILD_NOT_FOUND,
        message: 'Bola topilmadi',
      });
    }
    const relations = await this.prisma.childParent.findMany({
      where: { childId },
      orderBy: { isPrimary: 'desc' },
      select: { parentId: true },
    });
    return Promise.all(relations.map(({ parentId }) => this.readParentAccount(parentId)));
  }

  private async computeLedgerNetBigInt(
    db: Prisma.TransactionClient,
    parentId: string,
    excludeTransactionId?: string,
  ): Promise<bigint> {
    const grouped = await db.transaction.groupBy({
      by: ['direction'],
      where: {
        parentId,
        ...(excludeTransactionId ? { id: { not: excludeTransactionId } } : {}),
        type: { not: TransactionType.EXPENSE },
      },
      _sum: { amount: true },
    });
    let net = 0n;
    for (const row of grouped) {
      const sum = BigInt(row._sum?.amount ?? 0);
      net += row.direction === TransactionDirection.IN ? sum : -sum;
    }
    return net;
  }

  private async resolveTimeZone(): Promise<string> {
    const settings = await this.prisma.centerSettings.findFirst({
      orderBy: { createdAt: 'asc' },
      select: { timezone: true },
    });
    return settings?.timezone ?? DEFAULT_CENTER_TIMEZONE;
  }

  private async buildInstantRange(
    from?: string,
    to?: string,
  ): Promise<Prisma.DateTimeFilter | undefined> {
    if (!from && !to) return undefined;
    const tz = await this.resolveTimeZone();
    const fromBound = from ? parseQueryRangeBound(from, 'from', tz) : undefined;
    const toBound = to ? parseQueryRangeBound(to, 'to', tz) : undefined;
    if (fromBound && toBound && fromBound.utcInstant > toBound.utcInstant) {
      throw new BadRequestException({
        code: DomainErrorCode.INVALID_DATE_RANGE,
        message: "Boshlanish sanasi tugash sanasidan katta bo'lmasligi kerak",
      });
    }
    return {
      ...(fromBound ? { gte: fromBound.utcInstant } : {}),
      ...(toBound ? { lte: toBound.utcInstant } : {}),
    };
  }

  private async buildTransactionDateFilter(
    from?: string,
    to?: string,
  ): Promise<Prisma.TransactionWhereInput | undefined> {
    const range = await this.buildInstantRange(from, to);
    if (!range) return undefined;
    return {
      OR: [
        { occurredAt: range },
        { AND: [{ occurredAt: null }, { createdAt: range }] },
      ],
    };
  }

  private assertFinancialRole(user: RequestUser): void {
    const allowedRoles: Role[] = [Role.SUPER_ADMIN, Role.ADMIN, Role.PARENT];
    if (!allowedRoles.includes(user.role)) {
      throw new ForbiddenException({
        code: DomainErrorCode.FORBIDDEN,
        message: "Moliyaviy ma'lumotlar faqat markaz egasi va tegishli ota-ona uchun ochiq",
      });
    }
  }
}
