import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

const userIdentityInclude = {
  specialist: { select: { id: true, status: true } },
  parent: { select: { id: true } },
} satisfies Prisma.UserInclude;

export type UserWithIdentities = Prisma.UserGetPayload<{ include: typeof userIdentityInclude }>;

@Injectable()
export class AuthRepository {
  constructor(private readonly prisma: PrismaService) {}
  findUserByPhone(phone: string): Promise<UserWithIdentities | null> {
    return this.prisma.user.findUnique({ where: { phone }, include: userIdentityInclude });
  }
  findUserById(id: string): Promise<UserWithIdentities | null> {
    return this.prisma.user.findUnique({ where: { id }, include: userIdentityInclude });
  }
  updateUser(id: string, data: Prisma.UserUpdateInput): Promise<UserWithIdentities> {
    return this.prisma.user.update({ where: { id }, data, include: userIdentityInclude });
  }
}
