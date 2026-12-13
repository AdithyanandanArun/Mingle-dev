/**
 * Measures the Mingle desktop footprint on Linux: cold start, time to a usable workspace, idle CPU/RSS per process
 * group, a main-thread lag probe, and (with --browser) the embedded browser's cost.
 *
 * Usage:
 *   node scripts/measure-desktop-footprint.mjs <electron-or-packaged-executable> [--json out.json] [--browser] [--idle-seconds N]
 *
 * For the unpackaged app pass the Electron binary from apps/desktop/node_modules; this script adds the app directory.
 *   node scripts/measure-desktop-footprint.mjs apps/desktop/node_modules/electron/dist/electron
 *
 * Every run uses a disposable XDG_CONFIG_HOME and MINGLE_DATA_DIR, so no real workspace or credentials are touched.
 * Process accounting reads /proc/<pid>/stat and /proc/<pid>/status for the spawned PID's descendant tree.
 * Cleanup closes Electron (CDP Browser.close, then SIGTERM/SIGKILL to its process group), removes the scratch
 * directory, and reports any process left in the group. It runs on success, failure, SIGINT, SIGTERM and SIGHUP.
 */
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { loadavg, tmpdir, totalmem } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
const round = (value, digits = 2) => Number(value.toFixed(digits));
const mb = kb => round(kb / 1024, 1);

function parseOptions(argv) {
  const options = { executable: null, json: null, browser: false, idleSeconds: 20 };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--browser') options.browser = true;
    else if (argument === '--json') {
      const value = argv[++index];
      if (!value) throw new Error('--json needs a file path');
      options.json = resolve(process.cwd(), value);
    } else if (argument.startsWith('--json=')) options.json = resolve(process.cwd(), argument.slice('--json='.length));
    else if (argument === '--idle-seconds') {
      const value = Number(argv[++index]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--idle-seconds needs a positive number');
      options.idleSeconds = value;
    } else if (argument.startsWith('--idle-seconds=')) {
      const value = Number(argument.slice('--idle-seconds='.length));
      if (!Number.isFinite(value) || value <= 0) throw new Error('--idle-seconds needs a positive number');
      options.idleSeconds = value;
    } else if (argument.startsWith('--')) throw new Error(`Unknown option: ${argument}`);
    else if (options.executable) throw new Error(`Unexpected argument: ${argument}`);
    else options.executable = argument;
  }
  if (!options.executable) throw new Error('Pass the Electron binary or a packaged Mingle executable.');
  return options;
}

const options = parseOptions(process.argv.slice(2));
const executable = resolve(options.executable);
const electronMode = ['electron', 'electron.exe'].includes(basename(executable).toLowerCase());
const desktopDir = join(root, 'apps/desktop');

function clockTicks() {
  try { return Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) || 100; } catch { return 100; }
}
const CLK_TCK = clockTicks();

/** Parses the fields after the command name in /proc/<pid>/stat (the name may contain spaces). */
function statFields(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
}

/** Reads the descendants of rootPid from /proc and classifies each one by its Chromium --type switch. */
function snapshotProcesses(rootPid) {
  const rows = new Map();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const fields = statFields(pid);
      const ppid = Number(fields[1]);
      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      if (!Number.isFinite(ppid) || !Number.isFinite(utime) || !Number.isFinite(stime)) continue;
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
      const threads = Number(/Threads:\s+(\d+)/.exec(status)?.[1] ?? 0);
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
      rows.set(pid, { pid, ppid, utime, stime, rssKb, threads, cmdline });
    } catch { /* exited while scanning */ }
  }
  const children = new Map();
  for (const row of rows.values()) {
    const siblings = children.get(row.ppid) ?? [];
    siblings.push(row.pid);
    children.set(row.ppid, siblings);
  }
  const tree = [];
  const seen = new Set();
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = rows.get(pid);
    if (!row) continue;
    tree.push(row);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return tree;
}

