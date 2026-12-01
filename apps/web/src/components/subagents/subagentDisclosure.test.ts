import { describe, expect, it } from 'vitest';
import { reconcileSubagentDisclosure, setSubagentDisclosureExpanded, type SubagentDisclosureState, type SubagentSighting } from './subagentDisclosure';

const running = (key: string): SubagentSighting => ({ key, running: true });
const finished = (key: string): SubagentSighting => ({ key, running: false });

describe('subagent panel disclosure', () => {
  it('leaves work that was already running when a session is first shown collapsed', () => {
    const state = reconcileSubagentDisclosure(new Map(), 's1', [running('native:a'), finished('delegated:b')]);
    expect(state.get('s1')?.expanded).toBeNull();
  });

  it('expands for a running subagent summoned after the session was first shown', () => {
    let state: SubagentDisclosureState = reconcileSubagentDisclosure(new Map(), 's1', []);
    expect(state.get('s1')?.expanded).toBeNull();
    state = reconcileSubagentDisclosure(state, 's1', [running('native:a')]);
    expect(state.get('s1')?.expanded).toBe(true);
  });

  it('expands for a newly summoned delegated subagent as well as a native one', () => {
    let state = reconcileSubagentDisclosure(new Map(), 's1', [finished('native:a')]);
    state = setSubagentDisclosureExpanded(state, 's1', false);
    state = reconcileSubagentDisclosure(state, 's1', [finished('native:a'), running('delegated:d')]);
    expect(state.get('s1')?.expanded).toBe(true);
  });

  it('does not expand for finished subagents that appear for the first time', () => {
    let state = reconcileSubagentDisclosure(new Map(), 's1', [running('native:a')]);
    state = setSubagentDisclosureExpanded(state, 's1', false);
    state = reconcileSubagentDisclosure(state, 's1', [running('native:a'), finished('native:b')]);
    expect(state.get('s1')?.expanded).toBe(false);
  });

  it('keeps a manual collapse through routine progress on known subagents', () => {
    let state = reconcileSubagentDisclosure(new Map(), 's1', []);
    state = reconcileSubagentDisclosure(state, 's1', [running('native:a')]);
    state = setSubagentDisclosureExpanded(state, 's1', false);
    state = reconcileSubagentDisclosure(state, 's1', [finished('native:a')]);
    state = reconcileSubagentDisclosure(state, 's1', [finished('native:a')]);
    expect(state.get('s1')?.expanded).toBe(false);
  });

  it('re-expands on the next new summon after a manual collapse', () => {
    let state = reconcileSubagentDisclosure(new Map(), 's1', []);
    state = reconcileSubagentDisclosure(state, 's1', [running('native:a')]);
    state = setSubagentDisclosureExpanded(state, 's1', false);
    state = reconcileSubagentDisclosure(state, 's1', [running('native:a'), running('native:b')]);
    expect(state.get('s1')?.expanded).toBe(true);
  });

  it('keeps a manual expand when nothing new was summoned', () => {
    let state = reconcileSubagentDisclosure(new Map(), 's1', []);
    state = setSubagentDisclosureExpanded(state, 's1', true);
    state = reconcileSubagentDisclosure(state, 's1', [finished('native:a')]);
    expect(state.get('s1')?.expanded).toBe(true);
  });

  it('returns the same state when sightings are unchanged, so it can run on every render', () => {
    const first = reconcileSubagentDisclosure(new Map(), 's1', [running('native:a')]);
    const sameKeys = reconcileSubagentDisclosure(first, 's1', [finished('native:a')]);
    expect(sameKeys).toBe(first);
    expect(reconcileSubagentDisclosure(sameKeys, 's1', [])).toBe(sameKeys);
    const collapsed = setSubagentDisclosureExpanded(sameKeys, 's1', false);
    expect(collapsed).not.toBe(sameKeys);
    expect(setSubagentDisclosureExpanded(collapsed, 's1', false)).toBe(collapsed);
  });

  it('tracks each session independently and keeps its choice when the person switches back', () => {
    let state = reconcileSubagentDisclosure(new Map(), 'a', [running('native:a1')]);
    state = reconcileSubagentDisclosure(state, 'b', []);
    state = reconcileSubagentDisclosure(state, 'b', [running('native:b1')]);
    expect(state.get('b')?.expanded).toBe(true);
    expect(state.get('a')?.expanded).toBeNull();
    state = setSubagentDisclosureExpanded(state, 'b', false);
    state = reconcileSubagentDisclosure(state, 'a', [running('native:a1')]);
    expect(state.get('a')?.expanded).toBeNull();
    expect(state.get('b')?.expanded).toBe(false);
  });

  it('ignores an expand or collapse for a session that has not been reconciled', () => {
    const empty: SubagentDisclosureState = new Map();
    expect(setSubagentDisclosureExpanded(empty, 'missing', true)).toBe(empty);
  });
});
