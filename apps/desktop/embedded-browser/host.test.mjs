import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createEmbeddedBrowserHost, createSyntheticInputTracker, cdpCookieToElectron, electronCookieToCdp, isAbortedNavigation } from './host.mjs';

/**
 * Mock Electron that records every WebContentsView, its debugger attachment and the parking windows they are attached
 * to. `behavior` injects failures for the next operation the host performs.
 */
function fakeTabElectron() {
  const behavior = { attachError: null, targetInfoError: null, loadError: null };
  const views = [];
  const windows = [];
  let targetCount = 0;
  const nextTargetId = () => ++targetCount;
  class FakeWindow {
    constructor() {
      this.children = new Set(); this.destroyedFlag = false;
      this.contentView = { addChildView: view => this.children.add(view), removeChildView: view => { if (!this.children.delete(view)) throw new Error('View is not a child of this window'); } };
      windows.push(this);
    }
    isDestroyed() { return this.destroyedFlag; }
    destroy() { this.destroyedFlag = true; }
    static getAllWindows() { return windows.filter(window => !window.isDestroyed()); }
  }
  class FakeView {
    constructor() {
      views.push(this);
      this.parentWindow = null;
      const debuggerApi = new EventEmitter();
      Object.assign(debuggerApi, { attached: false, detachCalls: 0, calls: [] });
      debuggerApi.attach = () => { if (behavior.attachError) throw behavior.attachError; debuggerApi.attached = true; };
      debuggerApi.detach = () => { if (!debuggerApi.attached) throw new Error('Not attached to the target'); debuggerApi.attached = false; debuggerApi.detachCalls++; debuggerApi.emit('detach'); };
      debuggerApi.sendCommand = async (method, params, sessionId) => {
        debuggerApi.calls.push([method, params, sessionId]);
        if (method === 'Target.getTargetInfo') {
          if (behavior.targetInfoError) throw behavior.targetInfoError;
          return { targetInfo: { targetId: `target-${nextTargetId()}` } };
        }
        return {};
      };
      this.webContents = Object.assign(new EventEmitter(), {
        debugger: debuggerApi, closed: false, destroyed: false, loaded: [],
        setBackgroundThrottling() {}, setWindowOpenHandler() {}, startPainting() {}, invalidate() {},
        getURL: () => 'about:blank', getTitle: () => '',
        isDestroyed() { return this.destroyed; },
        close() { this.closed = true; this.destroyed = true; this.emit('destroyed'); },
        async loadURL(url) { this.loaded.push(url); if (behavior.loadError) throw behavior.loadError; },
      });
    }
    setBounds() {}
    setVisible() {}
  }
  const session = { fromPartition() { return { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {}, getUserAgent: () => 'Mozilla/5.0 Chrome/120.0.0.0 Electron/44.0.0', setUserAgent() {} }; } };
  return { electron: { ipcMain: new EventEmitter(), session, app: { getVersion: () => '0.0.8' }, BrowserWindow: FakeWindow, WebContentsView: FakeView }, behavior, views, windows };
}

async function openSession(host, id) {
  const base = await host.ready;
  const response = await fetch(`${base}/sessions/${id}/browser`, { method: 'POST', headers: { authorization: `Bearer ${host.token}` } });
  assert.equal(response.status, 200);
  return host.getSession(id);
}

function fakeSocket(relay) {
  const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, sent: [], send(value) { this.sent.push(JSON.parse(value)); }, close() { this.readyState = 3; }, terminate() { this.close(); } });
  relay.attachSocket(socket);
  return socket;
}

function assertViewReleased(view) {
  assert.equal(view.webContents.closed, true, 'WebContents closed');
  assert.equal(view.webContents.debugger.attached, false, 'debugger detached');
  assert.equal(view.parentWindow, null, 'view not owned by a window');
}

test('isAbortedNavigation accepts only Electron ERR_ABORTED rejections', () => {
  assert.equal(isAbortedNavigation(Object.assign(new Error('aborted'), { code: 'ERR_ABORTED', errno: -3 })), true);
  assert.equal(isAbortedNavigation(new Error('ERR_ABORTED (-3) loading "https://example.test/"')), true);
  assert.equal(isAbortedNavigation(Object.assign(new Error('ERR_FAILED (-2) loading'), { code: 'ERR_FAILED', errno: -2 })), false);
  assert.equal(isAbortedNavigation(null), false);
  assert.equal(isAbortedNavigation(undefined), false);
});

