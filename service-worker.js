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
const RELEASE = '12a3f879';
const CACHE_NAME = `fuel-tracker-v41-${RELEASE}`;
const FIRST_COMPLETE_SET = 41;

// How long to wait for the network before falling back to cache. Without a
// timeout, "connected to wifi with no internet" hangs the app instead of
// failing over — the common airport/hotel/lift case on a phone.
const NETWORK_TIMEOUT_MS = 4000;

const SHELL = {
    './index.html': 'a129a9daffa46f22',
    './inventory.html': '4ab22a420c16649b',
    './privacy.html': 'fe4fbaa74c1e04ac',
    './terms.html': '72d248c8b1b490fc',
    './reset.html': '3d764586596efd65',
    './utilities.css': 'd11f0f45060564ea',
    './style.css': 'e761c1b102d7099c',
    './app.js': '59090692a8204f42',
    './inventory.js': '6fb284ec26268f6f',
    './sync-core.js': '7941faea3002da5f',
    './sync-badge.js': '62d727bb278cbc93',
    './cloud-list.js': 'b2ef7e01283da9e2',
    './backup.js': '99a096549aeb76fd',
    './fuel-cycles.js': '7f8707d65bcde0ac',
    './tracking-periods.js': '54dbeb7cf1d6acc0',
    './insights.js': 'e3e8e29f455d63b4',
    './charts.js': '40fc89ba2c2830f1',
    './vehicle-art.js': '8b515e4194d036c9',
    './vehicle-profile.js': 'fd01a24f8203185f',
    './vehicles.js': '9508be00f9f42770',
    './sw-register.js': 'f0fc7e20252a5133',
    './manifest.json': '01ee8dd7571530a2',
    './icons/favicon.svg': 'c367ebc53e63f22b',
    './icons/apple-touch-icon-180.png': '9a3df5a6a2a90039',
    './icons/icon-192.png': '3fc272be3d82ecbd',
    './icons/icon-512.png': '63b139b9bed3a9a6',
    './vendor/firebase-app.js': 'cad9c0afb80e2dbf',
    './vendor/firebase-auth.js': 'a7a6a88f8edf463b',
    './vendor/firebase-firestore.js': '7cc81764fd7c85db',
    './vendor/fonts.css': '00e6b312ccdfaf10',
    './vendor/barlow-500.woff2': 'b095dfd194fa466c',
    './vendor/barlow-700.woff2': 'b9d7ab7e1ce25dfb',
    './vendor/barlow-condensed-700.woff2': '91133d499ba228a2',
    './vendor/nunito-rupee.woff2': '1ab81ad5cf109362',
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
