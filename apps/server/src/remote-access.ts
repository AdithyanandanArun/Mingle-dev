import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { promisify } from 'node:util';
import type { RemoteAccessState } from '@mingle/contracts';
import type { Verdict } from './security.ts';

const exec = promisify(execFile);
const PORT = 8443;
const INITIAL_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
export const REMOTE_ACCESS_LOGIN_KEY = 'remote_access_login_v1';

interface ServeConfig {
  TCP?: Record<string, unknown>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
  Foreground?: Record<string, ServeConfig>;
}

export class RemoteAccessSecurity {
  private readonly host: string;

  constructor(readonly origin: string, private readonly login: string) {
    this.host = new URL(origin).host;
  }

  private check(req: IncomingMessage, originRequired: boolean): Verdict {
    const headers = req.headers;
    if (req.socket.remoteAddress !== '127.0.0.1'
      || headers.host?.toLowerCase() !== this.host
      || headers['x-forwarded-host']?.toString().toLowerCase() !== this.host
      || headers['x-forwarded-proto'] !== 'https'
      || headers['tailscale-funnel-request'] !== undefined
      || headers['tailscale-user-login'] !== this.login) {
      return { ok: false, reason: 'Open this link through Tailscale as the account signed in on the Mingle host.' };
    }
    if ((originRequired || headers.origin !== undefined) && headers.origin !== this.origin) {
      return { ok: false, reason: 'The request must come from this Mingle link.' };
    }
    return { ok: true };
  }

  checkHttp(req: IncomingMessage): Verdict {
    return this.check(req, req.method !== 'GET' && req.method !== 'HEAD');
  }

  checkWebSocket(req: IncomingMessage): Verdict {
    return this.check(req, true);
  }
}

/** Serve runs in the foreground so tailscaled removes the route when the child exits. */
export class RemoteAccess {
  private current: RemoteAccessState = { state: 'off' };
  private child: { process: ChildProcess; exited: Promise<void> } | undefined;
  private startup: AbortController | undefined;
  private gateway: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private operation: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private shuttingDown = false;
  private retryTimer: NodeJS.Timeout | undefined;
  private retryDelay = INITIAL_RETRY_MS;