/** Lists live (non-zombie) processes whose process group is pgid. Used to find helpers that outlive their parent. */
function processGroupPids(pgid) {
  const pids = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const fields = statFields(Number(name));
      if (Number(fields[2]) === pgid && fields[0] !== 'Z') pids.push(Number(name));
    } catch { /* exited while scanning */ }
  }
  return pids;
}

export function classifyProcess(row, rootPid) {
  if (row.pid === rootPid) return 'electron-main';
  const cmd = row.cmdline;
  if (/--type=gpu-process\b/.test(cmd)) return 'gpu-process';
  if (/--type=renderer\b/.test(cmd)) return 'renderer';
  if (/--type=utility\b/.test(cmd)) return 'utility';
  if (/--type=zygote\b/.test(cmd)) return 'zygote';
  if (/--type=crashpad-handler\b|crashpad_handler\b/.test(cmd)) return 'crashpad-handler';
  if (/apps\/server\/src\/index\.ts|apps\/server\/dist\/index\.mjs|server\/dist\/index\.mjs/.test(cmd)) return 'node-backend';
  if (/(^|\/)bwrap\s/.test(cmd)) return 'sandbox-helper';
  if (/glycin-/.test(cmd)) return 'image-loader';
  // tsx (the unpackaged backend loader) starts an esbuild service process on demand.
  if (/@esbuild\/|\/esbuild\/bin\//.test(cmd)) return 'esbuild-service';
  if (/--type=/.test(cmd)) return 'other-helper';
  return 'other';
}

function summarize(measured) {
  const groups = {};
  for (const row of measured.rows) {
    const group = groups[row.group] ?? { processes: 0, cpuPercent: 0, rssMB: 0, threads: 0 };
    group.processes += 1;
    group.cpuPercent = round(group.cpuPercent + row.cpuPercent);
    group.rssMB = round(group.rssMB + row.rssMB);
    group.threads += row.threads;
    groups[row.group] = group;
  }
  const total = { processes: 0, cpuPercent: 0, rssMB: 0, threads: 0 };
  for (const group of Object.values(groups)) {
    total.processes += group.processes;
    total.cpuPercent = round(total.cpuPercent + group.cpuPercent);
    total.rssMB = round(total.rssMB + group.rssMB);
    total.threads += group.threads;
  }
  return { seconds: measured.seconds, groups, total, processes: measured.rows };
}

/** Samples the tree's CPU ticks over `seconds` and reports the RSS held at the end of the window. */
async function measureWindow(rootPid, seconds) {
  const started = snapshotProcesses(rootPid);
  const startTicks = new Map(started.map(row => [row.pid, row.utime + row.stime]));
  await sleep(seconds * 1000);
  const ended = snapshotProcesses(rootPid);
  const rows = ended.map(row => {
    const before = startTicks.get(row.pid);
    // A process that appeared mid-window reports CPU from its whole life; count it as zero rather than overstate.
    const ticks = before === undefined ? 0 : (row.utime + row.stime) - before;
    return {
      pid: row.pid,
      group: classifyProcess(row, rootPid),
      cpuPercent: round((ticks / CLK_TCK / seconds) * 100),
      rssMB: mb(row.rssKb),
      threads: row.threads,
      cmdline: row.cmdline.length > 180 ? `${row.cmdline.slice(0, 177)}...` : row.cmdline,
    };
  });
  return summarize({ seconds, rows });
}

function totalRss(rootPid) {
  const rows = snapshotProcesses(rootPid);
  return {
    rssMB: round(rows.reduce((sum, row) => sum + row.rssKb, 0) / 1024, 1),
    processes: rows.length,
    renderers: rows.filter(row => /--type=renderer\b/.test(row.cmdline)).length,
    groups: summarize({ seconds: 0, rows: rows.map(row => ({ pid: row.pid, group: classifyProcess(row, rootPid), cpuPercent: 0, rssMB: mb(row.rssKb), threads: row.threads, cmdline: '' })) }).groups,
  };
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolvePromise, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolvePromise); });
  const port = probe.address().port;
  await new Promise(resolvePromise => probe.close(resolvePromise));
  return port;
}

