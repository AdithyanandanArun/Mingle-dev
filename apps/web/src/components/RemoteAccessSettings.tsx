import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import type { RemoteAccessState } from '@mingle/contracts';
import { api, errorMessage } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { Button, InlineError } from './ui';

export function RemoteAccessSettings() {
  const [access, setAccess] = useState<RemoteAccessState | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    const refresh = () => {
      void api.remoteAccess(controller.signal).then((next) => {
        if (!controller.signal.aborted) setAccess(next);
      }, (cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    };
    refresh();
    const poll = window.setInterval(refresh, 4_000);
    return () => {
      controller.abort();
      window.clearInterval(poll);
    };
  }, [busy]);

  const changeAccess = async (enabled: boolean) => {
    setBusy(true);
    setCopied(false);
    setError(null);
    try { setAccess(await api.setRemoteAccess(enabled)); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  };

  const copyLink = async (url: string) => {
    setError(null);
    try { await copyText(url); setCopied(true); }
    catch { setError('Could not copy the link. Select the link to copy it manually.'); }
  };

  const enabled = access?.state === 'on';
  const starting = access?.state === 'starting';
  const remote = access?.state === 'client';
  const failed = access?.state === 'error' ? access : null;
  return <section className="settings-page__section" aria-labelledby="remote-access-title">
    <div className="settings-page__section-head settings-remote__head">
      <div>
        <h2 id="remote-access-title">Remote access</h2>
        <p>Use this computer’s Mingle sessions from your phone through Tailscale.</p>
      </div>
      {access && !remote ? <span className={enabled ? 'settings-provider__state is-ready' : 'settings-provider__state'} role="status">
        <i aria-hidden="true" />{enabled ? 'On' : starting || busy ? 'Connecting…' : failed?.retrying ? 'Reconnecting…' : failed ? 'Setup needed' : 'Off'}
      </span> : null}
    </div>
    {error || access?.state === 'error' ? <InlineError>{error ?? (access?.state === 'error' ? access.message : '')}</InlineError> : null}
    {remote ? <p className="settings-remote__note">You’re connected to the host through Tailscale. Manage access in Settings on that computer.</p> : <>
      {access?.state === 'on' ? <div className="settings-remote__link">
        <div>
          <strong>Phone link</strong>
          <p className="mono" aria-label="Mingle phone link">{access.url}</p>
          <p>Open while signed in to Tailscale as <strong>{access.login}</strong>.</p>
        </div>
        <Button onClick={() => void copyLink(access.url)}><Copy size={15} aria-hidden="true" />{copied ? 'Copied' : 'Copy link'}</Button>
      </div> : <p className="settings-remote__note">
        Install Tailscale on both devices and sign in with the same account. Enable MagicDNS and HTTPS certificates in your tailnet.
      </p>}
      <div className="settings-remote__actions">
        {failed?.restoreOnStartup ? <Button busy={busy} onClick={() => void changeAccess(false)}>Turn off remote access</Button> : null}
        <Button variant={enabled ? 'secondary' : 'primary'} disabled={!access || starting} busy={busy} onClick={() => void changeAccess(!enabled)}>
          {enabled ? 'Turn off remote access' : failed?.restoreOnStartup ? 'Retry now' : 'Enable Tailscale access'}
        </Button>
        <p>Once enabled, remote access reconnects when Mingle starts with the same Tailscale account.</p>
      </div>
    </>}
    {!access && !error ? <p className="settings-remote__note" role="status">Checking access…</p> : null}
    {enabled || remote ? <div className="settings-remote__install">
      <h3>Add Mingle to your home screen</h3>
      <p><strong>iPhone:</strong> Open the link in Safari, tap Share, then Add to Home Screen.</p>
      <p><strong>Android:</strong> Open the link in Chrome and choose Add to Home screen or Install app.</p>
    </div> : null}
  </section>;
}
