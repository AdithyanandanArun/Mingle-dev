import { describe, expect, it } from 'vitest';
import { nativeModeForPolicy, parseAntigravityMetadata, policiesForNativeModes } from './metadata.js';

const ALL_POLICIES = ['supervised', 'balanced', 'full-access'];

function modeResponse(modes: string[]) {
  return {
    configOptions: [
      { id: 'model', category: 'model', currentValue: 'gemini-4-hydrogen', options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }] },
      { id: 'mode', category: 'mode', currentValue: modes[0], options: modes.map((value) => ({ value })) },
    ],
  };
}

describe('Antigravity native permission modes', () => {
  it('offers every Mingle policy for legacy and agy 1.5 mode ids', () => {
    expect(policiesForNativeModes(['default', 'auto_edit', 'yolo'])).toEqual(ALL_POLICIES);
    expect(policiesForNativeModes(['default', 'accept-edits', 'auto', 'plan'])).toEqual(ALL_POLICIES);
  });

  it('offers only Supervised when a runtime advertises only default', () => {
    expect(policiesForNativeModes(['default'])).toEqual(['supervised']);
    expect(policiesForNativeModes([])).toEqual([]);
  });

  it('prefers legacy ids and falls back to the renamed agy 1.5 ids', () => {
    expect(nativeModeForPolicy('supervised', ['default', 'accept-edits', 'auto'])).toBe('default');
    expect(nativeModeForPolicy('balanced', ['auto_edit', 'accept-edits'])).toBe('auto_edit');
    expect(nativeModeForPolicy('balanced', ['accept-edits'])).toBe('accept-edits');
    expect(nativeModeForPolicy('full-access', ['yolo', 'auto'])).toBe('yolo');
    expect(nativeModeForPolicy('full-access', ['auto'])).toBe('auto');
  });

  it('returns no native mode when the runtime lacks one for the policy', () => {
    expect(nativeModeForPolicy('full-access', ['default', 'accept-edits'])).toBeUndefined();
    expect(nativeModeForPolicy('balanced', ['default', 'auto'])).toBeUndefined();
  });

  it('never maps Mingle Auto to a native mode', () => {
    expect(nativeModeForPolicy('auto', ['default', 'accept-edits', 'auto', 'yolo'])).toBeUndefined();
  });

  it('publishes model policies from the advertised native modes', () => {
    expect(parseAntigravityMetadata('1.5.30', modeResponse(['default', 'accept-edits', 'auto', 'plan'])).models[0]?.policies).toEqual(ALL_POLICIES);
    expect(parseAntigravityMetadata('1.4.1', modeResponse(['default', 'auto_edit', 'yolo'])).models[0]?.policies).toEqual(ALL_POLICIES);
    expect(parseAntigravityMetadata('1.5.30', modeResponse(['default'])).models[0]?.policies).toEqual(['supervised']);
  });
});