test('failed navigation discards the view, its debugger, its parking slot and its registration', async () => {
  const tabs = fakeTabElectron();
  const host = createEmbeddedBrowserHost({ electron: tabs.electron, ws: { WebSocketServer: class { close() {} } } });
  try {
    const state = await openSession(host, 'discard_1');
    const socket = fakeSocket(state.relay);
    const failure = Object.assign(new Error('ERR_NAME_NOT_RESOLVED (-105) loading "https://unreachable.example.test/"'), { code: 'ERR_NAME_NOT_RESOLVED', errno: -105 });
    tabs.behavior.loadError = failure;
    for (let attempt = 0; attempt < 3; attempt++) {
      await assert.rejects(state.relay.createViewFromOpen('https://unreachable.example.test/'), error => error === failure);
    }
    assert.equal(tabs.views.length, 3);
    assert.equal(state.views.size, 0, 'no tab stays registered');
    for (const view of tabs.views) {
      assertViewReleased(view);
      assert.equal(view.webContents.debugger.detachCalls, 1);
    }
    assert.ok(tabs.windows.every(window => window.children.size === 0), 'no parked view remains in any window');
    await state.relay.handle(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
    assert.deepEqual(socket.sent.at(-1).result.targetInfos, []);
  } finally { await host.dispose(); }
});

test('ERR_ABORTED navigation keeps a tab that is still usable', async () => {
  const tabs = fakeTabElectron();
  const host = createEmbeddedBrowserHost({ electron: tabs.electron, ws: { WebSocketServer: class { close() {} } } });
  try {
    const state = await openSession(host, 'aborted_1');
    tabs.behavior.loadError = Object.assign(new Error('ERR_ABORTED (-3) loading "https://example.test/redirect"'), { code: 'ERR_ABORTED', errno: -3 });
    const item = await state.relay.createViewFromOpen('https://example.test/redirect');
    assert.equal(state.views.get(item.targetId), item);
    assert.equal(item.webContentsView.webContents.closed, false);
    assert.equal(item.webContentsView.webContents.debugger.attached, true);
    assert.equal(tabs.windows.some(window => window.children.has(item.webContentsView)), true, 'view stays parked');
    assert.deepEqual(item.webContentsView.webContents.loaded, ['https://example.test/redirect']);
  } finally { await host.dispose(); }
});

test('debugger attach failure leaves nothing behind and does not detach a debugger it never attached', async () => {
  const tabs = fakeTabElectron();
  const host = createEmbeddedBrowserHost({ electron: tabs.electron, ws: { WebSocketServer: class { close() {} } } });
  try {
    const state = await openSession(host, 'attach_1');
    tabs.behavior.attachError = new Error('Another debugger is already attached');
    await assert.rejects(state.relay.createViewFromOpen('https://example.test/'), error => error === tabs.behavior.attachError);
    const [view] = tabs.views;
    assertViewReleased(view);
    assert.equal(view.webContents.debugger.detachCalls, 0);
    assert.equal(state.views.size, 0);
    assert.ok(tabs.windows.every(window => window.children.size === 0));
  } finally { await host.dispose(); }
});

test('target info failure after attach detaches the debugger and releases the view', async () => {
  const tabs = fakeTabElectron();
  const host = createEmbeddedBrowserHost({ electron: tabs.electron, ws: { WebSocketServer: class { close() {} } } });
  try {
    const state = await openSession(host, 'info_1');
    tabs.behavior.targetInfoError = new Error('Target closed');
    await assert.rejects(state.relay.createViewFromOpen('https://example.test/'), error => error === tabs.behavior.targetInfoError);
    const [view] = tabs.views;
    assertViewReleased(view);
    assert.equal(view.webContents.debugger.detachCalls, 1);
    assert.equal(state.views.size, 0);
  } finally { await host.dispose(); }
});

test('renderer crash reports CDP events, leaves other tabs alone, recovers on reload and clears on load', async () => {
  const tabs = fakeTabElectron();
  const host = createEmbeddedBrowserHost({ electron: tabs.electron, ws: { WebSocketServer: class { close() {} } } });
  try {
    const state = await openSession(host, 'crash_1');
    const socket = fakeSocket(state.relay);
    const send = (id, method, params = {}, sessionId) => state.relay.handle(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    await send(1, 'Target.createTarget', { url: 'https://example.test/a' });
    const crashedId = socket.sent.at(-1).result.targetId;
    await send(2, 'Target.createTarget', { url: 'https://example.test/b' });
    const healthyId = socket.sent.at(-1).result.targetId;
    await send(3, 'Target.attachToTarget', { targetId: crashedId });
    const crashedSession = socket.sent.at(-1).result.sessionId;
    await send(4, 'Target.attachToTarget', { targetId: healthyId });
    const healthySession = socket.sent.at(-1).result.sessionId;
    const [crashedView, healthyView] = tabs.views;

    const before = socket.sent.length;
    crashedView.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 139 });
    assert.deepEqual(socket.sent.slice(before), [
      { method: 'Inspector.targetCrashed', params: {}, sessionId: crashedSession },
      { method: 'Target.targetCrashed', params: { targetId: crashedId, status: 'crashed', errorCode: 139 } },
    ]);
    assert.deepEqual(state.views.get(crashedId).crashed, { reason: 'crashed', exitCode: 139 });
    assert.equal(state.views.get(healthyId).crashed, null);

    healthyView.webContents.debugger.emit('message', {}, 'Page.loadEventFired', { timestamp: 2 });
    assert.equal(socket.sent.at(-1).sessionId, healthySession, 'the healthy tab keeps routing to its own session');

    await send(5, 'Page.reload', { ignoreCache: false }, crashedSession);
    assert.equal(crashedView.webContents.debugger.calls.at(-1)[0], 'Page.reload', 'recovery command is forwarded, not refused');
    assert.equal(socket.sent.at(-1).id, 5);
    assert.equal(socket.sent.at(-1).error, undefined);

    crashedView.webContents.emit('did-finish-load');
    assert.equal(state.views.get(crashedId).crashed, null);

    await send(6, 'Target.closeTarget', { targetId: crashedId });
    assert.equal(state.views.has(crashedId), false, 'destroyed cleanup still runs after a crash');
    assert.equal(crashedView.webContents.debugger.listenerCount('message'), 0);
  } finally { await host.dispose(); }
});

