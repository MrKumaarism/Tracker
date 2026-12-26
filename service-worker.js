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
const RELEASE = '071e54d7';
const CACHE_NAME = `fuel-tracker-v41-${RELEASE}`;
const FIRST_COMPLETE_SET = 41;

// How long to wait for the network before falling back to cache. Without a
// timeout, "connected to wifi with no internet" hangs the app instead of
// failing over — the common airport/hotel/lift case on a phone.
const NETWORK_TIMEOUT_MS = 4000;

const SHELL = {
    './index.html': '66158044618ac298',
    './inventory.html': '8e9e6f9ae0d84ac2',
    './privacy.html': '9d0714a1eea2728a',
    './terms.html': 'ee87ce247be9758b',
    './reset.html': '1ed6bbbc8c2366b6',
    './utilities.css': 'd92b400fbb166da1',
    './style.css': 'dc017e875e8144fb',
    './app.js': '414e71038730b093',
    './inventory.js': '8fb6cdc1879712f4',
    './sync-core.js': '7941faea3002da5f',
    './sync-badge.js': '62d727bb278cbc93',
    './cloud-list.js': 'b2ef7e01283da9e2',
    './backup.js': '99a096549aeb76fd',
    './fuel-cycles.js': 'eb17d9d74419b8b5',
    './tracking-periods.js': '1e449d18c6b86100',
    './vehicle-profile.js': '6cc50e23c5ccc30d',
    './vehicles.js': '9508be00f9f42770',
    './sw-register.js': 'f0fc7e20252a5133',
    './manifest.json': 'c7d1c7a71c5092e6',
    './icons/favicon.svg': 'c367ebc53e63f22b',
    './icons/apple-touch-icon-180.png': '9a3df5a6a2a90039',
    './icons/icon-192.png': '3fc272be3d82ecbd',
    './icons/icon-512.png': '63b139b9bed3a9a6',
    './vendor/firebase-app.js': 'cad9c0afb80e2dbf',
    './vendor/firebase-auth.js': 'a7a6a88f8edf463b',
    './vendor/firebase-firestore.js': '7cc81764fd7c85db',
    './vendor/fonts.css': '125eb82abc547115',
    './vendor/patrick-hand.woff2': '8b53d0eb53b78a55',
    './vendor/nunito.woff2': '2af868971cf59488',
    './vendor/nunito-rupee.woff2': '1ab81ad5cf109362',
    './vendor/fira-code.woff2': '928650deec008f12',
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
