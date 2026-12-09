import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  BrowserActionSchema, BrowserConnectSchema, type AppSettings, type BrowserAction, type BrowserConnect, type BrowserDiscovery, type BrowserSessionState,
  type BrowserSnapshot, type BrowserTab, BrowserImportSchema, type BrowserImport, type BrowserImportResult,
} from '@mingle/contracts';
import { BrowserSignInSchema } from '@mingle/contracts';
import type { Security } from '../security.ts';
import type { Logger } from '../types.ts';
import type { Actor } from './control.ts';
import { resolveCdpEndpoint } from './endpoint.ts';
import { BrowserError, toBrowserError } from './errors.ts';
import { ChromiumInstaller } from './install.ts';
import { ID_PATTERN } from './limits.ts';
import { resolveManagedExecutable } from './playwright.ts';
import { detectSandbox, installSandboxProfile } from './sandbox.ts';
import { discoverSystemBrowsers } from './system-browsers.ts';
import { BrowserSessionRuntime, type ExistingTarget } from './session.ts';
import { captureSnapshot } from './snapshot.ts';
import { discoverSources, readActivePortEndpoint } from './sources.ts';
import { BrowserStreamServer } from './stream-server.ts';
import type { TabEntry } from './tab.ts';
import { TargetRegistry } from './targets.ts';
import { listImportSources, readImportedCookies } from './import/index.ts';
import { EmbeddedBrowserClient, NATIVE_HOLDER } from './embedded.ts';

export interface BrowserServiceOptions {
  dataDir: string;
  getSettings: () => AppSettings;
  /** Called once per changed session in a batch. An absent ID signals browser discovery changes. */
  onChange: (sessionId?: string) => void;
  /** Lets the stream endpoint reject unknown or archived sessions. */
  sessionExists?: (sessionId: string) => boolean;
  log?: Logger;
}

const NOTIFY_DELAY_MS = 50;

function assertSessionId(sessionId: string): void {
  if (!ID_PATTERN.test(sessionId)) throw new BrowserError(400, 'That session id is not valid.');
}

function assertTabId(tabId: string): void {
  if (!ID_PATTERN.test(tabId)) throw new BrowserError(400, 'That tab id is not valid.');
}

/** Shared browser backend: per-session Chromium (managed) or a user-approved attachment to an existing browser. */
export class BrowserService {
  private readonly runtimes = new Map<string, BrowserSessionRuntime>();
  private readonly targets = new TargetRegistry();
  private readonly leaving = new Map<string, Promise<void>>();
  private readonly installer: ChromiumInstaller;
  private readonly stream: BrowserStreamServer;
  private readonly log: Logger;
  private notifyTimer: NodeJS.Timeout | null = null;
  private readonly pendingChanges = new Set<string | undefined>();
  private discoveryPending: Promise<BrowserDiscovery> | null = null;
  private closing: Promise<void> | null = null;
  private readonly embedded = EmbeddedBrowserClient.fromEnv();

  constructor(private readonly options: BrowserServiceOptions) {
    this.log = options.log ?? (() => undefined);
    this.installer = new ChromiumInstaller(() => this.notify());
    this.stream = new BrowserStreamServer({
      sessionExists: (sessionId) => (options.sessionExists ? options.sessionExists(sessionId) : true),
      tab: (sessionId, tabId) => this.runtimes.get(sessionId)?.tab(tabId) ?? null,
      act: (sessionId, tabId, action, actor) => this.act(sessionId, tabId, action, actor),
      control: (sessionId, tabId, owner, clientId) => this.control(sessionId, tabId, owner, clientId),
      dropClient: async (sessionId, tabId, clientId) => { await this.runtimes.get(sessionId)?.dropClient(tabId, clientId); },
    }, this.log);
  }

  /** What can be used right now. Never downloads or launches anything and never opens profile data. */
  discovery(): Promise<BrowserDiscovery> {
    this.discoveryPending ??= this.scanDiscovery().finally(() => { this.discoveryPending = null; });
    return this.discoveryPending;
  }

