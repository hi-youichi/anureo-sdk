import { HarnessSdkError } from '../errors';

/**
 * Validate the selected retention budget as a positive safe integer, using the caller's fallback
 * for an omitted value. Throw INVALID_PARAMS on failure.
 */
export function positive(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) throw new HarnessSdkError('INVALID_PARAMS');
  return result;
}
