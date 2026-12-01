import type { CSSProperties } from 'react';
import type { Provider } from '@mingle/contracts';
import { cx } from '../lib/format';
import claudeIcon from '../assets/provider-marks/claude-icon.svg';
import antigravityIcon from '../assets/provider-marks/antigravity-icon__full-color.svg';
import openCodeLightIcon from '../assets/provider-marks/opencode-logo-transparent-light.svg';
import openCodeDarkIcon from '../assets/provider-marks/opencode-logo-transparent-dark.svg';

/*
 * Provider marks. Claude, OpenCode and Antigravity use the vendors' own files, self-hosted unchanged under
 * src/assets/provider-marks:
 *   Claude: https://claude.com/icon.svg (linked from https://claude.com/)
 *   OpenCode: https://opencode.ai/brand/files/opencode-logo-transparent-{light,dark}.svg (https://opencode.ai/brand)
 *   Antigravity: https://antigravity.google/assets/image/brand/antigravity-icon__full-color.svg (https://antigravity.google/press)
 * No Codex-specific product mark was found on OpenAI's own pages or in openai/codex, so Codex keeps the neutral
 * chevron glyph below. The OpenAI blossom is deliberately not used for Codex.
 * Marks are decorative here: the surrounding element carries the accessible name.
 */

export function CodexGlyph({ className, style }: { className?: string; style?: CSSProperties }) {
  return (
    <svg className={className} style={style} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M5.5 4 2 8l3.5 4M10.5 4 14 8l-3.5 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Renders one provider's mark. Size is applied in pixels when given; otherwise the class controls the box. */
export function ProviderLogo({ provider, className, size }: { provider: Provider; className?: string; size?: number }) {
  const box = size === undefined ? undefined : { width: size, height: size };
  if (provider === 'claude') return <img className={cx('provider-logo', className)} src={claudeIcon} alt="" draggable={false} style={box} />;
  if (provider === 'antigravity') return <img className={cx('provider-logo', className)} src={antigravityIcon} alt="" draggable={false} style={box} />;
  if (provider === 'opencode') return <>
    {/* OpenCode's official files are ink-on-transparent; the light file is dark ink for light surfaces and the dark file is light ink. */}
    <img className={cx('provider-logo provider-logo--for-light', className)} src={openCodeLightIcon} alt="" draggable={false} style={box} />
    <img className={cx('provider-logo provider-logo--for-dark', className)} src={openCodeDarkIcon} alt="" draggable={false} style={box} />
  </>;
  return <CodexGlyph className={cx('provider-logo', className)} style={box} />;
}