  private async scanDiscovery(): Promise<BrowserDiscovery> {
    const [sources, executable, systemBrowsers] = await Promise.all([discoverSources(), resolveManagedExecutable(this.options.getSettings().browserExecutable), discoverSystemBrowsers({ restricted: process.platform === 'linux' })]);
    const sandbox = await detectSandbox({ managedExecutable: executable.path, configured: executable.configured, systemSandboxReady: systemBrowsers.some(b => b.executable === executable.path && b.sandboxReady) });
    const notices: string[] = [];
    if (executable.problem) notices.push(executable.problem);
    else if (!executable.path) notices.push('No Chromium is installed for Mingle yet. Install it to get a private, sandboxed browser, or set a browser executable in settings.');
    if (this.installer.lastError) notices.push(this.installer.lastError);
    if (sources.length > 0 && !sources.some((source) => source.debuggingAvailable)) {
      notices.push('To share an existing browser, open chrome://inspect/#remote-debugging in it and turn remote debugging on. Mingle only attaches after you approve.');
    }
    if (sandbox && !sandbox.managedReady) notices.push('Chromium’s sandbox is blocked by this computer’s Linux security settings. Allow Chromium or choose an installed browser that is ready.');
    return { sources, managedAvailable: executable.path !== null, managedExecutable: executable.path, installing: this.installer.installing, notices, sandbox, systemBrowsers, embeddedAvailable: this.embedded !== null };
  }

  async fixSandbox(): Promise<BrowserDiscovery> {
    const settings=this.options.getSettings(), exe=await resolveManagedExecutable(settings.browserExecutable);
    if (!exe.path) throw new BrowserError(409,'Install Chromium before allowing its sandbox.');
    const sandbox=await detectSandbox({ managedExecutable: exe.path, configured: exe.configured });
    if (!sandbox?.canInstallProfile) throw new BrowserError(409,'This computer cannot install an AppArmor profile from Mingle. Use the manual steps or an installed browser instead.');
    try { await installSandboxProfile(exe.path,exe.configured); } catch(e) { throw new BrowserError(403,e instanceof Error?e.message:'Could not install the Chromium AppArmor profile.'); }
    return this.scanDiscovery();
  }

  async signIn(sessionId:string,input:unknown):Promise<BrowserSessionState> {
    assertSessionId(sessionId); const parsed=BrowserSignInSchema.safeParse(input);
    if(!parsed.success) throw new BrowserError(400,parsed.error.issues[0]?.message??'Invalid sign-in request.');
    const runtime=this.runtimes.get(sessionId); if(!runtime) throw new BrowserError(409,'Connect the Mingle browser first.');
    return runtime.signIn(parsed.data.url);
  }
  async finishSignIn(sessionId:string):Promise<BrowserSessionState> { assertSessionId(sessionId); const runtime=this.runtimes.get(sessionId); if(!runtime) throw new BrowserError(409,'No browser is connected for this session.'); return runtime.finishSignIn(true); }

  async importSources() { return listImportSources(); }

  async importCookies(sessionId:string,input:unknown):Promise<BrowserImportResult> {
    assertSessionId(sessionId);
    const parsed=BrowserImportSchema.safeParse(input);
    if(!parsed.success) throw new BrowserError(400,parsed.error.issues[0]?.message ?? 'Invalid browser import request.');
    const runtime=this.runtimes.get(sessionId);
    if(!runtime?.isConnected) throw new BrowserError(409,'Connect the Mingle browser first.');
    if(runtime.state().mode==='existing') throw new BrowserError(409,'This is already your own browser.');
    let data:Awaited<ReturnType<typeof readImportedCookies>>;
    try { data=await readImportedCookies(parsed.data as BrowserImport); }
    catch(error) { throw new BrowserError(409,error instanceof Error?error.message:'Could not read cookies from that browser profile.'); }
    const context=runtime.requireConnected();
    // One rejected cookie fails a whole batch, so a failed batch is retried cookie by cookie and the rejects are counted as skipped.
    let imported=0, skipped=data.skipped;
    for(let i=0;i<data.cookies.length;i+=100) {
      const batch=data.cookies.slice(i,i+100);
      try { await context.addCookies(batch); imported+=batch.length; }
      catch { for(const cookie of batch) { try { await context.addCookies([cookie]); imported++; } catch { skipped++; } } }
    }
    return {imported,skipped,domains:data.domains};
  }

  /** Downloads Playwright's pinned Chromium. Only runs on explicit request; concurrent calls share one download. */
  async install(): Promise<BrowserDiscovery> {
    this.assertOpen();
    await this.installer.start().catch(() => undefined);
    return this.scanDiscovery();
  }

  status(sessionId: string): BrowserSessionState {
    assertSessionId(sessionId);
    return this.runtimes.get(sessionId)?.state() ?? { sessionId, status: 'disconnected', mode: null, tabs: [], activeTabId: null, error: null, notices: [] };
  }

