import { describe, expect, it } from 'vitest';
import { matchingChangedPaths, nextDiffPath } from './changesNavigation';

describe('changes file navigation', () => {
  it('wraps forward and backward from the selected path', () => {
    const paths = ['a.ts', 'b.ts', 'c.ts'];
    expect(nextDiffPath(paths, 'c.ts', 1)).toBe('a.ts');
    expect(nextDiffPath(paths, 'a.ts', -1)).toBe('c.ts');
    expect(nextDiffPath(paths, 'missing.ts', 1)).toBe('a.ts');
  });

  it('does not offer navigation for fewer than two diffs', () => {
    expect(nextDiffPath([], null, 1)).toBeNull();
    expect(nextDiffPath(['only.ts'], null, -1)).toBeNull();
  });

  it('filters changed paths case insensitively', () => {
    expect(matchingChangedPaths(['src/App.tsx', 'README.md'], ' app ')).toEqual(['src/App.tsx']);
  });
});