function fakeElectron() {
  const ipcMain = new EventEmitter();
  const session = { fromPartition() { return { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {}, getUserAgent: () => 'Mozilla/5.0 Chrome/120.0.0.0 Electron/44.0.0' , setUserAgent() {} }; } };
  return { ipcMain, session, app: { getVersion: () => '0.0.8' }, BrowserWindow: class { constructor() { this.contentView = { addChildView() {}, removeChildView() {} }; } static getAllWindows() { return []; } isDestroyed() { return false; } destroy() {} } };
}

test('HTTP host requires token, rejects Origin and invalid session ids', async () => {
  const host = createEmbeddedBrowserHost({ electron: fakeElectron(), ws: { WebSocketServer: class { close() {} } } });
  try {
    const base = await host.ready;
    const missing = await fetch(`${base}/sessions/good/browser`, { method: 'POST' }); assert.equal(missing.status, 401);
    const wrong = await fetch(`${base}/sessions/good/browser`, { method: 'POST', headers: { authorization: 'Bearer wrong' } }); assert.equal(wrong.status, 401);
    const origin = await fetch(`${base}/sessions/good/browser`, { method: 'POST', headers: { authorization: `Bearer ${host.token}`, origin: 'http://localhost' } }); assert.equal(origin.status, 403);
    const badId = await fetch(`${base}/sessions/%2Fbad/browser`, { method: 'POST', headers: { authorization: `Bearer ${host.token}` } }); assert.equal(badId.status, 400);
    const good = await fetch(`${base}/sessions/valid_1/browser`, { method: 'POST', headers: { authorization: `Bearer ${host.token}` } }); assert.equal(good.status, 200); assert.match((await good.json()).wsUrl, /^ws:\/\/127\.0\.0\.1:/);
  } finally { await host.dispose(); }
});

test('authenticated presentation route tracks exact presented target and fails closed', async () => {
  const host = createEmbeddedBrowserHost({ electron: fakeElectron(), ws: { WebSocketServer: class { close() {} } } });
  try {
    const base = await host.ready;
    const headers = { authorization: `Bearer ${host.token}` };
    const get = async (sessionId, targetId, extraHeaders = {}) => fetch(`${base}/sessions/${sessionId}/browser/targets/${targetId}/presentation`, { headers: { ...headers, ...extraHeaders } });
    assert.deepEqual(await (await get('unknown', 'target')).json(), { visible: false });
    await fetch(`${base}/sessions/present_1/browser`, { method: 'POST', headers });
    const state = host.getSession('present_1');
    const contents = { isDestroyed: () => false };
    const window = { isDestroyed: () => false, contentView: { addChildView() {}, removeChildView() {} } };
    const view = { webContents: contents, parentWindow: null, visible: false, setBounds() {}, setVisible(visible) { this.visible = visible; } };
    state.views.set('target_1', { targetId: 'target_1', webContentsView: view });
    assert.deepEqual(await (await get('present_1', 'missing')).json(), { visible: false });
    assert.deepEqual(await (await get('present_1', 'target_1')).json(), { visible: false });
    assert.equal(host.setPresented('present_1', 'target_1', window, view, { x: 0, y: 0, width: 10, height: 10 }), true);
    assert.equal(view.visible, true);
    assert.deepEqual(await (await get('present_1', 'target_1')).json(), { visible: true });
    host.park(view);
    assert.equal(view.visible, false);
    assert.deepEqual(await (await get('present_1', 'target_1')).json(), { visible: false });
    assert.equal(host.setPresented('present_1', 'target_1', window, view, { x: 0, y: 0, width: 10, height: 10 }), true);
    contents.isDestroyed = () => true;
    assert.deepEqual(await (await get('present_1', 'target_1')).json(), { visible: false });
    assert.equal((await get('present_1', 'target_1', { origin: 'http://localhost' })).status, 403);
  } finally { await host.dispose(); }
});