function environmentFor(scratch) {
  const environment = {
    ...process.env,
    XDG_CONFIG_HOME: scratch,
    APPDATA: scratch,
    LOCALAPPDATA: join(scratch, 'local'),
    MINGLE_DATA_DIR: join(scratch, 'workspace'),
  };
  delete environment.ELECTRON_RUN_AS_NODE;
  delete environment.NODE_OPTIONS;
  delete environment.NODE_PATH;
  return environment;
}

/** Polls the DevTools target list. Times are relative to `since` (the spawn), so they include the Electron launch. */
async function waitForPageList(port, timeoutMs, since) {
  let firstPageMs = null;
  let workspacePage = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
      const targets = await response.json();
      const pages = targets.filter(target => target.type === 'page');
      if (firstPageMs === null && pages.length) firstPageMs = round(performance.now() - since, 0);
      workspacePage = pages.find(target => target.url.startsWith('http://127.0.0.1:')) ?? null;
      if (workspacePage) return { firstPageMs, workspacePageMs: round(performance.now() - since, 0), page: workspacePage };
    } catch { /* debugger still starting */ }
    await sleep(100);
  }
  throw new Error('Mingle did not expose a local workspace page over CDP.');
}

/** Minimal CDP client over the page WebSocket. */
function connectPage(webSocketDebuggerUrl) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  const pending = new Map();
  let nextId = 0;
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (!message.id) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message);
  });
  const send = (method, params = {}, timeout = 10000) => new Promise((resolvePromise, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
    pending.set(id, { resolve: resolvePromise, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    socket,
    send,
    async evaluate(expression, timeout = 30000) {
      const message = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeout);
      if (message.result?.exceptionDetails) throw new Error(message.result.exceptionDetails.exception?.description ?? 'Renderer evaluation failed');
      return message.result?.result?.value;
    },
    close() { try { socket.close(); } catch { /* already closed */ } },
  };
}

// Selectors come from apps/web/src: App.tsx (.app, #main), Header.tsx (header.header inside #main),
// Sidebar.tsx (search button), Shell.tsx (.startup while loading), Onboarding.tsx (skip button).
const USABLE_WORKSPACE_EXPRESSION = `Boolean(
  document.readyState === 'complete'
  && document.querySelector('.app')
  && document.querySelector('#main > header.header')
  && document.querySelector('.sidebar button[aria-label="Search sessions and commands"]')
  && !document.querySelector('.startup')
)`;

// The first-run onboarding overlay animates, so the harness dismisses it before measuring idle power.
const DISMISS_ONBOARDING_EXPRESSION = `(() => {
  const skip = document.querySelector('button.onboarding__close[aria-label="Skip onboarding and open Mingle"]');
  if (skip && !skip.disabled) { skip.click(); return true; }
  return false;
})()`;

const LAG_PROBE_EXPRESSION = `(async () => {
  const interval = 50;
  const duration = 10000;
  const started = performance.now();
  const gaps = [];
  let last = started;
  await new Promise(resolvePromise => {
    const tick = () => {
      const now = performance.now();
      gaps.push(Math.max(0, now - last - interval));
      last = now;
      if (now - started < duration) setTimeout(tick, interval);
      else resolvePromise();
    };
    setTimeout(tick, interval);
  });
  const sorted = [...gaps].sort((a, b) => a - b);
  const percentile = p => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
  return {
    durationMs: Math.round(performance.now() - started),
    samples: gaps.length,
    meanLagMs: Number((gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length)).toFixed(2)),
    p95LagMs: Number(percentile(0.95).toFixed(2)),
    maxLagMs: Number(Math.max(0, ...gaps).toFixed(2)),
    visibility: document.visibilityState,
  };
})()`;

/** Returns ms since `since` (the spawn), so the figure is the user-visible time from launch to a usable shell. */
async function waitForUsableWorkspace(page, timeoutMs, since) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await page.evaluate(USABLE_WORKSPACE_EXPRESSION, 3000)) return round(performance.now() - since, 0);
    await sleep(100);
  }
  throw new Error('The workspace shell did not become usable before the timeout.');
}

