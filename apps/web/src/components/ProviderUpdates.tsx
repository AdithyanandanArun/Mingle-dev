import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, RefreshCw, X } from 'lucide-react';
import type { ProviderUpdateInfo } from '@mingle/contracts';
import { api, errorMessage } from '../lib/api';
import { PROVIDER_NAMES } from '../lib/providers';
import { Button } from './ui';
import { copyText } from '../lib/clipboard';
import { executableSetting } from './ProviderExecutableSetting';
import { useMingle } from '../store/store';

const names = PROVIDER_NAMES as Record<string, string>;
export function ProviderUpdates({ noticeOnly = false, showNotice = true }: { noticeOnly?: boolean; showNotice?: boolean }) {
  const readGeneration = useRef(0);
  const [rows, setRows] = useState<ProviderUpdateInfo[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [completed, setCompleted] = useState<ProviderUpdateInfo[]>([]);
  const load = useCallback(async (signal?: AbortSignal) => {
    const generation = ++readGeneration.current;
    try { const result = await api.providerUpdates(signal); if (!Array.isArray(result.providers)) throw new Error('Provider update status is unavailable. Check again in Settings.'); if (!signal?.aborted && generation === readGeneration.current) { setRows(result.providers); setErrors((old) => ({ ...old, load: '' })); } }
    catch (error) { if (!signal?.aborted && generation === readGeneration.current) setErrors((old) => ({ ...old, load: errorMessage(error) })); }
  }, []);
  useEffect(() => { const controller = new AbortController(); const refresh = () => void load(controller.signal); refresh(); window.addEventListener('mingle:provider-updates-changed', refresh); return () => { controller.abort(); window.removeEventListener('mingle:provider-updates-changed', refresh); }; }, [load]);

  const refresh = async (provider?: ProviderUpdateInfo['provider']) => {
    setBusy(provider ?? 'all'); setErrors({});
    try {
      const result = await api.checkProviderUpdates(provider);
      if ('providers' in result) setRows(result.providers);
      else await load();
    } catch (error) { setErrors((old) => ({ ...old, [provider ?? 'load']: errorMessage(error) })); }
    finally { setBusy(null); }
  };
  const dismiss = async (row: ProviderUpdateInfo) => {
    if (!row.latestVersion) return;
    try { await api.dismissProviderUpdate(row.provider, row.latestVersion); } catch (error) { setErrors((old) => ({ ...old, [row.provider]: errorMessage(error) })); return; }
    window.dispatchEvent(new Event('mingle:provider-updates-changed'));
    setRows((current) => current.map((item) => item.provider === row.provider ? { ...item, dismissed: true } : item));
  };
  const update = async (row: ProviderUpdateInfo) => {
    setBusy(row.provider); setErrors({});
    try {
      const result = await api.applyProviderUpdate(row.provider, row.installedVersion);
      readGeneration.current++; setRows((current) => current.map((item) => item.provider === row.provider ? result : item));
      if (result.status === 'updated') setCompleted((current) => [result, ...current.filter((item) => item.provider !== row.provider)]);
      if (result.status === 'failed') setErrors((old) => ({ ...old, [row.provider]: result.message }));
    } catch (error) { setErrors((old) => ({ ...old, [row.provider]: errorMessage(error) })); }
    finally { setBusy(null); await load(); await useMingle.getState().refreshNow(); }
  };
  const restore = async (row: ProviderUpdateInfo) => {
    if (row.previousExecutable === undefined || busy !== null) return;
    setBusy(row.provider); setErrors({});
    let restored = false;
    try {
      await api.updateSettings({ [executableSetting(row.provider)]: row.previousExecutable });
      restored = true;
      await useMingle.getState().refreshNow();
      await api.refreshProviders();
      await api.checkProviderUpdates(row.provider);
      await useMingle.getState().refreshNow();
      await load();
    } catch (error) { setErrors((old) => ({ ...old, [row.provider]: restored ? `Previous installation selected, but provider refresh failed: ${errorMessage(error)}` : errorMessage(error) })); }
    finally { setBusy(null); }
  };
  const available = rows.filter((row) => !row.dismissed && (row.status === 'available' || row.status === 'updating'
    || (row.status === 'failed' && Boolean(errors[row.provider]))));
  return <>
    {noticeOnly && showNotice && (available.length || completed.length) ? <div className="provider-update-notices">
      {available.map((row) => <aside className="update-notice provider-update-notice" role="status" key={row.provider}>
        <span className="update-notice__icon"><Download size={15} /></span>
        <div className="update-notice__body"><div className="update-notice__header"><strong>{names[row.provider] ?? row.provider} update</strong><span className="update-notice__version">{row.latestVersion}</span></div>
          {busy === row.provider || row.status === 'updating'
            ? <p>{row.progress || 'Installing and verifying the provider…'}</p>
            : !errors[row.provider] ? <p>{row.method === 'unsupported' ? (row.instructions || row.message) : row.message}</p> : null}
          {errors[row.provider] ? <p className="provider-updates__error" role="alert">{errors[row.provider]}</p> : null}
        </div>
        <div className="update-notice__actions">
          {row.method === 'native' || row.method === 'managed' ? <button type="button" className="update-notice__button" disabled={busy !== null || row.status === 'updating'} onClick={() => void update(row)}>{busy === row.provider || row.status === 'updating' ? 'Updating…' : 'Update'}</button> : <button type="button" className="update-notice__button" onClick={() => void copyText(row.instructions ?? row.message).then(() => useMingle.getState().toast('success', 'Update instructions copied.')).catch((error) => setErrors((old) => ({ ...old, [row.provider]: errorMessage(error) })))}><Copy size={13} /> Copy</button>}
          <button type="button" className="update-notice__dismiss" disabled={busy === row.provider || row.status === 'updating'} aria-label={`Dismiss ${row.provider} update`} onClick={() => void dismiss(row)}><X size={15} /></button>
        </div>
      </aside>)}
      {completed.map((row) => <aside className="update-notice update-notice--complete" role="status" key={`done-${row.provider}`}>
        <span className="update-notice__icon"><Check size={15} /></span><div className="update-notice__body"><div className="update-notice__header"><strong>{names[row.provider] ?? row.provider} updated</strong><span className="update-notice__version">{row.installedVersion}</span></div><p>{row.message}</p></div>
        <button type="button" className="update-notice__dismiss" aria-label={`Dismiss ${row.provider} update complete`} onClick={() => setCompleted((current) => current.filter((item) => item.provider !== row.provider))}><X size={15} /></button>
      </aside>)}
    </div> : null}
    {!noticeOnly ? <section className="provider-updates" aria-label="Provider CLI updates">
      <header><div><h2>Provider CLI updates</h2><p>Checks use public release metadata. Updates only run after you choose Update.</p></div><Button variant="secondary" disabled={busy !== null} onClick={() => void refresh()}><RefreshCw size={14} /> Check again</Button></header>
      {errors.load ? <p className="provider-updates__error" role="alert">{errors.load}</p> : null}
      {!rows.length ? <p className="provider-updates__muted">Checking cached provider update status…</p> : rows.map((row) => {
        // The user's own agy CLI has a public release source; only Mingle's pinned runtime lacks one.
        const managedPinnedRuntime = row.provider === 'antigravity' && !row.source;
        const guidance = row.status === 'available' && row.method === 'unsupported' ? row.instructions?.trim() : undefined;
        const showGuidanceSeparately = guidance && !row.message.includes(guidance);
        return <article className="provider-updates__row" key={row.provider}>
        <div className="provider-updates__copy"><div className="provider-updates__title"><strong>{names[row.provider] ?? row.provider}</strong><span>{managedPinnedRuntime ? 'Managed by Mingle' : row.status}</span></div>
          <p>Installed: {row.installedVersion ?? 'unknown'}{!managedPinnedRuntime ? ` · Latest stable: ${row.latestVersion ?? 'unknown'}` : ''}</p>
          <p>{row.message}</p>
          {row.installationDescription && !row.message.includes(row.installationDescription) ? <p>{row.installationDescription}</p> : null}
          {row.status === 'updating' ? <p role="status">{row.progress ?? 'Installing and verifying the provider CLI…'}</p> : null}
          {showGuidanceSeparately ? <p className="provider-updates__guidance">{guidance}</p> : null}
          {row.source ? <small>Source: {row.source}{row.checkedAt ? ` · checked ${new Date(row.checkedAt).toLocaleString()}` : ''}</small> : null}
          {errors[row.provider] ? <p className="provider-updates__error" role="alert">{errors[row.provider]}</p> : null}

        </div>
        <div className="provider-updates__actions">
          {row.status === 'available' && (row.method === 'native' || row.method === 'managed') ? <Button disabled={busy !== null} onClick={() => void update(row)}>{busy === row.provider ? 'Updating…' : row.method === 'managed' ? 'Update in Mingle' : 'Update'}</Button> : null}
          {row.status === 'available' && row.method === 'unsupported' ? <Button variant="secondary" onClick={() => void copyText(row.instructions ?? row.message).catch((error) => setErrors((old) => ({ ...old, [row.provider]: errorMessage(error) })))}><Copy size={13} /> Copy instructions</Button> : null}
          {row.managedExecutable && row.previousExecutable !== undefined ? <Button variant="secondary" disabled={busy !== null || row.status === 'updating'} onClick={() => void restore(row)}>Use previous installation</Button> : null}
          {!managedPinnedRuntime && row.status !== 'updating' && row.status !== 'available' ? <Button variant="secondary" disabled={busy !== null} onClick={() => void refresh(row.provider)}><RefreshCw size={13} /> Re-check</Button> : null}
          {row.status === 'available' && row.latestVersion && !row.dismissed ? <Button variant="secondary" onClick={() => void dismiss(row)}><Check size={13} /> Dismiss</Button> : null}
        </div>
      </article>;
      })}
    </section> : null}
  </>;
}
