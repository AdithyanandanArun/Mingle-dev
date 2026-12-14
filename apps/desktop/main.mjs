import { app, BrowserWindow, WebContentsView, dialog, ipcMain, shell, safeStorage, session } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountKeyFilePath, createAccountKeyManager, MAX_WRAPPED_ACCOUNT_KEY_BYTES } from './account-storage/account-key.mjs';
import { createAccountKeyIpcHandler } from './account-storage/account-key-ipc.mjs';
import { configureCredentialStoreStartup, verifyCredentialStore, saveUserCredentialStore, credentialStoreOptions } from './account-storage/credential-store.mjs';
import { createProjectInvitationDispatcher, focusProjectInvitationWindow, isProjectInvitationWorkspaceUrl } from './project-invitation.mjs';
import { createEmbeddedBrowserHost, hideOwnedEmbeddedView } from './embedded-browser/host.mjs';
import { readLoginPath } from './shell-environment.mjs';
import { createWindowDecorationPreference } from './window-decoration.mjs';
import { registerWindowDecorationIpc } from './window-decoration-ipc.mjs';
import { createDesktopAppUpdate } from './app-update.mjs';
import { decideMainRendererRecovery } from './renderer-crash-policy.mjs';
import { shutdownBackend } from './backend-shutdown.mjs';

const root = app.isPackaged ? join(process.resourcesPath, 'workspace') : fileURLToPath(new URL('../../', import.meta.url));
const serverRoot = join(root, 'apps/server');
app.setName('Mingle');
const mingleUserData = app.getPath('userData');
const legacyUserData = join(dirname(mingleUserData), 'Relay');
const mingleWorkspace = join(mingleUserData, 'workspace');
const legacyWorkspace = join(legacyUserData, 'workspace');
const hasDatabase = (directory) => existsSync(join(directory, 'relay.sqlite'));
// Keep the existing Electron profile together with the workspace it belongs to. If both roots
// have a database, the legacy root wins so an earlier first-launch cannot mask the old workspace.
const userData = hasDatabase(legacyWorkspace) ? legacyUserData
  : hasDatabase(mingleWorkspace) ? mingleUserData
    : existsSync(legacyWorkspace) || existsSync(legacyUserData) ? legacyUserData
      : mingleUserData;
const credentialStoreStartup = configureCredentialStoreStartup({ app, safeStorage, userData });
mkdirSync(userData, { recursive: true, mode: 0o700 });
app.setPath('userData', userData);
app.setPath('sessionData', userData);
const windowDecoration = createWindowDecorationPreference({ userData, forceSystemTitleBar: process.argv.includes('--system-title-bar') });
const runtimeNodeOverride = process.env.MINGLE_NODE_EXECUTABLE !== undefined ? process.env.MINGLE_NODE_EXECUTABLE : process.env.RELAY_NODE_EXECUTABLE;
const runtimeNode = app.isPackaged ? join(process.resourcesPath, 'runtime/bin', process.platform === 'win32' ? 'node.exe' : 'node') : runtimeNodeOverride?.trim() || 'node';
if (process.platform === 'linux') {
  app.setDesktopName('mingle.desktop');
  app.commandLine.appendSwitch('class', 'mingle');
}
let backend;
let quitting = false;
let shutdownPending = false;
let mainWindow;
let workspaceUrl;
let embeddedBrowserHost;
let lastMainRendererCrashAt;
let mainRendererPromptOpen = false;
const embeddedViewsByWindow = new Map();
const browserWindows = new Map();
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

function isLiveWindow(window) { return Boolean(window && !window.isDestroyed()); }

const WORKSPACE_WEB_PREFERENCES = () => ({
  preload: join(dirname(fileURLToPath(import.meta.url)), 'browser-preload.cjs'),
  nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
});

/**
 * The workspace UI of a window. It runs in a child view rather than the window's own page: child views always draw
 * above a window's page, so built-in browser tabs parked beneath the UI view stay hidden while still rendering.
 */
