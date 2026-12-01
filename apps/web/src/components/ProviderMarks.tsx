import type { Provider } from '@mingle/contracts';
import { cx } from '../lib/format';
import codexIcon from '../assets/provider-marks/codex-app-mark.png';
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
 * Codex uses the app icon extracted with its alpha mask from OpenAI Academy's Codex 101 deck, slide 18:
 * https://d2xo500swnpgl1.cloudfront.net/uploads/oaiacademy/Codex-101-Introduction-Demo-32ffbb3c-85da-4da9-973d-5b39ea7d39fd-1773866180169.pdf#page=18
 * Marks are decorative here: the surrounding element carries the accessible name.
 */

const providerIcons = { codex: codexIcon, claude: claudeIcon, antigravity: antigravityIcon };

/** Renders one provider's mark. Size is applied in pixels when given; otherwise the class controls the box. */
export function ProviderLogo({ provider, className, size }: { provider: Provider; className?: string; size?: number }) {
  const box = size === undefined ? undefined : { width: size, height: size };
  if (provider === 'opencode') return <>
    {/* OpenCode's official files are ink-on-transparent; the light file is dark ink for light surfaces and the dark file is light ink. */}
    <img className={cx('provider-logo provider-logo--for-light', className)} src={openCodeLightIcon} alt="" draggable={false} style={box} />
    <img className={cx('provider-logo provider-logo--for-dark', className)} src={openCodeDarkIcon} alt="" draggable={false} style={box} />
  </>;
  return <img className={cx('provider-logo', className)} src={providerIcons[provider]} alt="" draggable={false} style={box} />;
}