  constructor(
    private readonly createGateway: (security: RemoteAccessSecurity) => Server,
    private readonly hasWebApp: boolean,
    private readonly preference: { read(): string | null; write(login: string): void },
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  snapshot(): RemoteAccessState { return this.current; }

  restore(): void {
    if (this.preference.read()) void this.start();
  }

  async start(): Promise<RemoteAccessState> {
    if (this.shuttingDown || this.current.state === 'on' || this.stopping) return this.current;
    if (!this.operation) {
      this.cancelRetry();
      this.current = { state: 'starting' };
      const startup = new AbortController();
      this.startup = startup;
      this.operation = this.enable(startup.signal, this.preference.read()).catch(async (error: unknown) => {
        if (startup.signal.aborted) return;
        await this.release();
        this.failure(error);
      }).finally(() => {
        this.startup = undefined;
        this.operation = undefined;
      });
    }
    await this.operation;
    return this.current;
  }

  async disable(): Promise<RemoteAccessState> {
    this.preference.write('');
    return this.stop();
  }

  private async stop(): Promise<RemoteAccessState> {
    this.cancelRetry();
    this.retryDelay = INITIAL_RETRY_MS;
    this.stopping ??= (async () => {
      this.startup?.abort();
      await this.operation;
      await this.release();
      this.current = { state: 'off' };
    })().finally(() => { this.stopping = undefined; });
    await this.stopping;
    return this.current;
  }

  async close(): Promise<void> {
    this.shuttingDown = true;
    await this.stop();
  }

  private cancelRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private failure(error: unknown): void {
    if (this.stopping || this.shuttingDown) return;
    const restoreOnStartup = Boolean(this.preference.read());
    const retrying = restoreOnStartup && error instanceof RemoteAccessError && error.retryable;
    this.current = {
      state: 'error',
      message: error instanceof RemoteAccessError ? error.message : 'Could not start the local Tailscale gateway.',
      ...(restoreOnStartup ? { restoreOnStartup, retrying } : {}),
    };
    if (retrying) {
      this.retryTimer = setTimeout(() => { void this.start(); }, this.retryDelay);
      this.retryTimer.unref();
      this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
    }
  }

  private async command<T>(args: string[], signal: AbortSignal): Promise<T> {
    try {
      const { stdout } = await exec('tailscale', args, { env: this.env, signal, timeout: 4_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
      return JSON.parse(stdout) as T;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === 'ENOENT') throw new RemoteAccessError('Install Tailscale on this computer and sign in before enabling remote access.');
      throw new RemoteAccessError('Mingle could not read Tailscale status. Check that Tailscale is running and this desktop user can run the Tailscale CLI.', true);
    }
  }

  private async enable(signal: AbortSignal, approvedLogin: string | null): Promise<void> {
    if (!this.hasWebApp) throw new RemoteAccessError('Remote access requires the built web app. Use the packaged app or build the web app first.');
    const status = await this.command<{
      BackendState?: string;
      Self?: { DNSName?: string; UserID?: number; Tags?: string[] };
      User?: Record<string, { LoginName?: string }>;
    }>(['status', '--json'], signal);
    const hostname = status?.Self?.DNSName?.replace(/\.$/, '').toLowerCase();
    const login = status?.User?.[String(status?.Self?.UserID)]?.LoginName;
    if (status?.BackendState !== 'Running') {
      const waiting = ['Starting', 'NoState'].includes(status?.BackendState ?? '');
      throw new RemoteAccessError(waiting ? 'Waiting for Tailscale to connect.' : 'Connect this computer to Tailscale before starting remote access.', waiting);
    }
    if (!hostname || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(hostname)
      || !login || !/^[\x21-\x7e]+$/.test(login) || status.Self?.Tags?.length) {
      throw new RemoteAccessError('Sign in to Tailscale with a personal user identity and enable MagicDNS for this host.');
    }
    if (approvedLogin && login !== approvedLogin) {
      throw new RemoteAccessError('The Tailscale account changed. Turn off remote access, then enable it again to authorize the current account.');
    }
    const origin = `https://${hostname}:${PORT}`;
    const host = new URL(origin).host;
    const before = await this.command<ServeConfig | null>(['serve', 'status', '--json'], signal);
    if (servePortInUse(before)) throw new RemoteAccessError(`Tailscale port ${PORT} is already in use. Free that port before enabling Mingle remote access.`);
    signal.throwIfAborted();

    const gateway = this.createGateway(new RemoteAccessSecurity(origin, login));
    this.gateway = gateway;
    gateway.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      gateway.once('error', reject);
      gateway.listen(0, '127.0.0.1', () => {
        gateway.off('error', reject);
        resolve();
      });
    });
    signal.throwIfAborted();

    const target = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
    const child = spawn('tailscale', ['serve', '--bg=false', `--https=${PORT}`, target], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    this.child = { process: child, exited };
    await waitForServe(child, signal);
    const after = await this.command<ServeConfig | null>(['serve', 'status', '--json'], signal);
    signal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null || after?.AllowFunnel?.[host]
      || !Object.values(after?.Foreground ?? {}).some((item) => !item.AllowFunnel?.[host] && item.Web?.[host]?.Handlers?.['/']?.Proxy === target)) {
      throw new RemoteAccessError('Mingle could not verify its private Tailscale Serve route.');
    }
    if (!approvedLogin) this.preference.write(login);
    this.retryDelay = INITIAL_RETRY_MS;
    void exited.then(() => {
      if (this.child?.process !== child) return;
      this.operation = this.release().finally(() => {
        this.operation = undefined;
        this.failure(new RemoteAccessError('Tailscale Serve stopped. Mingle will try to reconnect.', true));
      });
    });
    this.current = { state: 'on', url: origin, login };
  }

  private async release(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    const gateway = this.gateway;
    this.gateway = undefined;
    if (gateway) {
      const closed = new Promise<void>((resolve) => gateway.close(() => resolve()));
      for (const socket of this.sockets) socket.destroy();
      await closed;
    }
    if (child && child.process.exitCode === null && child.process.signalCode === null) {
      child.process.kill();
      const force = setTimeout(() => child.process.kill('SIGKILL'), 500);
      force.unref();
      await child.exited.finally(() => clearTimeout(force));
    }
  }
}

class RemoteAccessError extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}

function waitForServe(child: ChildProcess, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      child.off('exit', fail);
      child.stdout?.off('data', collect);
      child.stderr?.off('data', collect);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(signal.reason);
    const fail = () => finish(new RemoteAccessError(/https|certificate|operator|permission|access denied/i.test(output)
      ? 'Tailscale Serve could not start. Enable HTTPS certificates for your tailnet and check the desktop user’s Serve permissions.'
      : 'Tailscale Serve could not start. Check that Tailscale is signed in and supports the Serve command.'));
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-4096);
      if (output.includes('Press Ctrl+C to exit.')) finish();
    };
    const timer = setTimeout(fail, 8_000);
    timer.unref();
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('error', fail);
    child.once('exit', fail);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function servePortInUse(config: ServeConfig | null | undefined): boolean {
  if (!config) return false;
  const usesPort = (host: string) => host.endsWith(`:${PORT}`);
  return Boolean(config.TCP?.[PORT]) || Object.keys(config.Web ?? {}).some(usesPort)
    || Object.entries(config.AllowFunnel ?? {}).some(([host, allowed]) => allowed && usesPort(host))
    || Object.values(config.Foreground ?? {}).some(servePortInUse);
}
