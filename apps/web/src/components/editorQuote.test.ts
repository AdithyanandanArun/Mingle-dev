import { describe, expect, it } from 'vitest';
import { appendSelectionQuote, canQuoteIntoActiveDraft, formatSelectionQuote } from './editorQuote';

describe('editor selection quotes', () => {
  it('fences arbitrary selected text and includes a safely encoded path and line range', () => {
    const quote = formatSelectionQuote('src/a`b.ts', 4, 6, 'const marker = ````;\n<unsafe>');
    expect(quote).toContain('"src/a`b.ts"');
    expect(quote).toContain('(lines 4–6)');
    expect(quote).toContain('`````\nconst marker = ````;\n<unsafe>\n`````');
  });

  it('appends without replacing an existing draft', () => {
    expect(appendSelectionQuote('keep this', 'quote')).toBe('keep this\n\nquote');
    expect(appendSelectionQuote('keep this\n', 'quote')).toBe('keep this\n\nquote');
    expect(appendSelectionQuote('', 'quote')).toBe('quote');
  });

  it('only permits insertion into the exact active root session and editor scope', () => {
    const valid = { tabKey: 'file', tabProjectId: 'p1', tabSessionId: 's1', activeProjectId: 'p1', activeSessionId: 's1', centerTab: 'file', sessionProjectId: 'p1' };
    expect(canQuoteIntoActiveDraft(valid)).toBe(true);
    expect(canQuoteIntoActiveDraft({ ...valid, activeProjectId: 'p2' })).toBe(false);
    expect(canQuoteIntoActiveDraft({ ...valid, activeSessionId: 's2' })).toBe(false);
    expect(canQuoteIntoActiveDraft({ ...valid, centerTab: 'session' })).toBe(false);
    expect(canQuoteIntoActiveDraft({ ...valid, parentSessionId: 'parent' })).toBe(false);
    expect(canQuoteIntoActiveDraft({ ...valid, isGroupAnchor: true })).toBe(false);
  });
});
