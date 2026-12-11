import { expect, it } from 'vitest';
import { findTerminalMatches } from './terminalSearch';

it('finds case-insensitive literal matches and their positions', () => {
  expect(findTerminalMatches([{ text: 'error: Error', isWrapped: false }], 'error')).toEqual([
    { row: 0, column: 0, length: 5 }, { row: 0, column: 7, length: 5 },
  ]);
});

it('matches across visual wraps but never across a real line break', () => {
  expect(findTerminalMatches([
    { text: 'hel', isWrapped: false }, { text: 'lo again', isWrapped: true }, { text: 'hello', isWrapped: false },
  ], 'hello', 3)).toEqual([{ row: 0, column: 0, length: 5 }, { row: 2, column: 0, length: 5 }]);
});

it('keeps spaces immediately before a visual wrap in the searchable text', () => {
  expect(findTerminalMatches([
    { text: 'word ', isWrapped: false }, { text: 'next', isWrapped: true },
  ], 'word next', 5)).toEqual([{ row: 0, column: 0, length: 9 }]);
});

it('uses original text offsets when Unicode case folding would expand a character', () => {
  expect(findTerminalMatches([{ text: 'İX', isWrapped: false }], 'x')).toEqual([{ row: 0, column: 1, length: 1 }]);
});

it('maps UTF-16 search offsets to xterm cell columns and widths', () => {
  expect(findTerminalMatches([{ text: 'A界😀B', isWrapped: false, columns: [0, 1, 3, 3, 5], cellWidths: [1, 2, 2, 2, 1] }], '😀B'))
    .toEqual([{ row: 0, column: 3, length: 3 }]);
  expect(findTerminalMatches([{ text: 'e\u0301', isWrapped: false, columns: [4, 4], cellWidths: [1, 1] }], 'e\u0301'))
    .toEqual([{ row: 0, column: 4, length: 1 }]);
});

it('caps very common matches at 5000', () => {
  expect(findTerminalMatches([{ text: 'x'.repeat(6005), isWrapped: false }], 'x')).toHaveLength(5000);
});

it('returns no matches for an empty query', () => {
  expect(findTerminalMatches([{ text: 'content', isWrapped: false }], '')).toEqual([]);
});
