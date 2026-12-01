import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProviderLogo } from './ProviderMarks';

/** Small official files are inlined as data URIs, so assert on decoded vendor colours and classes. */
const render = (provider: Parameters<typeof ProviderLogo>[0]['provider']) =>
  decodeURIComponent(renderToStaticMarkup(createElement(ProviderLogo, { provider, size: 16 })));

describe('ProviderLogo', () => {
  it('uses the official Claude mark colour and empty alt text', () => {
    const html = render('claude');
    expect(html).toContain('#D97757');
    expect(html).toContain('alt=""');
  });

  it('uses the official Antigravity full-colour mark file', () => {
    // This file is larger than the inline limit, so it is referenced by URL instead of inlined.
    const html = render('antigravity');
    expect(html.includes('antigravity-icon__full-color') || html.includes('#3186FF')).toBe(true);
  });

  it('provides ink files for light and dark surfaces and lets the theme choose one', () => {
    const html = render('opencode');
    const [light, dark] = html.split('provider-logo--for-dark');
    expect(html).toContain('provider-logo--for-light');
    expect(light).toContain('#1F1F1F');
    expect(dark).toContain('#EEEEEE');
  });

  it('renders Codex as the neutral glyph, not an OpenAI logo path', () => {
    const html = render('codex');
    expect(html.startsWith('<svg')).toBe(true);
    expect(html).not.toContain('<img');
    // The OpenAI blossom path begins with this coordinate sequence.
    expect(html).not.toContain('M304.246');
  });
});
