/* ═══════════════════════════════════════════════════════
   Fuel Tracker — Service Worker

   The app is served as one complete set of files, all from the same release.
   A new release is downloaded in full and checked against SHELL below before
   it is used, so a weak connection or a half-finished deploy can never pair
   a new page with an old script. Until the whole set is here, the previous
   one keeps working.

   SHELL holds a fingerprint of every file, so this file changes whenever any
   of them does, and that is what makes phones update. After editing a file:
       node scripts/update-shell.js
   test-service-worker.js fails if that was forgotten, and .githooks/pre-push
   then refuses the push.
   ═══════════════════════════════════════════════════════ */

// RELEASE is written by the script too. Every release gets its own cache, so
// downloading one never touches the files the running app is using.
const RELEASE = '2f19ee81';
const CACHE_NAME = `fuel-tracker-v41-${RELEASE}`;
const FIRST_COMPLETE_SET = 41;

// How long to wait for the network before falling back to cache. Without a
// timeout, "connected to wifi with no internet" hangs the app instead of
// failing over — the common airport/hotel/lift case on a phone.
const NETWORK_TIMEOUT_MS = 4000;

const SHELL = {
    './index.html': '8a98c47a9a5ffb3f',
    './inventory.html': 'cbdf342bf3448be8',
    './reset.html': 'a1da5af6b538b17b',
    './style.css': 'e91090697ba616b6',
    './app.js': 'e5069699dda9773f',
    './inventory.js': '75c0f2605b7257a1',
    './sync-core.js': '46f8a3ac7fab42db',
    './sync-badge.js': 'ee4621610cabfaef',
    './cloud-list.js': 'b2ef7e01283da9e2',
    './backup.js': '5db1d3dbdc1e552e',
    './fuel-cycles.js': '522b564c72b580ec',
    './vehicles.js': 'c8ba9fdedbc43a98',
    './sw-register.js': 'f0fc7e20252a5133',
    './manifest.json': 'c06151c499a25a3c',
    './icons/favicon.svg': 'c367ebc53e63f22b',
    './icons/apple-touch-icon-180.png': '9a3df5a6a2a90039',
    './icons/icon-192.png': '3fc272be3d82ecbd',
    './icons/icon-512.png': '63b139b9bed3a9a6',
    './vendor/tailwind.js': '176e894661aa9cdc',
    './vendor/firebase-app.js': 'cad9c0afb80e2dbf',
    './vendor/firebase-auth.js': 'a7a6a88f8edf463b',
    './vendor/firebase-firestore.js': '7cc81764fd7c85db',
    './vendor/material-symbols.woff2': '34f2c399a0dab994',
    './vendor/fonts.css': '770b78da498f299e',
    './vendor/bodoni-moda.woff2': 'c8feeacc014bfa08',
    './vendor/dm-sans.woff2': 'd44e50f8ba200c26',
};

// Changes daily, so it is not part of the set: always asked for fresh, with
// the last copy as the fallback.
const PRICES = './fuel-prices.json';

const FINGERPRINT_LENGTH = 16;
const urlOf = (file) => new URL(file, self.location).href;
const SHELL_URLS = new Set(Object.keys(SHELL).map(urlOf));

/** Line endings are ignored: Git may change them between a computer and the site. */
async function fingerprint(buffer) {
    const bytes = new Uint8Array(buffer).filter((byte) => byte !== 13);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, FINGERPRINT_LENGTH);
}

async function download(file) {
    // cache:'reload' bypasses the browser's HTTP cache, which may hold the
    // previous release for ten minutes.
    const response = await fetch(new Request(file, { cache: 'reload' }));
    if (!response.ok) throw new Error(`${file}: ${response.status}`);
    const body = await response.arrayBuffer();
    if (await fingerprint(body) !== SHELL[file]) throw new Error(`${file} is from another release`);
    // no-cache: otherwise the browser reuses a script from memory for ten
    // minutes without asking this worker, and pairs it with a newer page.
    return new Response(body, {
        headers: { 'Content-Type': response.headers.get('Content-Type') || '', 'Cache-Control': 'no-cache' },
    });
}

// ─── Install: the complete set, or nothing ───
self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const files = Object.keys(SHELL);
        const responses = await Promise.all(files.map(download));
        const cache = await caches.open(CACHE_NAME);
        await Promise.all(files.map((file, i) => cache.put(file, responses[i])));
        await cache.add(new Request(PRICES, { cache: 'reload' })).catch(() => {});

        // From v41 on, sw-register.js says when to take over, so an update never
        // reloads the page under someone who is typing. Pages from before that
        // do not know how to, so replace those right away, as they always did.
        const releases = (await caches.keys()).map((key) => Number(key.match(/^fuel-tracker-v(\d+)$/)?.[1]));
        if (releases.some((n) => n < FIRST_COMPLETE_SET)) self.skipWaiting();
    })());
});

// ─── Activate: clean old caches ───
self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
        await self.clients.claim();
    })());
});

// ─── Fetch ───
self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;

    // Firestore talks over its own transport and does its own offline
    // queueing. Caching it would serve stale reads and break writes.
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin) return;

    const file = url.origin + url.pathname;
    if (file === urlOf('./')) event.respondWith(fromSet(urlOf('./index.html'), event.request));
    else if (SHELL_URLS.has(file)) event.respondWith(fromSet(file, event.request));
    else event.respondWith(networkFirst(event.request));
});

async function fromSet(file, request) {
    const cache = await caches.open(CACHE_NAME);
    // Missing only if the phone cleared part of its storage.
    return (await cache.match(file)) || networkFirst(request);
}

async function networkFirst(request) {
    const cache = await caches.open(CACHE_NAME);
    try {
        // GitHub Pages serves everything with max-age=600; no-cache asks the
        // server whether its copy changed. A navigation Request cannot carry
        // an init, hence the rebuild by URL.
        const fresh = request.mode === 'navigate'
            ? new Request(request.url, { cache: 'no-cache', credentials: 'same-origin' })
            : new Request(request, { cache: 'no-cache' });
        const response = await withTimeout(fetch(fresh), NETWORK_TIMEOUT_MS);
        if (response.ok && request.url.split('?')[0] === urlOf(PRICES)) await cache.put(PRICES, response.clone());
        return response;
    } catch {
        return (await cache.match(request, { ignoreSearch: true }))
            // A navigation to anything we have never seen still gets an app.
            || (request.mode === 'navigate' ? await cache.match('./index.html') : null)
            || Response.error();
    }
}

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
    ]);
}

// sw-register.js sends this when nothing would be interrupted.
self.addEventListener('message', (event) => {
    if (event.data === 'skipWaiting') self.skipWaiting();
});
