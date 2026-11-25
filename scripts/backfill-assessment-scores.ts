import { Prisma, PrismaClient } from '@prisma/client';
import { assertSafeCliTarget } from './lib/cli-guard';

export const SCORE_FIELD_PAIRS = [
  ['movement', 'movementScore'],
  ['coordination', 'coordinationScore'],
  ['flexibility', 'flexibilityScore'],
  ['activityTolerance', 'activityToleranceScore'],
  ['sessionResponse', 'sessionResponseScore'],
] as const;

export function parseExactScore1To5(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[1-5]$/.test(trimmed)) return null;
  return Number(trimmed);
}

export async function backfillAssessmentScores(prisma: PrismaClient, apply: boolean) {
  const rows = await prisma.assessment.findMany({
    select: {
      id: true,
      movement: true,
      coordination: true,
      flexibility: true,
      activityTolerance: true,
      sessionResponse: true,
      movementScore: true,
      coordinationScore: true,
      flexibilityScore: true,
      activityToleranceScore: true,
      sessionResponseScore: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  let updatedRows = 0;
  let convertedFields = 0;
  let unknownFields = 0;
  const unknownSamples: Array<{ assessmentId: string; field: string; preview: string }> = [];

  const updates: Array<{ id: string; data: Prisma.AssessmentUpdateInput }> = [];

  for (const row of rows) {
    const patch: Prisma.AssessmentUpdateInput = {};
    let hasChange = false;

    for (const [textField, scoreField] of SCORE_FIELD_PAIRS) {
      if (row[scoreField] !== null) continue;
      const textVal = row[textField];
      if (textVal === null) continue;

      const parsed = parseExactScore1To5(textVal);
      if (parsed !== null) {
        patch[scoreField] = parsed;
        hasChange = true;
        convertedFields += 1;
      } else {
        unknownFields += 1;
        if (unknownSamples.length < 50) {
          unknownSamples.push({
            assessmentId: row.id,
            field: textField,
            preview: textVal.trim().slice(0, 40),
          });
        }
      }
    }

    if (hasChange) {
      updatedRows += 1;
      updates.push({ id: row.id, data: patch });
    }
  }

  if (apply && updates.length > 0) {
    await prisma.$transaction(async (tx) => {
      for (const item of updates) {
        await tx.assessment.update({
          where: { id: item.id },
          data: item.data,
        });
      }
    });
  }

  return {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    scannedRows: rows.length,
    rowsWithExactScores: updatedRows,
    convertedFields,
    unknownFields,
    unknownSamples,
  };
}

async function main(): Promise<void> {
  const cli = assertSafeCliTarget(process.argv.slice(2));
  const prisma = new PrismaClient();
  try {
    const summary = await backfillAssessmentScores(prisma, cli.apply);
    process.stdout.write(
      `${JSON.stringify({ database: cli.databaseName, host: cli.host, ...summary }, null, 2)}\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'backfill-assessment-scores failed'}\n`);
    process.exitCode = 1;
  });
}