async function dismissOnboarding(page) {
  let clicked = false;
  try { clicked = Boolean(await page.evaluate(DISMISS_ONBOARDING_EXPRESSION, 3000)); } catch { /* no onboarding rendered */ }
  if (!clicked) return { dismissed: false, ms: 0 };
  const startedAt = performance.now();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const visible = await page.evaluate(`Boolean(document.querySelector('.onboarding'))`, 3000).catch(() => false);
    if (!visible) return { dismissed: true, ms: round(performance.now() - startedAt, 0) };
    await sleep(100);
  }
  return { dismissed: false, ms: round(performance.now() - startedAt, 0) };
}

function readEmbeddedBrowserEnvironment(rootPid) {
  const backend = snapshotProcesses(rootPid).find(row => classifyProcess(row, rootPid) === 'node-backend');
  if (!backend) throw new Error('Could not find the local Node backend in the process tree.');
  const entries = readFileSync(`/proc/${backend.pid}/environ`, 'utf8').split('\0');
  const value = name => entries.find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
  const url = value('MINGLE_EMBEDDED_BROWSER_URL');
  const token = value('MINGLE_EMBEDDED_BROWSER_TOKEN');
  if (!url || !token) throw new Error('The backend did not receive the embedded browser URL/token.');
  return { backendPid: backend.pid, url, token };
}

/**
 * Opens the Electron-owned embedded browser through the same authenticated HTTP/WebSocket contract the server uses.
 * The measurement avoids creating a project/session through the UI, which would add unrelated provider work.
 */
