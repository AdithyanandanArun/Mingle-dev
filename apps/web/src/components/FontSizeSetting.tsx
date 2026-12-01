import { useEffect, useRef, useState } from 'react';
import { Minus, Plus, RotateCcw } from 'lucide-react';
import { useMingle } from '../store/store';
import { api } from '../lib/api';
import { SettingRow } from './SettingRow';
import { InlineError } from './ui';
import './FontSizeSetting.css';

export const DEFAULT_FONT_SIZE = 14;
export const MIN_FONT_SIZE = 12;
export const MAX_FONT_SIZE = 18;

const clampSize = (value: number) => Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, value));

// Steps apply to the store at once so the workspace reflects each click, then the server save catches up.
// Clicks made while a save is in flight are coalesced into the latest value, so no step is lost.
// If a save fails, the store and the stepper roll back to the last value the server accepted.
export function FontSizeSetting({ htmlFor }: { htmlFor: string }) {
  const size = useMingle((s) => s.boot?.settings.fontSize ?? DEFAULT_FONT_SIZE);
  const [error, setError] = useState<string | null>(null);
  const desired = useRef(size);
  const confirmed = useRef(size);
  const running = useRef(false);
  const decreaseRef = useRef<HTMLButtonElement>(null);

  // Follow external changes (for example another window) while no save is in flight.
  useEffect(() => {
    if (running.current) return;
    desired.current = size;
    confirmed.current = size;
  }, [size]);

  const setStoreSize = (value: number) => {
    useMingle.setState((s) => (s.boot ? { boot: { ...s.boot, settings: { ...s.boot.settings, fontSize: value } } } : {}));
  };

  const flush = async () => {
    if (running.current) return;
    running.current = true;
    try {
      while (desired.current !== confirmed.current) {
        const target = desired.current;
        try {
          await api.updateSettings({ fontSize: target });
          confirmed.current = target;
          setError(null);
        } catch {
          desired.current = confirmed.current;
          setStoreSize(confirmed.current);
          setError(`Could not save text size. Reverted to ${confirmed.current} px.`);
          break;
        }
      }
    } finally {
      running.current = false;
    }
  };

  // Read the store rather than the rendered size so back-to-back clicks in one frame each count.
  const step = (delta: number) => {
    const next = clampSize((useMingle.getState().boot?.settings.fontSize ?? DEFAULT_FONT_SIZE) + delta);
    if (next !== (useMingle.getState().boot?.settings.fontSize ?? DEFAULT_FONT_SIZE)) request(next);
  };

  const request = (value: number) => {
    const next = clampSize(value);
    if (next === desired.current) return;
    desired.current = next;
    setStoreSize(next);
    void flush();
  };

  const reset = () => {
    request(DEFAULT_FONT_SIZE);
    // The reset button unmounts at the default size, so keep focus on the stepper.
    decreaseRef.current?.focus();
  };

  return (
    <SettingRow title="Font size" description="Text size across the workspace. Changes apply right away." htmlFor={htmlFor}>
      <div className="font-size-setting">
        <div className="font-size-setting__stepper" role="group" aria-label="Font size">
          <button ref={decreaseRef} type="button" className="font-size-setting__step" aria-label="Decrease font size" aria-disabled={size <= MIN_FONT_SIZE || undefined} onClick={() => step(-1)}>
            <Minus size={13} aria-hidden="true" />
          </button>
          <output id={htmlFor} className="font-size-setting__value" aria-live="polite">{size} px</output>
          <button type="button" className="font-size-setting__step" aria-label="Increase font size" aria-disabled={size >= MAX_FONT_SIZE || undefined} onClick={() => step(1)}>
            <Plus size={13} aria-hidden="true" />
          </button>
        </div>
        {size !== DEFAULT_FONT_SIZE ? <button type="button" className="font-size-setting__reset" onClick={reset}><RotateCcw size={12} aria-hidden="true" /> Reset</button> : null}
        {error ? <InlineError>{error}</InlineError> : null}
      </div>
    </SettingRow>
  );
}
