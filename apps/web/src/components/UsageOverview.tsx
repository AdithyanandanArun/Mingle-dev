import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { Provider, UsageOverviewRow, UsageWindow } from '@mingle/contracts';
import { api, errorMessage } from '../lib/api';
import { PROVIDER_NAMES } from '../lib/providers';
import { ProviderLogo } from './ProviderMarks';
import '../styles/usage.css';

const PROVIDERS: readonly Provider[] = ['codex', 'claude', 'antigravity', 'opencode'];
const emptyRows = PROVIDERS.map((provider): UsageOverviewRow => ({ provider, usage: null, refreshing: false }));
let cachedRows = emptyRows;

export async function preloadUsageOverview(signal?: AbortSignal) {
  const rows = await api.usageOverview(signal);
  if (!signal?.aborted) cachedRows = rows;
  return rows;
}

function localDate(value: string | null, now: number): { exact: string; relative: string } | null {
  if (!value) return null;
  const date = new Date(value);
  const timestamp = date.getTime();
  if (!Number.isFinite(timestamp)) return null;
  const exact = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(date);
  const delta = timestamp - now;
  const seconds = Math.ceil(Math.abs(delta) / 1000);
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainder = seconds % 60;
  const parts = days ? [`${days}d`, `${hours}h`] : hours ? [`${hours}h`, `${minutes}m`] : minutes ? [`${minutes}m`, `${remainder}s`] : [`${remainder}s`];
  return { exact, relative: delta >= 0 ? `in ${parts.join(' ')}` : `${parts.join(' ')} ago` };
}

function percent(value: number | null): string {
  return value === null ? 'Not reported' : `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value)}%`;
}

function DateValue({ value, now, passedLabel }: { value: string | null; now: number; passedLabel?: string }) {
  const date = localDate(value, now);
  if (!date) return <span className="usage__unknown">Timing not reported</span>;
  const passed = date.relative.endsWith('ago');
  return <span className="usage__date"><time dateTime={value ?? undefined}>{date.exact}</time><span>{passed && passedLabel ? passedLabel : date.relative}</span></span>;
}

function LimitWindow({ item, now }: { item: UsageWindow; now: number }) {
  const meterPercent = item.usedPercent === null ? null : Math.max(0, Math.min(100, item.usedPercent));
  return <article className="usage-window">
    <div className="usage-window__heading"><div><h3>{item.label}</h3></div></div>
    <div className="usage-window__values">
      <span><strong>{percent(item.usedPercent)}</strong> used</span>
      <span><strong>{percent(item.remainingPercent)}</strong> left</span>
    </div>
    <div className="usage-window__track" role={meterPercent === null ? undefined : 'meter'} aria-label={`${item.label} used`} aria-valuemin={meterPercent === null ? undefined : 0} aria-valuemax={meterPercent === null ? undefined : 100} aria-valuenow={meterPercent ?? undefined} aria-valuetext={meterPercent === null ? undefined : `${percent(item.usedPercent)} used`}>
      {meterPercent !== null ? <span style={{ width: `${meterPercent}%` }} /> : null}
    </div>
    <div className="usage-window__reset"><span>Resets</span>{item.resetAt ? <DateValue value={item.resetAt} now={now} passedLabel="Reset time passed—refresh" /> : <span className="usage__unknown">Timing not reported</span>}</div>
  </article>;
}


function ProviderQuota({ row, now }: { row: UsageOverviewRow; now: number }) {
  const { provider, usage, refreshing } = row;
  const groups = new Map<string, UsageWindow[]>();
  for (const window of usage?.windows ?? []) {
    const scope = window.scope ?? '';
    const windows = groups.get(scope) ?? [];
    windows.push(window);
    groups.set(scope, windows);
  }
  const updated = usage && localDate(usage.fetchedAt, now);
  return <section className="usage-overview-card" aria-label={PROVIDER_NAMES[provider]} aria-busy={refreshing}>
    <header>
      <ProviderLogo provider={provider} size={20} />
      <div><h2>{PROVIDER_NAMES[provider]}</h2>
        {usage?.plan ? <p>{usage.plan}</p> : null}
      </div>
      <p className="usage-overview-card__updated">{refreshing ? 'Checking…' : updated ? <time dateTime={usage.fetchedAt} title={updated.exact}>Updated {updated.relative}</time> : 'Waiting for first reading'}</p>
    </header>
    {[...groups].map(([scope, windows]) => <div className="usage-overview-card__group" key={scope}>
      {scope ? <h3>{scope}</h3> : null}
      <div className="usage-windows">{windows.map((item) => <LimitWindow item={item} key={item.id} now={now} />)}</div>
    </div>)}
    {usage?.credits?.balance != null || usage?.credits?.unlimited ? <p>Credits remaining · {usage.credits.unlimited ? 'Unlimited' : usage.credits.balance}{usage.credits.unit ? ` ${usage.credits.unit}` : ''}</p> : null}
    {usage?.resets?.available != null ? <p>Available resets · {usage.resets.available}</p> : null}
    {usage && !groups.size ? <p>{usage.notices[0] ?? 'No usage windows were reported.'}</p> : null}
    {!!usage?.notices.slice(groups.size ? 0 : 1).length && <details><summary>Provider details</summary><ul>{usage.notices.slice(groups.size ? 0 : 1).map((notice, index) => <li key={index}>{notice}</li>)}</ul></details>}
  </section>;
}

export function UsageOverview({ active = true, selected }: { active?: boolean; selected?: Provider }) {
  const [rows, setRows] = useState(cachedRows);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const pending = rows.some((row) => row.refreshing);
  useEffect(() => {
    if (!active || refreshing) return;
    const controller = new AbortController();
    let timer: number;
    const read = async () => {
      let wait = 10_000;
      try {
        const next = await preloadUsageOverview(controller.signal);
        if (controller.signal.aborted) return;
        setRows(next);
        setError(null);
        if (next.some((row) => row.refreshing)) wait = 1000;
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      }
      if (!controller.signal.aborted) { setNow(Date.now()); timer = window.setTimeout(read, wait); }
    };
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, refreshing]);
  const refresh = async () => {
    setRefreshing(true);
    try {
      const next = await api.refreshUsageOverview();
      cachedRows = next;
      setRows(next);
      setError(null);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setRefreshing(false); }
  };
  const ordered = selected ? [...rows.filter((row) => row.provider === selected), ...rows.filter((row) => row.provider !== selected)] : rows;
  return <div className="usage-dashboard">
    <div className="usage-dashboard__toolbar">
      <p>Account limits refresh in the background every minute.</p>
      <button type="button" className="usage-refresh" onClick={() => void refresh()} disabled={refreshing || pending}>
        <RefreshCw size={14} className={refreshing || pending ? 'is-spinning' : undefined} aria-hidden="true" />
        {refreshing || pending ? 'Refreshing…' : 'Refresh all'}
      </button>
    </div>
    {error ? <p className="usage-error" role="alert">Usage could not be updated. {error}</p> : null}
    {ordered.map((row) => <ProviderQuota key={row.provider} row={row} now={now} />)}
  </div>;
}
