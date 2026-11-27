import { ValidationPipe } from '@nestjs/common';
import { Role } from '@prisma/client';
import { ChildrenService } from './children.service';
import { CreateChildDto } from './dto/children.dto';
import { CreateServiceDto } from '../services/dto/service.dto';
import { CreateParentDto } from '../profiles/dto/profiles.dto';
import { PrismaService } from '../../database/prisma.service';
import { AccessService } from '../../common/services/access.service';
import { RequestUser } from '../../common/types/request-user.type';

describe('ChildrenService Unit Tests', () => {
  let service: ChildrenService;
  let mockPrisma: any;
  let mockAccess: any;

  beforeEach(() => {
    mockPrisma = {
      $transaction: jest.fn(async (cb: any) => {
        if (typeof cb === 'function') {
          return cb(mockPrisma);
        }
        return Promise.all(cb);
      }),
      child: {
        create: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
      },
      activityLog: {
        create: jest.fn(),
      },
    };

    mockAccess = {
      assertChildAccess: jest.fn().mockResolvedValue(undefined),
    };

    service = new ChildrenService(
      mockPrisma as unknown as PrismaService,
      mockAccess as unknown as AccessService,
    );
  });

  describe('list', () => {
    it('returns standardized pagination metadata with totalPages', async () => {
      mockPrisma.child.findMany.mockResolvedValue([{ id: 'c1', firstName: 'Jasur' }]);
      mockPrisma.child.count.mockResolvedValue(25);

      const adminUser: RequestUser = { id: 'admin-1', role: Role.ADMIN, tokenVersion: 0 };
      const res = await service.list({ page: 1, limit: 10 }, adminUser);

      expect(res.meta).toEqual({
        page: 1,
        limit: 10,
        total: 25,
        totalPages: 3,
      });
      expect(res.items).toHaveLength(1);
    });

    it('searches child by parent name and phone number in OR condition', async () => {
      mockPrisma.child.findMany.mockResolvedValue([]);
      mockPrisma.child.count.mockResolvedValue(0);

      const adminUser: RequestUser = { id: 'admin-1', role: Role.ADMIN, tokenVersion: 0 };
      await service.list({ page: 1, limit: 10, search: '90123' }, adminUser);

      expect(mockPrisma.child.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([
              { firstName: { contains: '90123', mode: 'insensitive' } },
              { lastName: { contains: '90123', mode: 'insensitive' } },
              {
                parents: {
                  some: {
                    parent: {
                      user: {
                        OR: [
                          { fullName: { contains: '90123', mode: 'insensitive' } },
                          { phone: { contains: '90123' } },
                        ],
                      },
                    },
                  },
                },
              },
            ]),
          }),
        }),
      );
    });

    it('restricts child list for SPECIALIST to only children with clinical links', async () => {
      mockPrisma.child.findMany.mockResolvedValue([]);
      mockPrisma.child.count.mockResolvedValue(0);

      const specialistUser: RequestUser = { id: 'spec-u1', role: Role.SPECIALIST, tokenVersion: 0 };
      await service.list({ page: 1, limit: 10 }, specialistUser);

      expect(mockPrisma.child.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            AND: [
              {
                OR: [
                  { attendances: { some: { specialist: { userId: 'spec-u1' } } } },
                  { assessments: { some: { specialist: { userId: 'spec-u1' } } } },
                  { progressEntries: { some: { specialist: { userId: 'spec-u1' } } } },
                ],
              },
            ],
          }),
        }),
      );
    });
  });

  describe('get', () => {
    it('verifies access via AccessService before returning child details', async () => {
      mockPrisma.child.findUnique.mockResolvedValue({ id: 'c1', firstName: 'Ali' });
      const user: RequestUser = { id: 'u1', role: Role.SPECIALIST, tokenVersion: 0 };

      const res = await service.get('c1', user);
      expect(mockAccess.assertChildAccess).toHaveBeenCalledWith(user, 'c1');
      expect(res).toEqual({ id: 'c1', firstName: 'Ali' });
    });
  });

  describe('DTO normalization for B1/B2/B3 optional fields and single-word names', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    });

    it('accepts single-word child names and normalizes empty address/notes to null', async () => {
      const dto = await pipe.transform(
        {
          firstName: '  Ali ',
          lastName: '',
          birthDate: '2022-05-01',
          gender: 'MALE',
          address: '',
          notes: '   ',
        },
        { type: 'body', metatype: CreateChildDto },
      );
      expect(dto).toMatchObject({
        firstName: 'Ali',
        lastName: '',
        address: null,
        notes: null,
      });

      mockPrisma.child.create.mockResolvedValue({ id: 'child-single', ...dto });
      await service.create({ firstName: 'Ali', birthDate: '2022-05-01', gender: 'MALE' }, 'actor-1');
      expect(mockPrisma.child.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ firstName: 'Ali', lastName: '' }),
        }),
      );
    });

    it('normalizes empty CreateServiceDto.description and accepts CreateParentDto.notes', async () => {
      const serviceDto = await pipe.transform(
        { name: 'Bolalar massaji', description: '', durationMinutes: 30, price: 100000 },
        { type: 'body', metatype: CreateServiceDto },
      );
      expect(serviceDto.description).toBeNull();

      const parentDto = await pipe.transform(
        {
          fullName: 'Malika Aliyeva',
          phone: '+998901234567',
          password: 'StrongPassword123',
          address: '',
          notes: 'Allergiya yoq',
        },
        { type: 'body', metatype: CreateParentDto },
      );
      expect(parentDto.address).toBeNull();
      expect(parentDto.notes).toBe('Allergiya yoq');
    });
  });
});
