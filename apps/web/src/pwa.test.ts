import { readFileSync } from 'node:fs';
import { runInContext, createContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');
const readBytes = (relative: string) => readFileSync(new URL(relative, import.meta.url));
const indexHtml = read('../index.html');
const manifest = read('../public/manifest.webmanifest');

function pngSize(path: string) {
  const bytes = readBytes(`../public${path}`);
  expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

type MockCache = { addAll: ReturnType<typeof vi.fn>; match: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn> };
type WorkerEvent = { request: Record<string, unknown>; respondWith: ReturnType<typeof vi.fn>; waitUntil: ReturnType<typeof vi.fn> };

function loadWorker() {
  const listeners = new Map<string, (event: WorkerEvent) => void>();
  const stores = new Map<string, MockCache>();
  const caches = {
    async open(name: string) {
      let store = stores.get(name);
      if (!store) {
        store = { addAll: vi.fn(async () => undefined), match: vi.fn(async () => undefined), put: vi.fn(async () => undefined) };
        stores.set(name, store);
      }
      return store;
    },
    async keys() { return [...stores.keys()]; },
    async delete(name: string) { return stores.delete(name); },
  };
  const response = { ok: true, type: 'basic', headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }), clone() { return this; } };
  const fetch = vi.fn(async () => response);
  const self = {
    location: { origin: 'http://127.0.0.1:4310' },
    addEventListener: (type: string, listener: (event: WorkerEvent) => void) => listeners.set(type, listener),
    skipWaiting: vi.fn(async () => undefined),
    clients: { claim: vi.fn(async () => undefined) },
  };
  runInContext(read('../public/sw.js'), createContext({ self, caches, fetch, Response, URL, console }));
  return { listeners, stores, caches, fetch, response };
}

const fetchEvent = (url: string, mode = 'cors', method = 'GET'): WorkerEvent => ({
  request: { url, mode, method },
  respondWith: vi.fn(),
  waitUntil: vi.fn(),
});

describe('install metadata', () => {
  it('exposes a standalone manifest with install icons that match their declared sizes', () => {
    const parsed = JSON.parse(manifest) as {
      name: string; short_name: string; start_url: string; scope: string; display: string; theme_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
    };
    expect(parsed.name).toBe('Mingle');
    expect(parsed.short_name).toBe('Mingle');
    expect(parsed.start_url).toBe('/');
    expect(parsed.scope).toBe('/');
    expect(parsed.display).toBe('standalone');
    expect(parsed.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(parsed.icons.some((icon) => icon.sizes === '192x192' && icon.purpose === 'any')).toBe(true);
    expect(parsed.icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'any')).toBe(true);
    expect(parsed.icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'maskable')).toBe(true);
    for (const icon of parsed.icons) {
      expect(icon.src.startsWith('/')).toBe(true);
      const [width, height] = icon.sizes.split('x').map(Number);
      expect(pngSize(icon.src), icon.src).toEqual({ width, height });
      expect(icon.type).toBe('image/png');
    }
  });

  it('links the manifest, Apple install metadata and safe-area-aware viewport from the document', () => {
    const viewport = /<meta name="viewport" content="([^"]+)"/.exec(indexHtml)?.[1]?.split(/,\s*/);
    expect(viewport).toEqual(expect.arrayContaining(['width=device-width', 'viewport-fit=cover', 'interactive-widget=resizes-content']));
    expect(indexHtml).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(indexHtml).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />');
    expect(indexHtml).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    expect(indexHtml).toContain('<meta name="mobile-web-app-capable" content="yes" />');
    expect(indexHtml).toContain('<meta name="apple-mobile-web-app-title" content="Mingle" />');
    expect(indexHtml).toContain('<meta name="theme-color" content="#151515" />');
    expect(indexHtml).toContain('<script src="/pwa.js" defer></script>');
    expect(pngSize('/apple-touch-icon.png')).toEqual({ width: 180, height: 180 });
    for (const area of ['top', 'bottom', 'left', 'right']) {
      expect(indexHtml).toContain(`env(safe-area-inset-${area})`);
    }
  });
});