function uiContents(window) { return window?.mingleUi?.webContents ?? window?.webContents; }

function attachWorkspaceUi(window, backgroundColor) {
  const view = new WebContentsView({ webPreferences: WORKSPACE_WEB_PREFERENCES() });
  view.setBackgroundColor(backgroundColor);
  window.contentView.addChildView(view);
  const fit = () => {
    if (window.isDestroyed()) return;
    const [width, height] = window.getContentSize();
    view.setBounds({ x: 0, y: 0, width, height });
  };
  fit();
  for (const name of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore']) window.on(name, fit);
  window.on('focus', () => { if (!view.webContents.isDestroyed()) view.webContents.focus(); });
  window.once('closed', () => { if (!view.webContents.isDestroyed()) view.webContents.close(); });
  window.mingleUi = view;
  return view;
}

ipcMain.handle('mingle.credential-store.choose', (event, backend) => {
  if (!isLiveWindow(mainWindow) || event.sender !== uiContents(mainWindow) || !isWorkspaceFrame(event)) return false;
  if (backend !== 'auto' && !['gnome-libsecret', 'kwallet5', 'kwallet6', 'kwallet'].includes(backend)) return false;
  if (backend !== 'auto' && !credentialStoreOptions({ userData }).available.includes(backend)) return false;
  return saveUserCredentialStore(userData, backend);
});
ipcMain.handle('mingle.credential-store.state', event => {
  if (!isLiveWindow(mainWindow) || event.sender !== uiContents(mainWindow) || !isWorkspaceFrame(event)) return null;
  return credentialStoreOptions({ userData });
});
ipcMain.handle('mingle.credential-store.restart', event => {
  if (!isLiveWindow(mainWindow) || event.sender !== uiContents(mainWindow) || !isWorkspaceFrame(event)) return false;
  // quit (not exit) runs before-quit, so the backend shuts down before the relaunched copy starts.
  app.relaunch();
  app.quit();
  return true;
});

function isWorkspaceFrame(event) {
  if (!workspaceUrl || event.senderFrame !== event.sender.mainFrame) return false;
  return isProjectInvitationWorkspaceUrl(event.senderFrame.url, workspaceUrl);
}

registerWindowDecorationIpc({
  ipcMain, preference: windowDecoration,
  isAllowed: event => isLiveWindow(mainWindow) && event.sender === uiContents(mainWindow) && isWorkspaceFrame(event),
});

const nativeInstaller = await import(new URL(app.isPackaged ? './native-installer.mjs' : '../../packaging/npm/native-installer.mjs', import.meta.url));
const desktopUpdate = createDesktopAppUpdate({ app, installer: nativeInstaller, resourcesPath: process.resourcesPath, workspace: () => workspaceUrl });
const updateAllowed = event => isLiveWindow(mainWindow) && event.sender === uiContents(mainWindow) && isWorkspaceFrame(event);
ipcMain.handle('mingle.app-update.state', event => updateAllowed(event) ? desktopUpdate.state() : null);
ipcMain.handle('mingle.app-update.install', (event, version) => !quitting && updateAllowed(event) ? desktopUpdate.install(version) : null);
ipcMain.handle('mingle.app-update.restart', async event => {
  if (!updateAllowed(event) || !(await desktopUpdate.state()).restartVersion || quitting) return false;
  app.relaunch();
  app.quit();
  return true;
});

function openExternalWebTarget(target, origin) {
  try {
    const parsed = new URL(target);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin !== origin) void shell.openExternal(parsed.href);
  } catch { /* invalid targets are blocked */ }
}

/**
 * Keeps the main window usable when its workspace renderer dies. The first crash reloads the page; a crash repeating
 * within the policy window asks the user to reload or quit, so a crash loop cannot reload forever.
 */