test('converts Electron and CDP cookie fields', () => {
  const electron = cdpCookieToElectron({ name: 'sid', value: 'x', domain: '.example.com', path: '/', secure: true, httpOnly: true, expires: 123, sameSite: 'Strict' });
  assert.deepEqual(electron, { url: 'https://example.com/', name: 'sid', value: 'x', path: '/', domain: '.example.com', secure: true, httpOnly: true, expirationDate: 123, sameSite: 'strict' });
  assert.deepEqual(electronCookieToCdp(electron), { name: 'sid', value: 'x', domain: '.example.com', path: '/', expires: 123, httpOnly: true, secure: true, sameSite: 'Strict' });
  assert.equal(cdpCookieToElectron({ name: 'session', value: 'v', domain: 'example.com', path: '/', expires: -1 }).expirationDate, undefined);
});

test('CDP host-only and __Host- cookies preserve host scope and secure URL semantics', () => {
  const hostOnly = cdpCookieToElectron({ name: 'sid', value: 'fake', domain: 'login.example.test', path: '/auth', secure: false });
  assert.deepEqual(hostOnly, { url: 'http://login.example.test/auth', name: 'sid', value: 'fake', path: '/auth', secure: false, httpOnly: false });
  const prefixed = cdpCookieToElectron({ name: '__Host-session', value: 'fake', domain: '.login.example.test', path: '/', secure: true, httpOnly: true });
  assert.deepEqual(prefixed, { url: 'https://login.example.test/', name: '__Host-session', value: 'fake', path: '/', secure: true, httpOnly: true });
  assert.deepEqual(electronCookieToCdp(prefixed), { name: '__Host-session', value: 'fake', domain: undefined, path: '/', expires: -1, httpOnly: true, secure: true, sameSite: undefined });
});

test('native trusted input timestamps remain eligible immediately after an agent call', () => {
  const host = createEmbeddedBrowserHost({ electron: fakeElectron(), ws: { WebSocketServer: class { close() {} } } });
  try {
    assert.equal(host.isHumanInputEvent({ isTrusted: true, timeStamp: 42 }), true);
    assert.equal(host.isHumanInputEvent({ isTrusted: true, timeStamp: 0 }), false);
    assert.equal(host.isHumanInputEvent({ isTrusted: true, timeStamp: -1 }), false);
    assert.equal(host.isHumanInputEvent({ isTrusted: false, timeStamp: 42 }), false);
    assert.equal(host.isHumanInputEvent({ isTrusted: true, timeStamp: Number.NaN }), false);
  } finally { void host.dispose(); }
});

test('synthetic input tracking only covers matching input while dispatch is active', () => {
  const input = createSyntheticInputTracker();
  const first = input.begin('Input.dispatchMouseEvent', { type: 'mousePressed' });
  const second = input.begin('Input.dispatchTouchEvent', { type: 'touchStart' });
  assert.equal(input.matches('pointer', 'down'), true);
  assert.equal(input.matches('pointer', 'up'), false);
  assert.equal(input.matches('key'), false);
  first();
  assert.equal(input.matches('pointer', 'down'), true);
  second();
  assert.equal(input.matches('pointer', 'down'), false);
});

test('dispose destroys the hidden parking window so it cannot keep the app alive', async () => {
  const tabs = fakeTabElectron();
  const host = createEmbeddedBrowserHost({ electron: tabs.electron, ws: { WebSocketServer: class { close() {} } } });
  await host.ready;
  host.park(new tabs.electron.WebContentsView());
  const [parking] = tabs.windows;
  assert.equal(parking.isDestroyed(), false);
  await host.dispose();
  assert.equal(parking.isDestroyed(), true);
  assert.deepEqual(tabs.electron.BrowserWindow.getAllWindows(), []);
});