describe('app-shell worker', () => {
  it('never intercepts API, WebSocket, cross-origin or mutating traffic', () => {
    const { listeners } = loadWorker();
    const handler = listeners.get('fetch')!;
    for (const request of [
      fetchEvent('http://127.0.0.1:4310/api/bootstrap'),
      fetchEvent('http://127.0.0.1:4310/api/attachments/private'),
      fetchEvent('http://127.0.0.1:4310/api'),
      fetchEvent('http://127.0.0.1:4310/ws', 'websocket'),
      fetchEvent('http://127.0.0.1:4310/assets/index.js', 'script', 'POST'),
      fetchEvent('https://example.com/assets/index.js', 'script'),
      fetchEvent('http://127.0.0.1:4310/src/main.tsx', 'script'),
    ]) {
      handler(request);
      expect(request.respondWith, String(request.request.url)).not.toHaveBeenCalled();
    }
  });

  it('serves navigations from the network and keeps only the shell document for offline fallback', async () => {
    const { listeners, stores } = loadWorker();
    const request = fetchEvent('http://127.0.0.1:4310/workspace?browserPopout=private', 'navigate');
    listeners.get('fetch')!(request);
    expect(request.respondWith).toHaveBeenCalledOnce();
    await request.respondWith.mock.calls[0]![0];
    const shell = stores.get('mingle-shell-v1-documents')!;
    expect(shell.put).toHaveBeenCalledOnce();
    expect(shell.put.mock.calls[0]![0]).toBe('/');
  });

  it('precaches the bundles the built shell references', async () => {
    const { listeners, stores, caches } = loadWorker();
    const shell = await caches.open('mingle-shell-v1-documents');
    shell.match.mockResolvedValue({ text: async () => '<script type="module" src="/assets/index-a1.js"></script><link rel="stylesheet" href="/assets/index-b2.css"><img src="https://example.com/assets/x.png">' });
    const install = fetchEvent('/', 'navigate');
    listeners.get('install')!(install);
    await install.waitUntil.mock.calls[0]![0];
    const precached = stores.get('mingle-shell-v1-assets')!.addAll.mock.calls[0]![0] as string[];
    expect(precached.filter((path) => path.includes('assets/'))).toEqual(['/assets/index-a1.js', '/assets/index-b2.css']);
  });

  it('does not replace the offline shell with a file opened as a page', async () => {
    const { listeners, stores, response } = loadWorker();
    response.headers = new Headers({ 'content-type': 'image/png' });
    const request = fetchEvent('http://127.0.0.1:4310/mingle-icon.png', 'navigate');
    listeners.get('fetch')!(request);
    await request.respondWith.mock.calls[0]![0];
    expect(stores.get('mingle-shell-v1-documents')!.put).not.toHaveBeenCalled();
  });

  it('precaches install assets and removes caches from earlier shell versions', async () => {
    const { listeners, stores, caches } = loadWorker();
    const install = fetchEvent('/', 'navigate');
    listeners.get('install')!(install);
    await install.waitUntil.mock.calls[0]![0];
    const addAll = stores.get('mingle-shell-v1-assets')!.addAll;
    expect(addAll).toHaveBeenCalledOnce();
    const precached = addAll.mock.calls[0]![0] as string[];
    expect(precached).toContain('/manifest.webmanifest');
    expect(precached.some((path) => path.startsWith('/api'))).toBe(false);
    expect(stores.get('mingle-shell-v1-documents')!.addAll).toHaveBeenCalledWith(['/']);

    await caches.open('mingle-shell-v0-assets');
    await caches.open('mingle-shell-v0-documents');
    await caches.open('unrelated');
    const activate = fetchEvent('/', 'navigate');
    listeners.get('activate')!(activate);
    await activate.waitUntil.mock.calls[0]![0];
    expect([...stores.keys()].sort()).toEqual(['mingle-shell-v1-assets', 'mingle-shell-v1-documents', 'unrelated']);
  });
});