async function openEmbeddedBrowser(rootPid) {
  const { url, token } = readEmbeddedBrowserEnvironment(rootPid);
  const sessionId = 'desktop-footprint-probe';
  const endpoint = new URL(`/sessions/${encodeURIComponent(sessionId)}/browser`, url);
  const opened = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
  if (!opened.ok) throw new Error(`Embedded browser host returned HTTP ${opened.status}.`);
  const body = await opened.json();
  if (typeof body.wsUrl !== 'string') throw new Error('Embedded browser host returned no WebSocket URL.');
  const require = createRequire(join(root, 'apps/server/package.json'));
  const WebSocketClient = require('ws');
  // The host rejects WebSocket upgrades without the bearer token (apps/desktop/embedded-browser/host.mjs), as the server's CDP client sends it.
  const socket = new WebSocketClient(body.wsUrl, { headers: { Authorization: `Bearer ${token}` } });
  await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
  const pending = new Map();
  let nextId = 0;
  socket.on('message', data => {
    let message; try { message = JSON.parse(data.toString()); } catch { return; }
    if (!message.id) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  const send = (method, params = {}, timeout = 20000) => new Promise((resolvePromise, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
    pending.set(id, { resolve: resolvePromise, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    sessionId,
    async createTab(fileUrl = 'about:blank') {
      const result = await send('Target.createTarget', { url: fileUrl });
      return result.targetId;
    },
    async closeTab(targetId) { await send('Target.closeTarget', { targetId }).catch(() => undefined); },
    async close() {
      try {
        await fetch(endpoint, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
      } catch { /* host may already be gone */ }
      try { socket.close(); } catch { /* already closed */ }
    },
  };
}

async function waitForRendererIncrease(rootPid, before, timeoutMs) {
  const startedAt = performance.now();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const renderers = snapshotProcesses(rootPid).filter(row => /--type=renderer\b/.test(row.cmdline)).length;
    if (renderers > before) return { observed: true, ms: round(performance.now() - startedAt, 0), renderers };
    await sleep(100);
  }
  return { observed: false, ms: round(performance.now() - startedAt, 0), renderers: before };
}

/** Per-group RSS/process differences between two group summaries, so the embedded browser's cost is explicit. */
function groupDelta(before, after) {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const delta = {};
  for (const name of names) {
    const a = after[name] ?? { processes: 0, rssMB: 0 };
    const b = before[name] ?? { processes: 0, rssMB: 0 };
    const processes = a.processes - b.processes;
    const rssMB = round(a.rssMB - b.rssMB, 1);
    if (processes !== 0 || rssMB !== 0) delta[name] = { processes, rssMB };
  }
  return delta;
}

function backendNodeInfo(rootPid) {
  const backend = snapshotProcesses(rootPid).find(row => classifyProcess(row, rootPid) === 'node-backend');
  if (!backend) return null;
  let executable = null;
  try { executable = readlinkSync(`/proc/${backend.pid}/exe`); } catch { /* not readable */ }
  let version = null;
  if (executable) { try { version = execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim(); } catch { /* not runnable */ } }
  return { pid: backend.pid, executable, version };
}

const result = {
  generatedAt: new Date().toISOString(),
  executable,
  appMode: electronMode ? 'unpackaged' : 'packaged',
  idleSeconds: options.idleSeconds,
  machine: {
    platform: process.platform,
    arch: process.arch,
    kernel: execFileSync('uname', ['-r'], { encoding: 'utf8' }).trim(),
    cpuModel: execFileSync('sh', ['-c', 'grep -m1 "model name" /proc/cpuinfo | cut -d: -f2-'], { encoding: 'utf8' }).trim(),
    cpus: Number(execFileSync('nproc', { encoding: 'utf8' }).trim()),
    totalMemoryMB: Math.round(totalmem() / 1048576),
    loadAverage1mAtStart: round(loadavg()[0]),
    scriptNode: process.version,
    backendNode: null,
    electron: null,
  },
  coldStart: null,
  idle: null,
  responsiveness: null,
  browser: null,
  cleanup: null,
};

let scratch = null;
let child = null;
let page = null;
let browserConnection = null;
let logs = '';
let shuttingDown = false;
let terminating = null;

async function treePids() {
  return child?.pid ? snapshotProcesses(child.pid).map(row => row.pid) : [];
}

/** Closes Electron and its helpers. Memoized, so a signal arriving mid-cleanup waits for the same cleanup. */
function terminate() {
  terminating ??= terminateOnce();
  return terminating;
}

async function terminateOnce() {
  browserConnection = null;
  const pgid = child?.pid ?? null;
  if (pgid && child.exitCode === null && child.signalCode === null) {
    if (page?.socket.readyState === WebSocket.OPEN) {
      try { page.socket.send(JSON.stringify({ id: 99999, method: 'Browser.close', params: {} })); } catch { /* exiting */ }
    } else {
      try { process.kill(-pgid, 'SIGTERM'); } catch { /* already gone */ }
    }
    const exited = once(child, 'exit');
    const graceful = await Promise.race([exited.then(() => true), sleep(20000).then(() => false)]);
    if (!graceful) {
      const pids = await treePids().catch(() => []);
      try { process.kill(-pgid, 'SIGTERM'); } catch { /* already gone */ }
      const second = await Promise.race([exited.then(() => true), sleep(8000).then(() => false)]);
      if (!second) {
        try { process.kill(-pgid, 'SIGKILL'); } catch { /* already gone */ }
        for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } }
        await Promise.race([exited, sleep(3000)]);
      }
    }
  }
  page?.close();
  child?.stdout?.destroy();
  child?.stderr?.destroy();
  // Helpers can outlive Electron's exit (for example a backend that ignored SIGTERM). Sweep the process group.
  let leftover = [];
  if (pgid) {
    for (let attempt = 0; attempt < 30; attempt++) {
      leftover = processGroupPids(pgid);
      if (!leftover.length) break;
      for (const pid of leftover) { try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ } }
      await sleep(100);
    }
    leftover = processGroupPids(pgid);
  }
  if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
  return {
    leftoverProcesses: leftover.length,
    leftoverPids: leftover,
    scratchRemoved: scratch ? !existsSync(scratch) : true,
  };
}

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await terminate(); } catch { /* best effort */ }
  process.exit(code);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => { void shutdown(signal === 'SIGHUP' ? 129 : signal === 'SIGINT' ? 130 : 143); });
}

