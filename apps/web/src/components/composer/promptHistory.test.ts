import { describe, expect, it } from 'vitest';
import type { Message } from '@mingle/contracts';
import { promptHistoryIndexForKey, submittedPromptHistory } from './promptHistory';

const message = (id: string, sessionId: string, role: Message['role'], content: string): Message => ({
  id, sessionId, role, content, createdAt: '2026-01-01T00:00:00.000Z',
});

describe('submitted prompt history', () => {
  it('uses only non-empty user prompts from the requested session, newest first', () => {
    expect(submittedPromptHistory([
      message('1', 'a', 'user', 'first'),
      message('2', 'a', 'assistant', 'answer'),
      message('3', 'b', 'user', 'other session'),
      message('4', 'a', 'user', '  '),
      message('5', 'a', 'user', 'latest'),
      { ...message('6', 'a', 'user', 'internal handoff'), kind: 'subagent-result' },
    ], 'a')).toEqual(['latest', 'first']);
  });

  it('moves through older prompts and restores the draft position', () => {
    expect(promptHistoryIndexForKey('ArrowUp', -1, 2)).toBe(0);
    expect(promptHistoryIndexForKey('ArrowUp', 0, 2)).toBe(1);
    expect(promptHistoryIndexForKey('ArrowUp', 1, 2)).toBe(1);
    expect(promptHistoryIndexForKey('ArrowDown', 0, 2)).toBe(-1);
    expect(promptHistoryIndexForKey('ArrowDown', -1, 2)).toBe(-1);
    expect(promptHistoryIndexForKey('ArrowUp', -1, 0)).toBe(-1);
  });
});
