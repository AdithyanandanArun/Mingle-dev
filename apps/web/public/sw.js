/*
 * Mingle app-shell service worker.
 *
 * Only same-origin GET requests for the built web shell are cached. API responses, WebSocket
 * traffic and provider/browser content are never intercepted or stored, so private workspace
 * and session data cannot be replayed from an offline cache.
 */
'use strict';

const CACHE_PREFIX = 'mingle-shell';
const CACHE_VERSION = 'v1';
const SHELL_CACHE = `${CACHE_PREFIX}-${CACHE_VERSION}-documents`;
const ASSET_CACHE = `${CACHE_PREFIX}-${CACHE_VERSION}-assets`;
const SHELL_URL = '/';
const PRECACHE = [
  '/manifest.webmanifest',
  '/mingle.svg',
  '/mingle-icon.png',
  '/apple-touch-icon.png',
  '/icons/mingle-192.png',
  '/icons/mingle-maskable-192.png',
  '/icons/mingle-maskable-512.png',
];

/** The hashed bundles the built shell loads; without them the offline page is blank. */
async function shellBundles(shell) {
  const document = await shell.match(SHELL_URL);
  if (!document) return [];
  const html = await document.text();
  return Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), (match) => match[1]);
}

/** Paths that carry private workspace or live transport data and must always reach the server. */
function isPrivatePath(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/') || pathname === '/ws' || pathname.startsWith('/ws/');
}

/** Content whose bytes are content-addressed or install metadata, never session data. */
function isShellAsset(pathname) {
  return pathname.startsWith('/assets/') || PRECACHE.indexOf(pathname) !== -1;
}

async function cacheNavigation(event) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(event.request);
    // Only an HTML document can stand in for the app offline; a navigation to a file must not replace it.
    const isDocument = (response.headers.get('content-type') || '').startsWith('text/html');
    if (response.ok && isDocument) await cache.put(SHELL_URL, response.clone());
    return response;
  } catch {
    const cached = await cache.match(SHELL_URL);
    return cached || Response.error();
  }
}

async function cacheAsset(event) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(event.request);
  if (cached) return cached;
  const response = await fetch(event.request);
  if (response.ok && response.type === 'basic') await cache.put(event.request, response.clone());
  return response;
}

function isFreshCache(name) {
  return name === SHELL_CACHE || name === ASSET_CACHE;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL_CACHE);
    await shell.addAll([SHELL_URL]);
    const assets = await caches.open(ASSET_CACHE);
    await assets.addAll(PRECACHE.concat(await shellBundles(shell)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((name) => name.startsWith(`${CACHE_PREFIX}-`) && !isFreshCache(name)).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin || isPrivatePath(url.pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith(cacheNavigation(event));
    return;
  }
  if (isShellAsset(url.pathname)) event.respondWith(cacheAsset(event));
});
