import { useEffect, useLayoutEffect, useRef } from 'react';
import { useMingle } from '../store/store';
import { loadDraft, saveDraft } from './conversationPersistence';

/** Keeps one composer's unsent text in browser storage across reloads. */
export function useDraftPersistence(sessionId: string): void {
  const draft = useMingle((s) => s.drafts[sessionId] ?? '');
  const hydrated = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (hydrated.current.has(sessionId)) return;
    hydrated.current.add(sessionId);
    if (!useMingle.getState().drafts[sessionId]) {
      try {
        const saved = loadDraft(sessionId);
        if (saved) useMingle.getState().setDraft(sessionId, saved);
      } catch { /* Private browser storage may be disabled or full. */ }
    }
  }, [sessionId]);
  useEffect(() => {
    if (!hydrated.current.has(sessionId)) return;
    const timer = window.setTimeout(() => {
      try { saveDraft(sessionId, draft); } catch { /* Drafts remain available in memory if browser storage fails. */ }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [sessionId, draft]);
  useEffect(() => {
    const flush = () => {
      const current = useMingle.getState().drafts[sessionId] ?? '';
      try { saveDraft(sessionId, current); } catch { /* Best effort lifecycle flush. */ }
    };
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
  }, [sessionId]);
}