let exitCode = 0;
let cleanupReport = null;
try {
  scratch = await mkdtemp(join(tmpdir(), 'mingle-desktop-footprint-'));
  const port = await freePort();
  const environment = environmentFor(scratch);
  const launchArguments = electronMode
    ? [`--remote-debugging-port=${port}`, desktopDir]
    : [`--remote-debugging-port=${port}`];
  child = spawn(executable, launchArguments, { cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-12000); });
  child.on('error', error => { logs = (logs + `${error.message}\n`).slice(-12000); });
  if (!child.pid) throw new Error(`Could not launch ${executable}. Check the path.`);
  const spawnedAt = performance.now();
  // The spawned PID must exist before /proc can be walked; spawn() returns after exec on Linux but allow a tick.
  for (let attempt = 0; attempt < 40 && !snapshotProcesses(child.pid).length; attempt++) await sleep(25);

  const pageInfo = await waitForPageList(port, 60000, spawnedAt);
  page = connectPage(pageInfo.page.webSocketDebuggerUrl);
  await once(page.socket, 'open', { signal: AbortSignal.timeout(10000) });

  const usableMs = await waitForUsableWorkspace(page, 90000, spawnedAt);
  result.coldStart = {
    firstCdpPageMs: pageInfo.firstPageMs,
    workspacePageMs: pageInfo.workspacePageMs,
    usableWorkspaceMs: usableMs,
    definition: 'milliseconds from spawn until the workspace shell (#main header, sidebar search) is mounted and .startup is gone',
  };
  result.machine.electron = await page.evaluate(`typeof process !== 'undefined' ? process.versions?.electron ?? null : navigator.userAgent.match(/Electron\\/([\\d.]+)/)?.[1] ?? null`, 3000).catch(() => null);
  result.machine.backendNode = backendNodeInfo(child.pid);

  const onboarding = await dismissOnboarding(page);
  result.coldStart.onboarding = onboarding;
  await sleep(1500);

  // Keep timers running at full rate for a comparable lag probe even if the window manager reports the window hidden.
  await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined);
  await page.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => undefined);

  result.idle = await measureWindow(child.pid, options.idleSeconds);
  result.responsiveness = await page.evaluate(LAG_PROBE_EXPRESSION, 30000).catch(error => ({ measured: false, reason: error.message }));

  if (options.browser) {
    const baseline = result.idle;
    let connection = null;
    let tabIds = [];
    try {
      const renderersBefore = snapshotProcesses(child.pid).filter(row => /--type=renderer\b/.test(row.cmdline)).length;
      connection = await openEmbeddedBrowser(child.pid);
      browserConnection = connection;
      const firstTab = await connection.createTab('about:blank');
      tabIds = [firstTab];
      const appeared = await waitForRendererIncrease(child.pid, renderersBefore, 8000);
      await sleep(1500);
      const openSnapshot = totalRss(child.pid);
      const openIdle = await measureWindow(child.pid, options.idleSeconds);
      const openLag = await page.evaluate(LAG_PROBE_EXPRESSION, 30000).catch(error => ({ measured: false, reason: error.message }));
      result.browser = {
        measured: true,
        initialTab: { tabId: firstTab, rendererObserved: appeared.observed, rendererWaitMs: appeared.ms, rendererCount: appeared.renderers, ...openSnapshot,
          rssDeltaMB: round(openSnapshot.rssMB - baseline.total.rssMB, 1) },
        openIdle,
        openLag,
        deltaVsClosedByGroup: groupDelta(baseline.groups, openIdle.groups),
      };
      let fiveTabSnapshot = openSnapshot;
      if (tabIds.length < 5) {
        for (let index = tabIds.length; index < 5; index++) {
          tabIds.push(await connection.createTab('about:blank'));
          await sleep(350);
        }
        await sleep(1500);
        fiveTabSnapshot = totalRss(child.pid);
      }
      const growth = round(fiveTabSnapshot.rssMB - openSnapshot.rssMB, 1);
      result.browser.fiveTabs = { ...fiveTabSnapshot, rssGrowthMB: growth, rssDeltaVsClosedMB: round(fiveTabSnapshot.rssMB - baseline.total.rssMB, 1) };
      // Tabs 2-5 each add the same kind of view; the mean over those four is the per-tab growth estimate.
      result.browser.perTabGrowthMB = round(growth / 4, 1);
      for (const tabId of tabIds) await connection.closeTab(tabId);
      tabIds = [];
      await sleep(2000);
      const closedSnapshot = totalRss(child.pid);
      result.browser.afterCloseTabs = { ...closedSnapshot, rssDeltaVsClosedMB: round(closedSnapshot.rssMB - baseline.total.rssMB, 1) };
    } catch (error) {
      result.browser = { measured: false, attempted: true, reason: error.message };
    } finally {
      if (connection) {
        for (const tabId of tabIds) await connection.closeTab(tabId).catch(() => undefined);
        await connection.close().catch(() => undefined);
      }
      browserConnection = null;
    }
  }
} catch (error) {
  result.error = { message: error.message, logTail: logs.slice(-4000) };
  exitCode = 1;
} finally {
  cleanupReport = await terminate().catch(error => ({ error: error.message }));
}
result.cleanup = cleanupReport;
if (result.cleanup?.leftoverProcesses) exitCode = exitCode || 1;

