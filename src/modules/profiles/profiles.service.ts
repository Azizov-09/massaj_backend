import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Role, SpecialistStatus, UserStatus } from '@prisma/client';
import * as argon2 from 'argon2';
import { presentLinkedChild } from '../../common/presenters/child.presenter';
import { PrismaService } from '../../database/prisma.service';
import { RealtimeGateway } from '../../infrastructure/realtime/realtime.gateway';
import { normalizeUzbekPhone } from '../../common/utils/phone.util';
import { CreateParentDto, CreateSpecialistDto, UpdateParentDto, UpdateSpecialistDto } from './dto/profiles.dto';

@Injectable()
export class ProfilesService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly realtime?: RealtimeGateway,
  ) {}

  async createParent(dto: CreateParentDto, actorId: string) {
    let phone: string;
    try {
      phone = normalizeUzbekPhone(dto.phone);
    } catch {
      throw new BadRequestException({ field: 'phone', message: 'Phone must be a valid Uzbekistan phone number' });
    }
    const passwordHash = await argon2.hash(dto.password, { type: argon2.argon2id });
    const noteValue = dto.notes === undefined ? null : (dto.notes ?? null);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            fullName: dto.fullName,
            phone,
            role: Role.PARENT,
            passwordHash,
            parent: {
              create: {
                address: dto.address,
              },
            },
          },
          select: {
            id: true,
            fullName: true,
            phone: true,
            role: true,
            status: true,
            createdAt: true,
            parent: {
              select: {
                id: true,
                address: true,
                createdAt: true,
                updatedAt: true,
              },
            },
          },
        });

        await tx.notificationPreference.create({ data: { userId: user.id } });
        await tx.activityLog.create({
          data: {
            userId: actorId,
            action: 'PARENT_CREATED',
            entity: 'Parent',
            entityId: user.parent!.id,
            description: `Created parent profile for ${user.fullName}`,
            ...(dto.notes !== undefined ? { metadata: { notes: noteValue } } : {}),
          },
        });

        return {
          id: user.parent!.id,
          userId: user.id,
          address: user.parent!.address,
          notes: noteValue,
          childrenIds: [],
          createdAt: user.parent!.createdAt,
          updatedAt: user.parent!.updatedAt,
          user: {
            id: user.id,
            fullName: user.fullName,
            phone: user.phone,
            role: user.role,
            status: user.status,
            createdAt: user.createdAt,
          },
        };
      });
    } catch (error) {
      if (this.isUniqueError(error)) throw new ConflictException('Phone is already registered');
      throw error;
    }
  }

  async createSpecialist(dto: CreateSpecialistDto, actorId: string) {
    let phone: string;
    try {
      phone = normalizeUzbekPhone(dto.phone);
    } catch {
      throw new BadRequestException({ field: 'phone', message: 'Phone must be a valid Uzbekistan phone number' });
    }
    const passwordHash = await argon2.hash(dto.password, { type: argon2.argon2id });
    const workingDays = this.canonicalWorkingDays(dto.workingDays);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            fullName: dto.fullName,
            phone,
            role: Role.SPECIALIST,
            passwordHash,
            specialist: {
              create: {
                specialization: dto.specialization,
                experienceYears: dto.experienceYears,
                bio: dto.bio ?? null,
                workingDays,
              },
            },
          },
          select: {
            id: true,
            fullName: true,
            phone: true,
            role: true,
            status: true,
            createdAt: true,
            specialist: {
              select: {
                id: true,
                specialization: true,
                experienceYears: true,
                bio: true,
                workingDays: true,
                status: true,
                createdAt: true,
                updatedAt: true,
              },
            },
          },
        });

        await tx.notificationPreference.create({ data: { userId: user.id } });
        await tx.activityLog.create({
          data: {
            userId: actorId,
            action: 'SPECIALIST_CREATED',
            entity: 'Specialist',
            entityId: user.specialist!.id,
            description: `Created specialist profile for ${user.fullName}`,
          },
        });

        return {
          id: user.specialist!.id,
          userId: user.id,
          specialization: user.specialist!.specialization,
          experienceYears: user.specialist!.experienceYears,
          bio: user.specialist!.bio,
          workingDays: user.specialist!.workingDays,
          status: user.specialist!.status,
          createdAt: user.specialist!.createdAt,
          updatedAt: user.specialist!.updatedAt,
          user: {
            id: user.id,
            fullName: user.fullName,
            phone: user.phone,
            role: user.role,
            status: user.status,
            createdAt: user.createdAt,
          },
        };
      });
    } catch (error) {
      if (this.isUniqueError(error)) throw new ConflictException('Phone is already registered');
      throw error;
    }
  }

  async listParents(page: number, limit: number) {
    const where = { user: { status: { not: UserStatus.ARCHIVED } } };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.parent.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: { select: { id: true, fullName: true, phone: true, status: true, createdAt: true } },
          children: { select: { childId: true, isPrimary: true } },
          _count: { select: { children: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.parent.count({ where }),
    ]);
    const notesMap = await this.extractParentNotesMap(items.map((item) => item.id));
    return {
      items: items.map((item) => ({
        ...item,
        childrenIds: Array.isArray(item.children) ? item.children.map((c) => c.childId) : [],
        notes: notesMap.get(item.id) ?? null,
      })),
      meta: { page, limit, total },
    };
  }

  async listSpecialists(page: number, limit: number) {
    const where = { status: { not: SpecialistStatus.ARCHIVED } };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.specialist.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        include: {
          user: { select: { id: true, fullName: true, phone: true, status: true, createdAt: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.specialist.count({ where }),
    ]);
    return { items, meta: { page, limit, total } };
  }

  async getParent(id: string) {
    const parent = await this.prisma.parent.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, fullName: true, phone: true, status: true, createdAt: true } },
        children: {
          include: {
            child: {
              include: {
                parents: { select: { id: true, parentId: true, isPrimary: true } },
              },
            },
          },
        },
      },
    });
    if (!parent) throw new NotFoundException('Parent not found');
    const notesMap = await this.extractParentNotesMap([parent.id]);
    return {
      ...parent,
      parentId: parent.id,
      authUserId: parent.user.id,
      notes: notesMap.get(parent.id) ?? null,
      user: {
        ...parent.user,
        authUserId: parent.user.id,
      },
      children: parent.children.map((link) => presentLinkedChild(link)),
    };
  }

  async getSpecialist(id: string) {
    const specialist = await this.prisma.specialist.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, fullName: true, phone: true, status: true, createdAt: true } },
      },
    });
    if (!specialist) throw new NotFoundException('Specialist not found');
    return specialist;
  }

  async updateParent(id: string, dto: UpdateParentDto, actorId: string) {
    let phone: string | undefined;
    try {
      phone = dto.phone === undefined ? undefined : normalizeUzbekPhone(dto.phone);
    } catch {
      throw new BadRequestException({ field: 'phone', message: 'Phone must be a valid Uzbekistan phone number' });
    }

    try {
      let phoneChanged = false;
      const updated = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.parent.findUnique({
          where: { id },
          select: { userId: true, user: { select: { phone: true } } },
        });
        if (!existing) throw new NotFoundException('Parent not found');
        phoneChanged = Boolean(phone && (existing.user?.phone ? phone !== existing.user.phone : true));

        const parent = await tx.parent.update({
          where: { id },
          data: {
            address: dto.address,
            user:
              dto.fullName !== undefined || phone !== undefined
                ? {
                    update: {
                      fullName: dto.fullName,
                      phone,
                      ...(phoneChanged ? { tokenVersion: { increment: 1 } } : {}),
                    },
                  }
                : undefined,
          },
          include: {
            user: { select: { id: true, fullName: true, phone: true, status: true } },
          },
        });
        if (phoneChanged) {
          await tx.userSession.updateMany({
            where: { userId: existing.userId, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }
        const noteMetadata =
          dto.notes !== undefined ? { notes: dto.notes ?? null } : undefined;
        await tx.activityLog.create({
          data: {
            userId: actorId,
            action: phoneChanged ? 'PARENT_PHONE_UPDATED' : 'PARENT_UPDATED',
            entity: 'Parent',
            entityId: id,
            description: phoneChanged
              ? 'Updated parent phone number and revoked active sessions'
              : 'Updated parent profile',
            ...(noteMetadata ? { metadata: noteMetadata } : {}),
          },
        });
        return parent;
      });
      if (phoneChanged) {
        this.realtime?.disconnectUser(updated.user.id);
      }
      const notes =
        dto.notes !== undefined
          ? (dto.notes ?? null)
          : ((await this.extractParentNotesMap([id])).get(id) ?? null);
      return { ...updated, notes };
    } catch (error) {
      if (this.isUniqueError(error)) throw new ConflictException('Phone is already registered');
      throw error;
    }
  }

  async updateParentStatus(id: string, status: 'ACTIVE' | 'INACTIVE', actorId: string) {
    return this.transitionParentStatus(id, status, actorId, 'PARENT_STATUS_CHANGED');
  }

  async archiveParent(id: string, actorId: string) {
    return this.transitionParentStatus(id, UserStatus.ARCHIVED, actorId, 'PARENT_ARCHIVED');
  }

  async restoreParent(id: string, actorId: string) {
    const existing = await this.prisma.parent.findUnique({
      where: { id },
      select: { user: { select: { status: true } } },
    });
    if (!existing) throw new NotFoundException('Parent not found');
    if (existing.user.status !== UserStatus.ARCHIVED) {
      throw new ConflictException('Only an archived parent can be restored');
    }
    return this.transitionParentStatus(id, UserStatus.ACTIVE, actorId, 'PARENT_RESTORED');
  }

  async updateSpecialist(id: string, dto: UpdateSpecialistDto, actorId: string) {
    let phone: string | undefined;
    try {
      phone = dto.phone === undefined ? undefined : normalizeUzbekPhone(dto.phone);
    } catch {
      throw new BadRequestException({ field: 'phone', message: 'Phone must be a valid Uzbekistan phone number' });
    }
    const workingDays = this.canonicalWorkingDays(dto.workingDays);

    try {
      let phoneChanged = false;
      const updated = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.specialist.findUnique({
          where: { id },
          select: { userId: true, user: { select: { phone: true } } },
        });
        if (!existing) throw new NotFoundException('Specialist not found');
        phoneChanged = Boolean(phone && (existing.user?.phone ? phone !== existing.user.phone : true));

        const item = await tx.specialist.update({
          where: { id },
          data: {
            specialization: dto.specialization,
            experienceYears: dto.experienceYears,
            bio: dto.bio,
            workingDays,
            user:
              dto.fullName !== undefined || phone !== undefined
                ? {
                    update: {
                      fullName: dto.fullName,
                      phone,
                      ...(phoneChanged ? { tokenVersion: { increment: 1 } } : {}),
                    },
                  }
                : undefined,
          },
          include: {
            user: { select: { id: true, fullName: true, phone: true, status: true } },
          },
        });
        if (phoneChanged) {
          await tx.userSession.updateMany({
            where: { userId: existing.userId, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }
        await tx.activityLog.create({
          data: {
            userId: actorId,
            action: phoneChanged ? 'SPECIALIST_PHONE_UPDATED' : 'SPECIALIST_UPDATED',
            entity: 'Specialist',
            entityId: id,
            description: phoneChanged
              ? 'Updated specialist phone number and revoked active sessions'
              : 'Updated specialist profile',
          },
        });
        return item;
      });
      if (phoneChanged) {
        this.realtime?.disconnectUser(updated.user.id);
      }
      return updated;
    } catch (error) {
      if (this.isUniqueError(error)) throw new ConflictException('Phone is already registered');
      throw error;
    }
  }

  async updateSpecialistStatus(
    id: string,
    status: 'ACTIVE' | 'INACTIVE',
    actorId: string,
  ) {
    return this.transitionSpecialistStatus(id, status, actorId, 'SPECIALIST_STATUS_CHANGED');
  }

  async archiveSpecialist(id: string, actorId: string) {
    return this.transitionSpecialistStatus(id, SpecialistStatus.ARCHIVED, actorId, 'SPECIALIST_ARCHIVED');
  }

  async restoreSpecialist(id: string, actorId: string) {
    const existing = await this.prisma.specialist.findUnique({ where: { id }, select: { status: true } });
    if (!existing) throw new NotFoundException('Specialist not found');
    if (existing.status !== SpecialistStatus.ARCHIVED) {
      throw new ConflictException('Only an archived specialist can be restored');
    }
    return this.transitionSpecialistStatus(id, SpecialistStatus.ACTIVE, actorId, 'SPECIALIST_RESTORED');
  }

  async parentForUser(userId: string) {
    const parent = await this.prisma.parent.findUnique({
      where: { userId },
      include: { user: { select: { id: true, fullName: true, phone: true, status: true } } },
    });
    if (!parent) throw new NotFoundException('Parent profile not found');
    return {
      ...parent,
      parentId: parent.id,
      authUserId: parent.user.id,
      user: {
        ...parent.user,
        authUserId: parent.user.id,
      },
    };
  }

  async specialistForUser(userId: string, role?: Role) {
    const specialist = await this.prisma.specialist.findUnique({
      where: { userId },
      include: { user: { select: { id: true, fullName: true, phone: true, role: true, status: true } } },
    });
    if (!specialist) {
      if (role === Role.SUPER_ADMIN || role === Role.ADMIN) {
        throw new ConflictException({
          code: 'OWNER_SPECIALIST_LINK_REQUIRED',
          message: 'Owner account is not linked to a Specialist profile',
        });
      }
      throw new NotFoundException({
        code: 'SPECIALIST_PROFILE_NOT_FOUND',
        message: 'Specialist profile not found',
      });
    }
    return {
      ...specialist,
      specialistId: specialist.id,
      authUserId: specialist.user.id,
      user: {
        ...specialist.user,
        authUserId: specialist.user.id,
      },
    };
  }

  private isUniqueError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
  }

  private canonicalWorkingDays(workingDays: number[] | undefined): number[] | undefined {
    return workingDays === undefined ? undefined : [...workingDays].sort((left, right) => left - right);
  }

  private async extractParentNotesMap(parentIds: string[]): Promise<Map<string, string | null>> {
    const map = new Map<string, string | null>();
    if (parentIds.length === 0 || typeof this.prisma.activityLog?.findMany !== 'function') {
      return map;
    }
    const logs = await this.prisma.activityLog.findMany({
      where: {
        entity: 'Parent',
        entityId: { in: parentIds },
        action: { in: ['PARENT_CREATED', 'PARENT_UPDATED', 'PARENT_PHONE_UPDATED'] },
      },
      select: { entityId: true, metadata: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    for (const log of logs) {
      if (!log.entityId || map.has(log.entityId)) continue;
      if (log.metadata && typeof log.metadata === 'object' && !Array.isArray(log.metadata) && 'notes' in log.metadata) {
        const rawNotes = log.metadata.notes;
        map.set(log.entityId, typeof rawNotes === 'string' ? rawNotes : null);
      }
    }
    return map;
  }

  private async transitionSpecialistStatus(
    id: string,
    status: SpecialistStatus,
    actorId: string,
    action: string,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.specialist.findUnique({
        where: { id },
        select: { status: true, userId: true },
      });
      if (!existing) throw new NotFoundException('Specialist not found');
      if (existing.status === SpecialistStatus.ARCHIVED && action !== 'SPECIALIST_RESTORED') {
        throw new ConflictException('Archived specialist must be restored before changing status');
      }

      const userStatus =
        status === SpecialistStatus.ACTIVE
          ? UserStatus.ACTIVE
          : status === SpecialistStatus.INACTIVE
            ? UserStatus.INACTIVE
            : UserStatus.ARCHIVED;
      const revokedAt = new Date();
      const item = await tx.specialist.update({
        where: { id },
        data: {
          status,
          user: { update: { status: userStatus, tokenVersion: { increment: 1 } } },
        },
        include: {
          user: { select: { id: true, fullName: true, phone: true, status: true } },
        },
      });
      await tx.userSession.updateMany({
        where: { userId: existing.userId, revokedAt: null },
        data: { revokedAt },
      });
      await tx.activityLog.create({
        data: {
          userId: actorId,
          action,
          entity: 'Specialist',
          entityId: id,
          description: `Changed specialist status from ${existing.status} to ${status}`,
          metadata: { from: existing.status, to: status },
        },
      });
      return item;
    });
    this.realtime?.disconnectUser(updated.user.id);
    return updated;
  }

  private async transitionParentStatus(
    id: string,
    status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED',
    actorId: string,
    action: string,
  ) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.parent.findUnique({
        where: { id },
        select: { userId: true, user: { select: { status: true } } },
      });
      if (!existing) throw new NotFoundException('Parent not found');
      if (existing.user.status === UserStatus.ARCHIVED && action !== 'PARENT_RESTORED') {
        throw new ConflictException('Archived parent must be restored before changing status');
      }
      const item = await tx.parent.update({
        where: { id },
        data: {
          user: { update: { status, tokenVersion: { increment: 1 } } },
        },
        include: {
          user: { select: { id: true, fullName: true, phone: true, status: true } },
          _count: { select: { children: true, payments: true, transactions: true } },
        },
      });
      await tx.userSession.updateMany({
        where: { userId: existing.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await tx.activityLog.create({
        data: {
          userId: actorId,
          action,
          entity: 'Parent',
          entityId: id,
          description: `Changed parent status from ${existing.user.status} to ${status}`,
          metadata: { from: existing.user.status, to: status },
        },
      });
      return item;
    });
    this.realtime?.disconnectUser(updated.user.id);
    return updated;
  }
}