function watchWorkspaceRenderer(window) {
  const contents = uiContents(window);
  contents.on('render-process-gone', (_event, details) => {
    if (quitting || !isLiveWindow(window) || contents.isDestroyed()) return;
    const reason = details?.reason ?? 'unknown';
    const now = Date.now();
    const action = decideMainRendererRecovery({ reason, now, previousCrashAt: lastMainRendererCrashAt });
    if (action === 'ignore') return;
    lastMainRendererCrashAt = now;
    console.error(`Mingle workspace renderer exited (${reason}, exit code ${details?.exitCode ?? 'unknown'}).`);
    if (action === 'reload') {
      contents.reload();
      return;
    }
    if (mainRendererPromptOpen) return;
    mainRendererPromptOpen = true;
    // Dismissing the dialog (Escape or close) reloads: only the explicit Quit button stops running work.
    void dialog.showMessageBox(window, {
      type: 'error', title: 'Mingle', message: 'The Mingle workspace stopped unexpectedly again.',
      detail: 'Reload the workspace to continue, or quit Mingle. Running work stops when Mingle quits.',
      buttons: ['Reload', 'Quit'], defaultId: 0, cancelId: 0,
    }).then(({ response }) => {
      if (quitting || !isLiveWindow(window) || contents.isDestroyed()) return;
      if (response === 1) app.quit();
      else contents.reload();
    }).catch(error => console.error('Could not show the renderer recovery prompt.', error)).finally(() => { mainRendererPromptOpen = false; });
  });
}

