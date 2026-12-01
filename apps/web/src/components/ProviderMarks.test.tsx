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

  it('uses the official OpenAI blossom in black on light surfaces and white on dark surfaces', () => {
    const html = render('codex');
    const [light, dark] = html.split('provider-logo--for-dark');
    expect(html).toContain('provider-logo--for-light');
    // Inlined SVG attributes may be quoted with ' or &#x27; after static markup escaping.
    expect(light).toMatch(/fill=(?:"|'|&#x27;|&quot;)black/);
    expect(dark).toMatch(/fill=(?:"|'|&#x27;|&quot;)white/);
    expect(html).toContain('alt=""');
  });
});
