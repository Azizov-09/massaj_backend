/** Keep empty and non-numeric form values invalid instead of turning them into 0/1. */
export function transformNumberInput({ value }: { value: unknown }): unknown {
  if (value === null || value === undefined || typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return Number.NaN;
}
