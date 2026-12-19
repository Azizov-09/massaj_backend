import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CommitAttendanceDto } from '../../modules/appointments/dto/appointments.dto';
import { CreateChildDto, UpdateChildDto } from '../../modules/children/dto/children.dto';
import {
  ChildClinicalHistoryQueryDto, ClinicalListQueryDto, CreateAssessmentDto,
  CreateAttendanceDto, CreateProgressDto, UpdateAssessmentDto, UpdateProgressDto,
} from '../../modules/clinical/dto/clinical.dto';
import { RefundDto, TopUpWalletDto } from '../../modules/finance/dto/finance.dto';
import { CreateServiceAssignmentDto, ExtendServiceAssignmentDto } from '../../modules/service-assignments/dto/service-assignments.dto';
import { CreateServiceDto, UpdateServiceDto } from '../../modules/services/dto/service.dto';

type DtoConstructor = new () => object;
function hasFieldError(Dto: DtoConstructor, field: string, value: unknown): boolean {
  return validateSync(plainToInstance(Dto, { [field]: value }))
    .some(error => error.property === field);
}

describe('Form number DTO validation', () => {
  const numericFields: Array<[DtoConstructor, string, number]> = [
    [CreateServiceDto, 'price', 0], [UpdateServiceDto, 'price', 0],
    [CreateServiceDto, 'durationMinutes', 30], [UpdateServiceDto, 'durationMinutes', 30],
    [TopUpWalletDto, 'amount', 1], [RefundDto, 'amount', 1],
    [CreateServiceAssignmentDto, 'totalSessions', 1],
    [ExtendServiceAssignmentDto, 'additionalSessions', 1],
    [CommitAttendanceDto, 'expectedVersion', 0],
    [CreateAssessmentDto, 'movementScore', 1], [UpdateAssessmentDto, 'movementScore', 1],
  ];

  it.each(numericFields)('%p.%s rejects blank/boolean/structured values and accepts numbers', (Dto, field, valid) => {
    for (const invalid of ['', '   ', true, false, [], [valid], {}, 'NaN', 'Infinity', 0.5]) {
      expect({ field, value: invalid, invalid: hasFieldError(Dto, field, invalid) })
        .toMatchObject({ invalid: true });
    }
    expect(hasFieldError(Dto, field, valid)).toBe(false);
    expect(hasFieldError(Dto, field, String(valid))).toBe(false);
  });

  it('keeps nullable assessment scores and omitted numeric updates valid, but rejects null service values', () => {
    expect(validateSync(plainToInstance(UpdateServiceDto, {}))).toHaveLength(0);
    expect(validateSync(plainToInstance(UpdateAssessmentDto, { movementScore: null }))).toHaveLength(0);
    for (const field of ['durationMinutes', 'price']) expect(hasFieldError(UpdateServiceDto, field, null)).toBe(true);
  });

  it.each([
    [CreateServiceDto, 'price', -1], [CreateServiceDto, 'price', 2_000_000_001],
    [CreateServiceDto, 'durationMinutes', 0], [CreateServiceDto, 'durationMinutes', 481],
    [TopUpWalletDto, 'amount', 0], [TopUpWalletDto, 'amount', 2_000_000_001],
    [CreateServiceAssignmentDto, 'totalSessions', 0], [ExtendServiceAssignmentDto, 'additionalSessions', -1],
    [CreateAssessmentDto, 'movementScore', 0], [CreateAssessmentDto, 'movementScore', 6],
  ] as Array<[DtoConstructor, string, number]>)('%p.%s retains its numeric bounds', (Dto, field, value) => {
    expect(hasFieldError(Dto, field, value)).toBe(true);
  });
});

describe('Calendar validity in form DTO dates', () => {
  const dates: Array<[DtoConstructor, string]> = [
    [CreateChildDto, 'birthDate'], [UpdateChildDto, 'birthDate'],
    [TopUpWalletDto, 'paidAt'], [CreateAttendanceDto, 'date'],
    [CreateAssessmentDto, 'assessedAt'], [CreateProgressDto, 'occurredAt'], [UpdateProgressDto, 'occurredAt'],
    [ClinicalListQueryDto, 'from'], [ClinicalListQueryDto, 'to'],
    [ChildClinicalHistoryQueryDto, 'from'], [ChildClinicalHistoryQueryDto, 'to'],
  ];
  it.each(dates)('%p.%s rejects rolled-over dates and accepts real leap dates', (Dto, field) => {
    for (const invalid of ['2025-02-29', '2025-02-31', '2026-04-31T10:00:00.000Z']) {
      expect({ field, value: invalid, invalid: hasFieldError(Dto, field, invalid) })
        .toMatchObject({ invalid: true });
    }
    for (const valid of ['2024-02-29', '2024-02-29T10:00:00.000Z']) {
      expect(hasFieldError(Dto, field, valid)).toBe(false);
    }
  });
});
