import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rawRequest, startTestApp, tmpDir, waitFor, type TestApp } from './test-utils.ts';

const route = '/api/remote-access';
const host = 'example-host.example-tailnet.ts.net:8443';
const origin = `https://${host}`;
const login = 'owner@example.invalid';
const serveHeaders = {
  host,
  'x-forwarded-host': host,
  'x-forwarded-proto': 'https',
  'tailscale-user-login': login,
};

describe.skipIf(process.platform === 'win32')('personal Tailscale gateway', () => {
  let app: TestApp;
  let root: string;
  let gatewayFile: string;
  let conflictFile: string;
  let pidFile: string;

  beforeEach(async () => {
    root = tmpDir('mingle-tailscale-test-');
    gatewayFile = path.join(root, 'target');
    conflictFile = path.join(root, 'conflict');
    pidFile = path.join(root, 'pid');
    writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Example workspace</title>');
    // This disposable CLI fixture emulates Serve's foreground config and process lifetime.
    writeFileSync(path.join(root, 'tailscale'), `#!/usr/bin/env node
const fs = require('node:fs');
const [command, ...args] = process.argv.slice(2);
const targetFile = ${JSON.stringify(gatewayFile)};
const conflictFile = ${JSON.stringify(conflictFile)};
const pidFile = ${JSON.stringify(pidFile)};
if (command === 'status' && args[0] === '--json') {
  console.log(JSON.stringify({ BackendState: 'Running', Self: { DNSName: '${host.split(':')[0]}.', UserID: 7 }, User: { 7: { LoginName: '${login}' } } }));
} else if (command === 'serve' && args.join(' ') === 'status --json') {
  const config = fs.existsSync(conflictFile) ? { TCP: { 8443: { HTTPS: true } } }
    : fs.existsSync(targetFile) ? { Foreground: { example: { Web: { '${host}': { Handlers: { '/': { Proxy: fs.readFileSync(targetFile, 'utf8') } } } } } } } : {};
  console.log(JSON.stringify(config));
} else if (command === 'serve' && args[0] === '--bg=false' && args[1] === '--https=8443') {
  fs.writeFileSync(targetFile, args[2]);
  fs.writeFileSync(pidFile, String(process.pid));
  process.on('SIGTERM', () => { fs.rmSync(targetFile, { force: true }); process.exit(0); });
  console.log('Press Ctrl+C to exit.');
  setInterval(() => {}, 1000);
} else {
  process.exit(2);
}
`, { mode: 0o700 });
    app = await startTestApp({ webDistDir: root, env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ''}` } });
  });

  afterEach(async () => {
    await app?.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  const gatewayPort = () => Number(new URL(readFileSync(gatewayFile, 'utf8')).port);

  it('serves the same workspace only to the authorized identity and fences local controls', async () => {
    expect((await app.api('GET', route)).json).toEqual({ state: 'off' });
    expect((await app.api('POST', route, {}, { origin: 'https://example.invalid' })).status).toBe(403);
    expect((await app.api('POST', route, {}, { 'x-forwarded-host': host })).status).toBe(403);
    expect((await app.api('POST', route)).json).toEqual({ state: 'on', url: origin, login });
    const uploaded = await app.upload('/api/sessions/ses_example_contract/attachments', Buffer.from('Example attachment'), 'example.txt');
    expect(uploaded.status).toBe(201);
    const attachment = await rawRequest(gatewayPort(), 'GET', `/api/attachments/${uploaded.json.id}/content`, serveHeaders);
    expect(attachment.status).toBe(200);
    expect(attachment.headers['cache-control']).toBe('no-store');
    const port = gatewayPort();
    const res = await rawRequest(port, 'GET', '/', serveHeaders);
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain(`wss://${host}`);
    expect((await rawRequest(port, 'GET', '/api/bootstrap', serveHeaders)).status).toBe(200);
    expect((await rawRequest(port, 'GET', '/api/bootstrap')).status).toBe(403);
    expect((await rawRequest(port, 'GET', '/api/bootstrap', { ...serveHeaders, 'tailscale-user-login': 'another@example.invalid' })).status).toBe(403);
    expect((await rawRequest(port, 'GET', '/api/bootstrap', { ...serveHeaders, 'tailscale-funnel-request': '?1' })).status).toBe(403);
    expect((await rawRequest(port, 'PATCH', '/api/settings', serveHeaders, '{"theme":"light"}')).status).toBe(403);
    expect((await rawRequest(port, 'PATCH', '/api/settings', { ...serveHeaders, origin: 'https://example.invalid' }, '{"theme":"light"}')).status).toBe(403);
    expect((await rawRequest(port, 'PATCH', '/api/settings', { ...serveHeaders, origin }, '{"theme":"light"}')).status).toBe(200);
    expect((await app.api('GET', '/api/bootstrap')).json.settings.theme).toBe('light');
    expect(JSON.parse((await rawRequest(port, 'GET', route, serveHeaders)).text)).toEqual({ state: 'client' });
    expect((await rawRequest(port, 'DELETE', route, { ...serveHeaders, origin })).status).toBe(403);
    expect((await rawRequest(port, 'POST', '/api/subagents/mcp', { ...serveHeaders, origin })).status).toBe(403);
    expect((await rawRequest(app.port, 'GET', '/api/bootstrap', serveHeaders)).status).toBe(403);
  });

  it('requires the remote origin for WebSockets and disconnects remote viewers when turned off', async () => {
    await app.api('POST', route);
    const endpoint = `ws://127.0.0.1:${gatewayPort()}/ws`;
    const denied = new WebSocket(endpoint, { headers: serveHeaders, origin: 'https://example.invalid' });
    await new Promise<void>((resolve, reject) => {
      denied.once('error', (error) => error.message.includes('403') ? resolve() : reject(error));
      denied.once('open', () => reject(new Error('The unexpected origin was accepted.')));
    });
    const viewer = new WebSocket(endpoint, { headers: serveHeaders, origin });
    await once(viewer, 'open');
    const closed = once(viewer, 'close');
    expect((await app.api('DELETE', route)).json).toEqual({ state: 'off' });
    await closed;
    expect(existsSync(gatewayFile)).toBe(false);
    expect((await app.api('GET', '/api/bootstrap')).status).toBe(200);
  });

  it('keeps an existing Serve route intact and recovers from a foreground CLI exit', async () => {
    writeFileSync(conflictFile, '');
    expect((await app.api('POST', route)).json).toMatchObject({ state: 'error', message: expect.stringContaining('already in use') });
    expect(existsSync(pidFile)).toBe(false);
    rmSync(conflictFile);
    expect((await app.api('POST', route)).json.state).toBe('on');
    const port = gatewayPort();
    process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGTERM');
    await waitFor(async () => (await app.api('GET', route)).json.state === 'error');
    await expect(rawRequest(port, 'GET', '/', serveHeaders)).rejects.toThrow();
    expect((await app.api('POST', route)).json.state).toBe('on');
  });
});
