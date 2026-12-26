// Checks that the app updates as one complete set: node --test test-service-worker.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const vm = require('node:vm');
const { listed, updated } = require('./scripts/update-shell.js');

const source = fs.readFileSync(`${__dirname}/service-worker.js`, 'utf8');
const BASE = 'https://app.test/Tracker/';

test('the file list is current (if not: node scripts/update-shell.js)', () => {
    const now = listed(updated(source));
    const stale = listed(source).filter(({ hash }, i) => now[i].hash !== hash).map(({ file }) => file);
    assert.deepStrictEqual(stale, []);
    assert.strictEqual(updated(source), source);
});

test('a changed file gives the release its own cache, apart from the one in use', async () => {
    const nameFor = async (code) => {
        const sw = worker(release, code);
        await sw.install();
        return [...sw.stores.keys()][0];
    };
    const next = updated(source, (file, hash) => (file === './app.js' ? 'f'.repeat(16) : hash));
    const cacheName = (code) => code.match(/RELEASE = '(\w+)'/)[1];
    assert.notStrictEqual(cacheName(next), cacheName(source));
    assert.ok((await nameFor(source)).endsWith(cacheName(source)));
});

test('every script, style and import the pages use is in the set', () => {
    const files = new Set(listed(source).map(({ file }) => file));
    const need = (file, pattern) => [...fs.readFileSync(`${__dirname}/${file}`, 'utf8').matchAll(pattern)].map(m => `./${m[1]}`);
    const used = [
        ...['index.html', 'inventory.html', 'privacy.html', 'terms.html'].flatMap(f => need(f, /<(?:script|link)[^>]+(?:src|href)="(?:\.\/)?([^":]+\.(?:js|css|json|svg|png))"/g)),
        ...['app.js', 'inventory.js', 'cloud-list.js', 'sync-badge.js', 'sync-core.js', 'backup.js', 'fuel-cycles.js', 'vehicles.js', 'tracking-periods.js', 'vehicle-profile.js'].flatMap(f => need(f, /from ["']\.\/([^"']+)["']/g)),
    ];
    assert.ok(used.length > 10);
    assert.deepStrictEqual(used.filter(f => !files.has(f)), []);
});

/** Runs the real worker against a pretend site and cache storage. */
function worker(site, code = source) {
    const stores = new Map();
    const key = (r) => new URL(typeof r === 'string' ? r : r.url, BASE).href;
    const open = async (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        const store = stores.get(name);
        return {
            put: async (r, res) => { store.set(key(r), res); },
            add: async (r) => { store.set(key(r), await site(key(r))); },
            match: async (r, { ignoreSearch } = {}) => store.get(ignoreSearch ? key(r).split('?')[0] : key(r))?.clone(),
        };
    };
    const on = {};
    class Req { constructor(r, init) { this.url = key(r); this.method = 'GET'; this.mode = r.mode || init?.mode; } }
    const self = { location: `${BASE}service-worker.js`, addEventListener: (n, f) => { on[n] = f; }, clients: { claim: async () => {} }, skipWaiting() {} };
    self.location = Object.assign(new URL(self.location), {});
    vm.runInNewContext(code, {
        self, caches: { open, keys: async () => [...stores.keys()], delete: async (k) => stores.delete(k) },
        fetch: (r) => site(key(r)), Request: Req, Response, URL, crypto, setTimeout, Uint8Array, Promise,
    });
    const run = async (name) => { let work; on[name]({ waitUntil: (p) => { work = p; } }); await work; };
    const get = async (path, mode) => { let out; on.fetch({ request: Object.assign(new Req(path), { mode }), respondWith: (p) => { out = p; } }); return (await out).text(); };
    return { stores, install: () => run('install'), activate: () => run('activate'), get };
}

const release = (url) => {
    const file = new URL(url).pathname.replace('/Tracker/', '');
    return new Response(fs.readFileSync(`${__dirname}/${file}`));
};

test('one file from another release stops the whole update', async () => {
    const sw = worker(async (url) => (url.endsWith('/app.js') ? new Response('older app') : release(url)));
    await assert.rejects(sw.install(), /app\.js is from another release/);
    assert.strictEqual(sw.stores.size, 0);
});

test('a failed download stops the whole update', async () => {
    const sw = worker(async (url) => (url.endsWith('/backup.js') ? new Response('', { status: 404 }) : release(url)));
    await assert.rejects(sw.install(), /backup\.js: 404/);
    assert.strictEqual(sw.stores.size, 0);
});

test('after install the set is used as is, prices stay fresh, and both work offline', async () => {
    let online = true, newer = false;
    const sw = worker(async (url) => {
        if (!online) throw new TypeError('offline');
        if (newer) return new Response(url.includes('prices') ? 'new prices' : 'next release');
        return release(url);
    });
    await sw.install();
    sw.stores.set('fuel-tracker-v40', new Map());
    await sw.activate();
    assert.strictEqual(sw.stores.size, 1);

    newer = true;
    const app = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
    assert.strictEqual(await sw.get('app.js'), app);
    assert.strictEqual(await sw.get('fuel-prices.json?t=1'), 'new prices');
    online = false;
    assert.strictEqual(await sw.get('fuel-prices.json?t=2'), 'new prices');
    assert.strictEqual(await sw.get('./', 'navigate'), fs.readFileSync(`${__dirname}/index.html`, 'utf8'));
    assert.strictEqual(await sw.get('inventory.html?q=rice', 'navigate'), fs.readFileSync(`${__dirname}/inventory.html`, 'utf8'));
});
