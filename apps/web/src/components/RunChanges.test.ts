import { describe, expect, it } from 'vitest';
import { initialDiffLimits } from './RunChanges';

describe('saved diff rendering budget', () => {
  it('shows small files whole and caps each file and the whole view', () => {
    expect(initialDiffLimits([10, 0, 5_000])).toEqual([10, 0, 200]);
    const limits = initialDiffLimits(Array.from({ length: 20 }, () => 500));
    expect(limits.reduce((sum, limit) => sum + limit, 0)).toBe(1_500);
    expect(limits.at(-1)).toBe(0);
  });
});
