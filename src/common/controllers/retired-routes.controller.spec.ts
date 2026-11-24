import { GoneException } from '@nestjs/common';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { RetiredRoutesController } from './retired-routes.controller';

describe('RetiredRoutesController', () => {
  let controller: RetiredRoutesController;

  beforeEach(() => {
    controller = new RetiredRoutesController();
  });

  const methods: (keyof RetiredRoutesController)[] = [
    'specialistChildren',
    'specialistChildrenLegacy',
    'specialistAttendances',
    'specialistAttendancesLegacy',
    'specialistAssessments',
    'specialistAssessmentsLegacy',
    'specialistProgress',
    'specialistProgressLegacy',
    'createSpecialist',
    'updateSpecialist',
    'updateSpecialistStatus',
    'archiveSpecialist',
    'restoreSpecialist',
    'createAdmin',
    'listAdmins',
    'getAdmin',
    'archiveAdmin',
    'activateAdmin',
    'deactivateAdmin',
    'restoreAdmin',
  ];

  it('remains protected by global JwtAuthGuard (not marked @Public)', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, RetiredRoutesController)).toBeUndefined();
    for (const method of methods) {
      expect(
        Reflect.getMetadata(IS_PUBLIC_KEY, RetiredRoutesController.prototype[method]),
      ).toBeUndefined();
    }
  });

  methods.forEach((method) => {
    it(`should throw GoneException (410) on ${String(method)}`, () => {
      expect(() => (controller as any)[method]()).toThrow(GoneException);
      try {
        (controller as any)[method]();
      } catch (err: any) {
        expect(err.getStatus()).toBe(410);
        expect(err.message).toContain('1 kishilik markaz modelida bekor qilingan');
      }
    });
  });
});
