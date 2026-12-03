import type { Provider } from '@mingle/contracts';
import { cx } from '../lib/format';
import claudeIcon from '../assets/provider-marks/claude-icon.svg';
import antigravityIcon from '../assets/provider-marks/antigravity-icon__full-color.svg';
import openAiBlossomBlackIcon from '../assets/provider-marks/openai-monoblossom-black.svg';
import openAiBlossomWhiteIcon from '../assets/provider-marks/openai-monoblossom-white.svg';
import openCodeLightIcon from '../assets/provider-marks/opencode-logo-transparent-light.svg';
import openCodeDarkIcon from '../assets/provider-marks/opencode-logo-transparent-dark.svg';

/*
 * Provider marks. Vendor artwork is self-hosted under src/assets/provider-marks. OpenAI and Antigravity
 * canvases are cropped around the original paths so all marks use the same visual sizing:
 *   Claude: https://claude.com/icon.svg (linked from https://claude.com/)
 *   OpenCode: https://opencode.ai/brand/files/opencode-logo-transparent-{light,dark}.svg (https://opencode.ai/brand)
 *   Antigravity: https://antigravity.google/assets/image/brand/antigravity-icon__full-color.svg (https://antigravity.google/press)
 *   Codex (ChatGPT/OpenAI blossom): OpenAI's official logo kit, https://cdn.openai.com/brand/OpenAI-Logos-2025.zip,
 *   monoblossom SVGs OpenAI-black-monoblossom.svg and OpenAI-white-monoblossom.svg, stored as openai-monoblossom-{black,white}.svg.
 * Marks are decorative here: the surrounding element carries the accessible name.
 */

/** Ink-only marks that need a file per surface: the light file is used on light themes, the dark file on dark themes. */
const inkMarks: Partial<Record<Provider, { light: string; dark: string }>> = {
  // OpenAI's black blossom suits light surfaces; its white blossom suits dark surfaces.
  codex: { light: openAiBlossomBlackIcon, dark: openAiBlossomWhiteIcon },
  // OpenCode's official files are ink-on-transparent; the light file is dark ink for light surfaces and the dark file is light ink.
  opencode: { light: openCodeLightIcon, dark: openCodeDarkIcon },
};

const providerIcons: Partial<Record<Provider, string>> = { claude: claudeIcon, antigravity: antigravityIcon };

/** Renders one provider's mark. Size is applied in pixels when given; otherwise the class controls the box. */
export function ProviderLogo({ provider, className, size }: { provider: Provider; className?: string; size?: number }) {
  const box = size === undefined ? undefined : { width: size, height: size };
  const ink = inkMarks[provider];
  if (ink) return <>
    <img className={cx('provider-logo provider-logo--for-light', className)} src={ink.light} alt="" draggable={false} style={box} />
    <img className={cx('provider-logo provider-logo--for-dark', className)} src={ink.dark} alt="" draggable={false} style={box} />
  </>;
  return <img className={cx('provider-logo', className)} src={providerIcons[provider]} alt="" draggable={false} style={box} />;
}
