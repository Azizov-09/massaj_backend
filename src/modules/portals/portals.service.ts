import { Injectable, NotFoundException } from '@nestjs/common';
import { DomainErrorCode } from '../../common/errors/domain-codes';
import { presentLinkedChild } from '../../common/presenters/child.presenter';
import { PrismaService } from '../../database/prisma.service';
import {
  ASSESSMENT_INCLUDE,
  ATTENDANCE_INCLUDE,
  PROGRESS_INCLUDE,
  presentAssessmentDto,
  presentAttendanceDto,
  presentProgressDto,
} from '../clinical/presenters/clinical.presenter';
import { ParentTransactionsQueryDto } from '../finance/dto/finance.dto';
import { FinanceService } from '../finance/finance.service';

@Injectable()
export class PortalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly finance: FinanceService,
  ) {}

  async parentId(userId: string): Promise<string> {
    const parent = await this.prisma.parent.findUnique({ where: { userId }, select: { id: true } });
    if (!parent) {
      throw new NotFoundException({
        code: DomainErrorCode.PARENT_NOT_FOUND,
        message: 'Ota-ona profili topilmadi',
      });
    }
    return parent.id;
  }

  async parentChildren(userId: string, page = 1, limit = 50) {
    const pid = await this.parentId(userId);
    const safePage = Math.max(1, Math.trunc(page));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
    const where = { parentId: pid };

    const [links, total] = await this.prisma.$transaction([
      this.prisma.childParent.findMany({
        where,
        include: {
          child: {
            include: {
              parents: { select: { id: true, parentId: true, isPrimary: true } },
            },
          },
        },
        orderBy: [{ child: { createdAt: 'desc' } }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.childParent.count({ where }),
    ]);

    return {
      items: links.map((link) => presentLinkedChild(link)),
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async parentAssessments(userId: string, page = 1, limit = 50) {
    const pid = await this.parentId(userId);
    const safePage = Math.max(1, Math.trunc(page));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
    const where = { child: { parents: { some: { parentId: pid } } } };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.assessment.findMany({
        where,
        include: ASSESSMENT_INCLUDE,
        orderBy: [{ assessedAt: 'desc' }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.assessment.count({ where }),
    ]);

    return {
      items: rows.map((row) => presentAssessmentDto(row)),
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async parentAttendances(userId: string, page = 1, limit = 50) {
    const pid = await this.parentId(userId);
    const safePage = Math.max(1, Math.trunc(page));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
    const where = { child: { parents: { some: { parentId: pid } } } };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.attendance.findMany({
        where,
        include: ATTENDANCE_INCLUDE,
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.attendance.count({ where }),
    ]);

    return {
      items: rows.map((row) => presentAttendanceDto(row)),
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async parentProgress(userId: string, page = 1, limit = 50) {
    const pid = await this.parentId(userId);
    const safePage = Math.max(1, Math.trunc(page));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
    const where = { child: { parents: { some: { parentId: pid } } } };

    const [rows, total] = await this.prisma.$transaction([
      this.prisma.progressEntry.findMany({
        where,
        include: PROGRESS_INCLUDE,
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.progressEntry.count({ where }),
    ]);

    return {
      items: rows.map((row) => presentProgressDto(row)),
      meta: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async parentPayments(userId: string, query?: Partial<ParentTransactionsQueryDto>) {
    const pid = await this.parentId(userId);
    const safePage = Math.max(1, Math.trunc(query?.page ?? 1));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(query?.limit ?? 50)));
    return this.finance.payments(pid, undefined, safePage, safeLimit, query?.from, query?.to);
  }

  async parentState(userId: string) {
    return this.finance.stateForParent(await this.parentId(userId));
  }

  parentTransactions(userId: string, query: ParentTransactionsQueryDto) {
    return this.finance.parentMyTransactions(userId, query);
  }
}