function configureWorkspaceWindow(window, origin) {
  const contents = uiContents(window);
  contents.setWindowOpenHandler(({ url: target }) => {
    openExternalWebTarget(target, origin);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, target) => {
    let sameOrigin = false;
    try { sameOrigin = new URL(target).origin === origin; } catch { /* invalid targets are blocked */ }
    if (!sameOrigin) {
      event.preventDefault();
      if (/^https?:\/\//i.test(target)) void shell.openExternal(target);
    }
  });
}

function notifyBrowserPopoutClosed(sessionId) {
  if (isLiveWindow(mainWindow) && !uiContents(mainWindow).isDestroyed()) {
    uiContents(mainWindow).send('mingle.browser.popout.closed', sessionId);
  }
}

function focusMainWindow() {
  focusProjectInvitationWindow(mainWindow);
}

function sendProjectInvitation(window, token) {
  const contents = uiContents(window);
  if (!isLiveWindow(window) || window !== mainWindow || !contents || contents.isDestroyed()) return;
  if (!isProjectInvitationWorkspaceUrl(contents.getURL(), workspaceUrl)) return;
  contents.send('mingle.project-invitation', token);
}

const projectInvitationDispatcher = createProjectInvitationDispatcher({
  getWorkspaceUrl: () => workspaceUrl,
  getWindow: () => isLiveWindow(mainWindow) ? mainWindow : null,
  focusWindow: () => focusMainWindow(),
  sendInvitation: sendProjectInvitation,
});

ipcMain.handle('mingle.browser.open-popout', async (event, sessionId) => {
  if (!isLiveWindow(mainWindow) || event.sender !== uiContents(mainWindow) || !isWorkspaceFrame(event) || typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return false;
  const existing = browserWindows.get(sessionId);
  if (isLiveWindow(existing)) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return true;
  }
  const origin = new URL(workspaceUrl).origin;
  const window = new BrowserWindow({
    parent: mainWindow, title: 'Mingle Browser', width: 1120, height: 780, minWidth: 560, minHeight: 420,
    ...windowDecoration.windowOptions(),
    backgroundColor: '#111111', autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
  });
  attachWorkspaceUi(window, '#111111');
  browserWindows.set(sessionId, window);
  window.once('closed', () => {
    if (browserWindows.get(sessionId) === window) browserWindows.delete(sessionId);
    notifyBrowserPopoutClosed(sessionId);
  });
  configureWorkspaceWindow(window, origin);
  try {
    await uiContents(window).loadURL(`${workspaceUrl}/?browserPopout=${encodeURIComponent(sessionId)}`);
    if (!isLiveWindow(window)) return false;
    window.show();
    window.focus();
    return true;
  } catch {
    if (isLiveWindow(window)) window.destroy();
    return false;
  }
});

ipcMain.handle('mingle.browser.is-popout-open', (event, sessionId) => {
  if (!isLiveWindow(mainWindow) || event.sender !== uiContents(mainWindow) || !isWorkspaceFrame(event) || typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return false;
  return isLiveWindow(browserWindows.get(sessionId));
});

ipcMain.handle('mingle.browser.focus-popout', (event, sessionId) => {
  if (!isLiveWindow(mainWindow) || event.sender !== uiContents(mainWindow) || !isWorkspaceFrame(event) || typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return false;
  const window = browserWindows.get(sessionId);
  if (!isLiveWindow(window)) return false;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  return true;
});

ipcMain.handle('mingle.browser.dock-popout', (event, sessionId) => {
  let target = null;
  if (!isWorkspaceFrame(event)) return false;
  if (isLiveWindow(mainWindow) && event.sender === uiContents(mainWindow)) {
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return false;
    target = browserWindows.get(sessionId);
  } else {
    if (sessionId !== undefined) return false;
    for (const window of browserWindows.values()) if (uiContents(window) === event.sender) { target = window; break; }
  }
  if (!isLiveWindow(target)) return false;
  target.close();
  focusMainWindow();
  return true;
});

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') return reject(new Error('Could not reserve a local port'));
      probe.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitForBackend(url) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (backend?.exitCode !== null) throw new Error('Local runtime exited before it was ready.');
    try {
      const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch { /* The child is still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('The local runtime did not become ready within 15 seconds.');
}

/** The wrapped account key from an earlier launch, if any, so the credential-store check can confirm it still decrypts. */
function readExistingAccountKey(userData, workspaceDataDir) {
  try {
    const file = accountKeyFilePath(userData, workspaceDataDir);
    if (!existsSync(file) || statSync(file).size > MAX_WRAPPED_ACCOUNT_KEY_BYTES) return null;
    return readFileSync(file);
  } catch { return null; }
}

async function openWorkspace() {
  if (!existsSync(join(root, 'apps/web/dist/index.html'))) {
    throw new Error(app.isPackaged ? 'The installed application is missing its UI files. Reinstall Mingle.' : 'Build Mingle first with pnpm build, then run pnpm desktop.');
  }
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  workspaceUrl = url;
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  const dataOverride = process.env.MINGLE_DATA_DIR !== undefined ? process.env.MINGLE_DATA_DIR : process.env.RELAY_DATA_DIR;
  const workspaceDataDir = dataOverride?.trim() || join(userData, 'workspace');
  const getAccountKey = createAccountKeyManager({ userData, workspaceDataDir, safeStorage });
  const credentialStoreCheck = verifyCredentialStore({ app, safeStorage, userData, startup: credentialStoreStartup, existingKey: readExistingAccountKey(userData, workspaceDataDir) });
  if (credentialStoreCheck.status === 'relaunching') return;
  const serverRequire = createRequire(join(serverRoot, 'package.json'));
  const ws = serverRequire('ws');
  embeddedBrowserHost = createEmbeddedBrowserHost({ electron: { app, BrowserWindow, WebContentsView, ipcMain, session }, ws, getHostWindow: () => (isLiveWindow(mainWindow) ? mainWindow : null) });
  const embeddedUrl = await embeddedBrowserHost.ready;
  // Canonical values override any legacy environment inherited from another local server.
  const loginEnvironment = await readLoginPath();
  if (loginEnvironment.warning) console.warn(loginEnvironment.warning);
  const environment = {
    ...process.env, NODE_ENV: 'production', MINGLE_HOST: '127.0.0.1',
    MINGLE_PORT: String(port), PORT: String(port), MINGLE_DATA_DIR: workspaceDataDir,
    MINGLE_WEB_DIST: join(root, 'apps/web/dist'), MINGLE_ALLOWED_ORIGINS: '',
    MINGLE_ACCOUNT_IPC: '1',
    MINGLE_EMBEDDED_BROWSER_URL: embeddedUrl,
    MINGLE_EMBEDDED_BROWSER_TOKEN: embeddedBrowserHost.token,
  };
  if (process.platform !== 'win32') environment.PATH = loginEnvironment.path;
  delete environment.ELECTRON_RUN_AS_NODE;
  delete environment.NODE_OPTIONS;
  delete environment.NODE_PATH;
  if (app.isPackaged) environment.PATH = [dirname(runtimeNode), environment.PATH || (process.platform === 'win32' ? '' : '/usr/local/bin:/usr/bin:/bin')].join(delimiter);
  const serverArgs = app.isPackaged ? [join(serverRoot, 'dist/index.mjs')] : ['--import', join(serverRoot, 'node_modules/tsx/dist/loader.mjs'), join(serverRoot, 'src/index.ts')];
  backend = spawn(runtimeNode, serverArgs, {
    cwd: app.isPackaged ? userData : root,
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const keyReceiver = createAccountKeyIpcHandler({
    getAccountKey,
    send: message => new Promise((resolve, reject) => {
      if (!backend?.connected) return reject(new Error('IPC unavailable'));
      backend.send(message, error => error ? reject(error) : resolve());
    }),
  });
  backend.on('message', keyReceiver);
  let startupErrors = '';
  backend.stdout.on('data', chunk => process.stdout.write(chunk));
  backend.stderr.on('data', chunk => {
    startupErrors = (startupErrors + chunk.toString()).slice(-4000);
    process.stderr.write(chunk);
  });
  backend.on('error', error => {
    if (!quitting) {
      dialog.showErrorBox('Mingle runtime failed', error.message);
      app.quit();
    }
  });
  backend.on('exit', () => {
    if (!quitting && BrowserWindow.getAllWindows().length) {
      dialog.showErrorBox('Mingle runtime stopped', 'The local runtime stopped. Restart Mingle to reconnect your workspace.');
      app.quit();
    }
  });
  try { await waitForBackend(url); }
  catch (error) { throw new Error(`${error.message}\n${startupErrors}`); }
  const window = new BrowserWindow({
    title: 'Mingle', icon: app.isPackaged ? join(root, 'apps/web/dist/mingle-icon.png') : join(root, 'apps/web/public/mingle-icon.png'),
    ...windowDecoration.windowOptions(),
    width: 1540, height: 1000, minWidth: 900, minHeight: 620,
    backgroundColor: '#0a0a0a', autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
  });
  attachWorkspaceUi(window, '#0a0a0a');
  mainWindow = window;
  // The hidden embedded-browser parking window keeps the app alive, so window-all-closed never fires once the
  // workspace is closed. Closing the workspace therefore quits the app on every platform, as window-all-closed already did.
  window.once('closed', () => { if (!quitting) app.quit(); });
  configureWorkspaceWindow(window, new URL(url).origin);
  watchWorkspaceRenderer(window);
  await uiContents(window).loadURL(projectInvitationDispatcher.getStartupUrl());
  focusMainWindow();
  projectInvitationDispatcher.markWorkspaceReady();
}

function rectIsValid(rect, window) {
  if (!rect || typeof rect !== 'object' || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key]) && rect[key] >= 0)) return false;
  const size = window.getContentSize();
  return rect.width > 0 && rect.height > 0 && rect.x + rect.width <= size[0] && rect.y + rect.height <= size[1];
}

function embeddedWindowForSender(sender) {
  const event = { sender, senderFrame: sender?.mainFrame };
  if (!isWorkspaceFrame(event)) return null;
  if (isLiveWindow(mainWindow) && sender === uiContents(mainWindow)) return mainWindow;
  for (const window of browserWindows.values()) if (isLiveWindow(window) && sender === uiContents(window)) return window;
  return null;
}

ipcMain.handle('mingle.browser.embedded.show', (event, sessionId, targetId, rect) => {
  const window = embeddedWindowForSender(event.sender);
  if (!window || !SESSION_ID_PATTERN.test(sessionId) || typeof targetId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(targetId) || !rectIsValid(rect, window)) return false;
  const item = embeddedBrowserHost?.getSession(sessionId)?.views.get(targetId);
  if (!item) return false;
  // A WebContentsView has exactly one native parent. Remove stale bookkeeping from
  // whichever window last owned it before changing its parent.
  for (const [owner, attached] of embeddedViewsByWindow) {
    if (owner === window) continue;
    attached.delete(item.webContentsView);
    if (!attached.size) embeddedViewsByWindow.delete(owner);
  }
  const attached = embeddedViewsByWindow.get(window) ?? new Set();
  for (const view of attached) if (view !== item.webContentsView) embeddedBrowserHost.park(view);
  attached.clear();
  if (!embeddedBrowserHost.setPresented(sessionId, targetId, window, item.webContentsView, rect)) return false;
  attached.add(item.webContentsView);
  embeddedViewsByWindow.set(window, attached);
  return true;
});

ipcMain.handle('mingle.browser.embedded.hide', (event, sessionId) => {
  const window = embeddedWindowForSender(event.sender);
  if (!window || !SESSION_ID_PATTERN.test(sessionId)) return false;
  const attached = embeddedViewsByWindow.get(window);
  if (!attached) return true;
  const sessionViews = new Set([...(embeddedBrowserHost?.getSession(sessionId)?.views.values() ?? [])].map(item => item.webContentsView));
  for (const view of [...attached]) {
    if (!sessionViews.has(view)) continue;
    // A late hide from an old popout must not park a view that has since moved
    // to another window.
    if (!hideOwnedEmbeddedView(window, view, embeddedBrowserHost.park)) { attached.delete(view); continue; }
    attached.delete(view);
  }
  return true;
});

function receiveProjectInvitation(value) {
  projectInvitationDispatcher.accept(value);
}

// Protocol links arrive in argv on Linux/Windows cold launches and in open-url
// on macOS. Invalid command-line arguments are ignored without logging them.
for (const argument of process.argv.slice(1)) receiveProjectInvitation(argument);
app.on('open-url', (event, value) => {
  event.preventDefault();
  receiveProjectInvitation(value);
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  if (app.isPackaged && (process.platform === 'linux' || process.platform === 'win32')) {
    try { app.setAsDefaultProtocolClient('mingle'); } catch { /* Native installers also register the packaged handler. */ }
  }
  app.on('second-instance', (_event, argv) => {
    for (const argument of argv) receiveProjectInvitation(argument);
    focusMainWindow();
  });
  app.whenReady().then(openWorkspace).catch(error => {
    dialog.showErrorBox('Could not start Mingle', error.message);
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
  // Runs once the backend has exited (before-quit waits for it), so the server never talks to a closed relay.
  app.on('will-quit', () => { void embeddedBrowserHost?.dispose(); });
  app.on('before-quit', event => {
    quitting = true;
    if (backend && backend.exitCode === null && backend.signalCode === null) {
      event.preventDefault();
      if (shutdownPending) return;
      shutdownPending = true;
      const child = backend;
      // Resolves once the backend has exited: it is asked over IPC (SIGTERM only as a fallback) and SIGKILLed after 38 s.
      void shutdownBackend(child).then(() => {
        if (backend === child) backend = undefined;
        app.quit();
      });
    }
  });
}