  async connect(sessionId: string, input: BrowserConnect): Promise<BrowserSessionState> {
    this.assertOpen();
    assertSessionId(sessionId);
    await this.leaving.get(sessionId);
    const parsed = BrowserConnectSchema.safeParse(input);
    if (!parsed.success) throw new BrowserError(400, parsed.error.issues[0]?.message ?? 'Invalid browser connection request.');
    const request = parsed.data;
    if (request.mode === 'embedded' && !this.embedded) throw new BrowserError(503, 'The built-in browser needs the Mingle desktop app.');
    const runtime = this.runtime(sessionId);
    try {
      await runtime.connect(request.mode, () => (request.mode === 'existing' ? this.resolveExisting(request) : Promise.resolve(null)));
    } catch (error) {
      // The failure stays visible in status(); the caller also gets the real status and a public message.
      throw toBrowserError(error);
    }
    return runtime.state();
  }

  async disconnect(sessionId: string): Promise<BrowserSessionState> {
    assertSessionId(sessionId);
    const runtime = this.runtimes.get(sessionId);
    if (runtime) {
      const leaving = this.leaving.get(sessionId) ?? runtime.disconnect().finally(() => {
        this.runtimes.delete(sessionId);
        this.leaving.delete(sessionId);
      });
      this.leaving.set(sessionId, leaving);
      await leaving;
    }
    return this.status(sessionId);
  }

  async open(sessionId: string, url?: string): Promise<BrowserTab> {
    this.assertOpen();
    assertSessionId(sessionId);
    await this.leaving.get(sessionId);
    const runtime = this.runtime(sessionId);
    if (!runtime.isConnected) {
      if (this.options.getSettings().browserDefaultMode === 'existing') {
        throw new BrowserError(409, 'Connect to your existing browser first. Choose it in the Browser panel and approve the connection.');
      }
      try {
        const preferred = this.options.getSettings().browserDefaultMode;
        const mode = preferred !== 'managed' && this.embedded ? 'embedded' : 'managed';
        await runtime.connect(mode, () => Promise.resolve(null));
      } catch (error) {
        throw toBrowserError(error);
      }
    }
    return runtime.open(url);
  }

  async snapshot(sessionId: string, tabId: string, includeImage = false): Promise<BrowserSnapshot> {
    const { runtime, entry } = this.locate(sessionId, tabId);
    runtime.requireConnected();
    runtime.assertShareable(entry);
    try {
      const body = await captureSnapshot(entry, includeImage);
      runtime.markActive(entry);
      return { tab: entry.describe(), ...body };
    } catch (error) {
      throw toBrowserError(error);
    }
  }

  async act(sessionId: string, tabId: string, action: BrowserAction, actor: Actor): Promise<unknown> {
    try {
      const { runtime, entry } = this.locate(sessionId, tabId);
      const parsed = BrowserActionSchema.safeParse(action);
      if (!parsed.success) throw new BrowserError(400, parsed.error.issues[0]?.message ?? 'Invalid browser action.');
      if ((actor.kind !== 'agent' && actor.kind !== 'human') || !actor.id || actor.id.length > 200) throw new BrowserError(400, 'Invalid actor.');
      // Native toolbar writes are authorized by the desktop's authenticated proof that this exact
      // embedded target is currently presented, so the first action works before a page input event.
      let nativeInput = false;
      if (actor.kind === 'human' && actor.id === NATIVE_HOLDER) {
        try { nativeInput = await this.nativePresented(runtime, sessionId, entry); } catch { nativeInput = false; }
      }
      if (actor.kind === 'human' && !nativeInput && !this.stream.hasViewer(sessionId, tabId, actor.id)) {
        throw new BrowserError(403, 'Open the live view of this tab first; only a connected viewer can send input.');
      }
      return await runtime.act(entry, parsed.data, { kind: actor.kind, id: actor.id });
    } catch (error) {
      return Promise.reject(toBrowserError(error));
    }
  }

