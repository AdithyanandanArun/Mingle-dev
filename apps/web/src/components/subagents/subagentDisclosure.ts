import { useCallback, useState } from 'react';

/** One subagent as the session pane sees it: a stable key (native or delegated) and whether it is live right now. */
export interface SubagentSighting { key: string; running: boolean }

export interface SubagentDisclosureEntry {
  /** Every subagent this session's panel has already accounted for. A running key outside this set is a new summon. */
  readonly seen: ReadonlySet<string>;
  /** The last decision for the panel: true after a new summon or the person expanding it, false after collapsing; null before either. */
  readonly expanded: boolean | null;
}

/** Disclosure state for every session viewed in this app run, so switching away and back keeps each session's choice. */
export type SubagentDisclosureState = ReadonlyMap<string, SubagentDisclosureEntry>;

/**
 * Folds the current subagents of one session into its disclosure state.
 *
 * The first time a session is seen, whatever is already there (history, or work running before this view) is the baseline and
 * never opens the panel. After that, only a running subagent whose key was not seen before counts as a new summon and expands the
 * panel. Routine progress on known subagents, and finished subagents that appear for the first time, change nothing.
 * Returns the same map when nothing changed, so it is safe to call on every render.
 */
export function reconcileSubagentDisclosure(
  state: SubagentDisclosureState, sessionId: string, sightings: readonly SubagentSighting[],
): SubagentDisclosureState {
  const entry = state.get(sessionId);
  if (!entry) {
    const next = new Map(state);
    next.set(sessionId, { seen: new Set(sightings.map((item) => item.key)), expanded: null });
    return next;
  }
  const unseen: string[] = [];
  let summoned = false;
  for (const item of sightings) {
    if (entry.seen.has(item.key)) continue;
    unseen.push(item.key);
    if (item.running) summoned = true;
  }
  if (unseen.length === 0) return state;
  const next = new Map(state);
  next.set(sessionId, { seen: new Set([...entry.seen, ...unseen]), expanded: summoned ? true : entry.expanded });
  return next;
}

/** Records the person's own expand or collapse. Unknown sessions are left alone: reconcile always runs first. */
export function setSubagentDisclosureExpanded(
  state: SubagentDisclosureState, sessionId: string, expanded: boolean,
): SubagentDisclosureState {
  const entry = state.get(sessionId);
  if (!entry || entry.expanded === expanded) return state;
  const next = new Map(state);
  next.set(sessionId, { seen: entry.seen, expanded });
  return next;
}

/**
 * Keeps the disclosure state in the session pane, which stays mounted while the rail unmounts for subagent detail views.
 * Reconciling during render is the documented way to derive state from the latest sightings without an extra paint.
 */
export function useSubagentDisclosure(sessionId: string | undefined, sightings: readonly SubagentSighting[]) {
  const [state, setState] = useState<SubagentDisclosureState>(() => new Map());
  const reconciled = sessionId ? reconcileSubagentDisclosure(state, sessionId, sightings) : state;
  if (reconciled !== state) setState(reconciled);
  const setExpanded = useCallback((expanded: boolean) => {
    if (!sessionId) return;
    setState((previous) => setSubagentDisclosureExpanded(previous, sessionId, expanded));
  }, [sessionId]);
  return { expanded: sessionId ? reconciled.get(sessionId)?.expanded ?? null : null, setExpanded };
}
