import { GoneException } from '@nestjs/common';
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
  ];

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