  async control(sessionId: string, tabId: string, owner: 'agent' | 'human', clientId: string): Promise<BrowserTab> {
    const { runtime, entry } = this.locate(sessionId, tabId);
    if (!clientId || clientId.length > 200) throw new BrowserError(400, 'Invalid client id.');
    // Only a connected viewer of this very tab may take control. Releasing stays possible for the holder so a stale lock can always be cleared.
    // Native takeover requires current presentation proof. Hand-back remains possible after the
    // native view parks, matching disconnected stream holders' ability to release stale control.
    let nativePresented = false;
    if (owner === 'human' && clientId === NATIVE_HOLDER) {
      try { nativePresented = await this.nativePresented(runtime, sessionId, entry); } catch { nativePresented = false; }
    }
    const releaseExistingNative = owner === 'agent' && clientId === NATIVE_HOLDER && entry.embedded && entry.control.ownerId === NATIVE_HOLDER;
    if (owner === 'human' && !nativePresented && !this.stream.hasViewer(sessionId, tabId, clientId)) {
      throw new BrowserError(403, 'Open the live view of this tab first; only a connected viewer can take control.');
    }
    if (owner === 'agent' && !releaseExistingNative && !this.stream.hasViewer(sessionId, tabId, clientId) && entry.control.ownerId !== clientId) {
      throw new BrowserError(403, 'Only the person holding control can hand it back.');
    }
    try {
      if (owner === 'human') await runtime.takeControl(entry, clientId);
      else await runtime.releaseControl(entry, clientId);
    } catch (error) {
      throw toBrowserError(error);
    }
    return entry.describe();
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, security: Pick<Security, 'checkWebSocket'>): void {
    if (this.closing) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    this.stream.handleUpgrade(req, socket, head, security);
  }

  /** Idempotent shutdown: stops streams, closes Mingle-launched browsers and detaches from user browsers without closing them. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      if (this.notifyTimer) clearTimeout(this.notifyTimer);
      this.pendingChanges.clear();
      this.installer.abort();
      await this.stream.close();
      await Promise.allSettled([...this.runtimes.values()].map((runtime) => runtime.disconnect()));
      this.runtimes.clear();
    })();
    return this.closing;
  }

  // --- internals -----------------------------------------------------------------------------------------------

  private assertOpen(): void {
    if (this.closing) throw new BrowserError(503, 'The browser service is shutting down.');
  }

  private runtime(sessionId: string): BrowserSessionRuntime {
    let runtime = this.runtimes.get(sessionId);
    if (!runtime) {
      runtime = new BrowserSessionRuntime({
        sessionId,
        dataDir: this.options.dataDir,
        getSettings: this.options.getSettings,
        notify: () => this.notify(sessionId),
        targets: this.targets,
        totalTabs: () => [...this.runtimes.values()].reduce((sum, item) => sum + item.tabCount, 0),
        log: this.log,
        embedded: this.embedded,
      });
      this.runtimes.set(sessionId, runtime);
    }
    return runtime;
  }

  private locate(sessionId: string, tabId: string): { runtime: BrowserSessionRuntime; entry: TabEntry } {
    assertSessionId(sessionId);
    assertTabId(tabId);
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) throw new BrowserError(409, 'No browser is connected for this session.');
    return { runtime, entry: runtime.requireTab(tabId) };
  }

  private async nativePresented(runtime: BrowserSessionRuntime, sessionId: string, entry: TabEntry): Promise<boolean> {
    const targetId = entry.embedded ? entry.targetId : null;
    if (!targetId || runtime.state().mode !== 'embedded' || !this.embedded) return false;
    return this.embedded.isPresented(sessionId, targetId);
  }

  /** Turns a source id or loopback endpoint (or the saved settings) into a validated ws:// endpoint. Human-approved connects only. */
  private async resolveExisting(request: Extract<BrowserConnect, { mode: 'existing' }>): Promise<ExistingTarget> {
    const settings = this.options.getSettings();
    if (request.sourceId && request.endpoint) throw new BrowserError(400, 'Choose either a detected browser or a debugging endpoint, not both.');
    const endpoint = request.endpoint ?? (request.sourceId ? undefined : settings.browserCdpEndpoint?.trim() || undefined);
    if (endpoint) {
      const resolved = await resolveCdpEndpoint(endpoint);
      return { wsUrl: resolved.wsUrl, kind: 'endpoint', label: 'your browser' };
    }
    const sourceId = request.sourceId ?? settings.browserExistingSourceId?.trim();
    if (!sourceId) throw new BrowserError(400, 'Choose a detected browser or enter a loopback debugging endpoint.');
    const source = (await discoverSources()).find((candidate) => candidate.id === sourceId);
    if (!source) throw new BrowserError(404, 'That browser was not found on this computer.');
    const resolved = await readActivePortEndpoint(source);
    return { wsUrl: resolved.wsUrl, kind: 'source', label: source.name };
  }

  private notify(sessionId?: string): void {
    if (this.closing) return;
    this.pendingChanges.add(sessionId);
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      const changes = [...this.pendingChanges];
      this.pendingChanges.clear();
      for (const changed of changes) {
        try { this.options.onChange(changed); } catch (error) { this.log('warn', 'Browser change listener failed', error); }
      }
    }, NOTIFY_DELAY_MS);
    this.notifyTimer.unref();
  }
}
