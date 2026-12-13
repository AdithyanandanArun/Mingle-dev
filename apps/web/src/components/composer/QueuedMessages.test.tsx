import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { QueuedMessage } from '@mingle/contracts';
import { describe, expect, it } from 'vitest';
import { QueuedMessages } from './QueuedMessages';

const item = (overrides: Partial<QueuedMessage> = {}): QueuedMessage => ({
  id: 'queued-1', sessionId: 'ses_1', content: 'Send this next', intent: 'normal', skills: [], attachmentIds: [], contextRefs: [], createdAt: '2026-12-13T10:00:00.000Z', ...overrides,
});

const render = (items: QueuedMessage[]) => renderToStaticMarkup(createElement(QueuedMessages, { sessionId: 'ses_1', items, active: true }));

/** Returns the opening tag of the first button whose visible text matches, so its disabled state can be asserted. */
const buttonTag = (html: string, label: string) => {
  const start = html.indexOf(`>${label}</button>`);
  if (start < 0) return null;
  const open = html.lastIndexOf('<button', start);
  return html.slice(open, start);
};

describe('QueuedMessages', () => {
  it('shows an ordinary queued prompt with its send-now, edit and remove controls enabled', () => {
    const html = render([item()]);
    expect(html).toContain('Queued · sends after the current run');
    expect(html).not.toContain('Sending…');
    expect(buttonTag(html, 'Interrupt and send')).not.toContain('disabled');
    expect(html).toContain('aria-label="Edit queued message"');
    expect(html).not.toMatch(/aria-label="Edit queued message"[^>]*disabled/);
    expect(html).not.toMatch(/aria-label="Remove queued message"[^>]*disabled/);
  });

  it('shows a dispatching prompt as sending and disables send-now, edit and remove', () => {
    const html = render([item({ dispatching: true })]);
    expect(html).toContain('Sending… · interrupting the current run');
    expect(html).not.toContain('sends after the current run');
    expect(buttonTag(html, 'Sending…')).toContain('disabled');
    expect(html).toMatch(/aria-label="Edit queued message"[^>]*disabled/);
    expect(html).toMatch(/aria-label="Remove queued message"[^>]*disabled/);
  });
});
