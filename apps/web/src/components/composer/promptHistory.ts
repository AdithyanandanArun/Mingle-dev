import type { Message } from '@mingle/contracts';

/** Returns submitted human prompts in newest-first order for one session. */
export function submittedPromptHistory(messages: Message[], sessionId: string): string[] {
  return messages
    .filter((message) => message.sessionId === sessionId && message.role === 'user' && !message.kind && message.content.trim())
    .slice()
    .reverse()
    .map((message) => message.content);
}

export function promptHistoryIndexForKey(key: 'ArrowUp' | 'ArrowDown', index: number, count: number): number {
  if (count === 0) return -1;
  if (key === 'ArrowUp') return Math.min(count - 1, index + 1);
  return Math.max(-1, index - 1);
}