function printSummary() {
  if (result.error) console.error(`Measurement failed: ${result.error.message}\n${result.error.logTail}`);
  if (result.coldStart) {
    console.log(`Cold start: first CDP page ${result.coldStart.firstCdpPageMs} ms, workspace page ${result.coldStart.workspacePageMs} ms, usable ${result.coldStart.usableWorkspaceMs} ms (from spawn)`);
    if (result.coldStart.onboarding?.dismissed) console.log(`First-run onboarding dismissed in ${result.coldStart.onboarding.ms} ms`);
  }
  if (result.idle) {
    console.log(`Idle (${result.idle.seconds}s): total ${result.idle.total.cpuPercent}% CPU, ${result.idle.total.rssMB} MB RSS across ${result.idle.total.processes} processes`);
    for (const [group, values] of Object.entries(result.idle.groups).sort((a, b) => b[1].rssMB - a[1].rssMB)) {
      console.log(`  ${group.padEnd(17)} ${String(values.processes).padStart(2)} proc  ${String(values.cpuPercent).padStart(6)}%  ${String(values.rssMB).padStart(7)} MB  ${values.threads} threads`);
    }
  }
  if (result.responsiveness?.samples) {
    const lag = result.responsiveness;
    console.log(`Main-thread lag (${lag.durationMs} ms, ${lag.samples} samples): mean ${lag.meanLagMs} ms, p95 ${lag.p95LagMs} ms, max ${lag.maxLagMs} ms, visibility ${lag.visibility}`);
  }
  if (result.browser?.measured) {
    console.log(`Embedded browser: +${result.browser.initialTab.rssDeltaMB} MB RSS with one blank tab (${result.browser.openIdle.total.cpuPercent}% CPU idle), +${result.browser.fiveTabs.rssGrowthMB} MB for five tabs (~${result.browser.perTabGrowthMB} MB per extra tab), ${result.browser.afterCloseTabs.rssDeltaVsClosedMB} MB retained after closing tabs`);
    if (result.browser.openLag?.samples) console.log(`Main-thread lag with browser open: mean ${result.browser.openLag.meanLagMs} ms, p95 ${result.browser.openLag.p95LagMs} ms, max ${result.browser.openLag.maxLagMs} ms`);
  } else if (result.browser) {
    console.log(`Embedded browser not measured: ${result.browser.reason}`);
  }
  if (result.cleanup) console.log(`Cleanup: ${result.cleanup.leftoverProcesses ?? 'unknown'} processes left, scratch removed: ${result.cleanup.scratchRemoved ?? 'unknown'}`);
}

printSummary();
if (options.json) {
  await mkdir(dirname(options.json), { recursive: true });
  await writeFile(options.json, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`Wrote ${options.json}`);
}
process.exit(exitCode);
