// Checks for the storage and sync rules: node --test test-sync-core.js
// No network, no Firebase. A Map stands in for localStorage and a small fake
// stands in for the cloud, so every failure mode can be forced on demand.
const test = require('node:test');
const assert = require('node:assert');

const KEY = 'rows';
const load = () => import('./sync-core.js');

function fakeStorage(seed = {}) {
    const map = new Map(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
    return {
        full: false,
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem(k, v) { if (this.full) throw new Error('QuotaExceededError'); map.set(k, String(v)); },
        removeItem: (k) => map.delete(k),
        json: (k) => (map.has(k) ? JSON.parse(map.get(k)) : null),
    };
}

/** A device: its own storage plus a sync session pointed at a shared cloud. */
async function device(cloud, uid, seed = {}, { storage = fakeStorage(seed), owner = uid, ask, markers = false } = {}) {
    const { createStore, createSync } = await load();
    const store = createStore({ storage, key: KEY, extraKeys: ['vehicles'] });
    store.resolveOwner(owner);
    const log = [];
    const sync = createSync({
        store,
        markers,
        write: (row, opts) => cloud.write(uid, row, opts),
        remove: (id, deletedAt) => cloud.remove(uid, id, markers ? deletedAt : undefined),
        onEvent: (e) => log.push(e),
        askToAdopt: ask,
    });
    sync.start(uid);
    return {
        store, storage, sync, log,
        ids: () => store.rows().map(r => r.id).sort(),
        row: (id) => store.rows().find(r => r.id === id),
        pull: async (confirmed = true) => { sync.snapshot(cloud.docs(uid), { confirmed }); await settle(); },
        pullMarkers: async (confirmed = true) => { sync.markers(cloud.markers(uid), { confirmed }); await settle(); },
    };
}

const settle = () => new Promise(r => setTimeout(r, 5));

function fakeCloud() {
    const users = {};
    const of = (uid) => (users[uid] ??= new Map());
    return {
        reject: null,
        hang: false,
        writes: [],
        docs: (uid) => [...of(uid).values()].map(row => ({ row: { ...row }, unsent: false })),
        put: (uid, row) => of(uid).set(row.id, row),
        drop: (uid, id) => of(uid).delete(id),
        ids: (uid) => [...of(uid).keys()].sort(),
        marks: {},
        markers(uid) { return Object.entries(this.marks[uid] || {}).map(([id, deletedAt]) => ({ id, deletedAt })); },
        get: (uid, id) => of(uid).get(id),
        async write(uid, row, { revive } = {}) {
            this.writes.push(row.id);
            for (const [k, v] of Object.entries(row)) if (v === undefined) throw new Error(`Unsupported field value: undefined (${k})`);
            if (this.hang) return new Promise(() => {});
            if (this.reject) throw Object.assign(new Error(this.reject), { code: this.reject });
            of(uid).set(row.id, { ...row });
            if (revive) delete this.marks[uid]?.[row.id];
        },
        async remove(uid, id, deletedAt) {
            if (this.reject) throw Object.assign(new Error(this.reject), { code: this.reject });
            of(uid).delete(id);
            if (deletedAt) (this.marks[uid] ??= {})[id] = deletedAt;
        },
    };
}

const row = (id, updatedAt, extra = {}) => ({ id, spent: 100, createdAt: 1, updatedAt, ...extra });

// ─── The confirmed data-loss defect ───

test('an entry with an undefined field reaches the cloud and stays local', async () => {
    const cloud = fakeCloud();
    const d = await device(cloud, 'A');
    await d.pull();
    d.sync.commit({ set: [row('petrol', 10, { odometer: undefined })] });
    await settle();
    assert.deepStrictEqual(cloud.ids('A'), ['petrol']);
    cloud.put('A', row('other', 20));
    await d.pull();
    assert.deepStrictEqual(d.ids(), ['other', 'petrol']);
    assert.equal(d.sync.status().state, 'synced');
});

test('a rejected write never removes the local row, and is reported', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('old', 1));
    const d = await device(cloud, 'A');
    await d.pull();
    cloud.reject = 'permission-denied';
    d.sync.commit({ set: [row('new', 10)] });
    await settle();
    await d.pull();
    await d.pull();
    assert.deepStrictEqual(d.ids(), ['new', 'old']);
    assert.equal(d.sync.status().state, 'failed');
    assert.equal(cloud.writes.length, 1, 'must not hammer the server on every snapshot');
    cloud.reject = null;
    d.sync.retry();
    await settle();
    assert.deepStrictEqual(cloud.ids('A'), ['new', 'old']);
    assert.equal(d.sync.status().state, 'synced');
});

test('a rejected edit is kept rather than reverted by the next snapshot', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('x', 1, { spent: 300 }));
    const d = await device(cloud, 'A');
    await d.pull();
    cloud.reject = 'unavailable';
    d.sync.commit({ set: [row('x', 5, { spent: 350 })] });
    await settle();
    await d.pull();
    assert.equal(d.row('x').spent, 350);
});

// ─── Offline ───

test('offline save, edit and delete survive a restart and reach the cloud', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('keep', 1));
    cloud.put('A', row('gone', 1));
    const d = await device(cloud, 'A');
    await d.pull();
    d.sync.disconnected();
    d.sync.commit({ set: [row('added', 10), row('keep', 11, { spent: 999 })], del: ['gone'] });
    await settle();
    assert.equal(cloud.writes.length, 0, 'nothing is sent while offline');
    assert.equal(d.sync.status().state, 'pending');
    assert.equal(d.sync.status().waiting, 3);

    const again = await device(cloud, 'A', {}, { storage: d.storage });
    await again.pull(false);
    assert.deepStrictEqual(again.ids(), ['added', 'keep'], 'a cached snapshot must not undo offline work');
    await again.pull();
    assert.deepStrictEqual(cloud.ids('A'), ['added', 'keep']);
    assert.equal(cloud.get('A', 'keep').spent, 999);
});

test('an empty cached snapshot removes nothing', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('x', 1));
    const d = await device(cloud, 'A');
    await d.pull();
    d.sync.snapshot([], { confirmed: false });
    assert.deepStrictEqual(d.ids(), ['x']);
});

test('only the changed row is uploaded', async () => {
    const cloud = fakeCloud();
    for (let i = 0; i < 5; i++) cloud.put('A', row('r' + i, 1));
    const d = await device(cloud, 'A');
    await d.pull();
    d.sync.commit({ set: [row('r2', 9)] });
    await settle();
    assert.deepStrictEqual(cloud.writes, ['r2']);
});

test('a write that never answers stays pending and is not sent twice', async () => {
    const cloud = fakeCloud();
    const d = await device(cloud, 'A');
    await d.pull();
    cloud.hang = true;
    d.sync.commit({ set: [row('x', 5)] });
    await d.pull();
    assert.deepStrictEqual(d.ids(), ['x']);
    assert.equal(cloud.writes.length, 1);
    assert.equal(d.sync.status().state, 'pending');
});

test('editing again while the first save is in flight keeps the second edit pending', async () => {
    const cloud = fakeCloud();
    const d = await device(cloud, 'A');
    await d.pull();
    d.sync.commit({ set: [row('x', 5, { spent: 1 })] });
    d.sync.commit({ set: [row('x', 6, { spent: 2 })] });
    await settle();
    assert.equal(cloud.get('A', 'x').spent, 2);
    assert.equal(d.sync.status().state, 'synced');
});

// ─── Several devices ───

test('a row deleted on another device does not come back', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('x', 1));
    const phone = await device(cloud, 'A');
    const laptop = await device(cloud, 'A');
    await phone.pull();
    await laptop.pull();
    laptop.sync.commit({ del: ['x'] });
    await settle();
    await phone.pull();
    assert.deepStrictEqual(phone.ids(), []);
    assert.deepStrictEqual(cloud.ids('A'), []);
});

test('a stale offline device does not overwrite a newer edit', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('x', 1, { spent: 1 }));
    const phone = await device(cloud, 'A');
    await phone.pull();
    phone.sync.disconnected();
    phone.sync.commit({ set: [row('x', 5, { spent: 5 })] });
    cloud.put('A', row('x', 9, { spent: 9 }));
    await phone.pull();
    assert.equal(phone.row('x').spent, 9);
    assert.equal(cloud.get('A', 'x').spent, 9);
    const saved = phone.store.recovered();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].row.spent, 5, 'the losing version is kept for recovery');
});

test('an old copy written over a newer edit is corrected', async () => {
    const cloud = fakeCloud();
    const d = await device(cloud, 'A');
    await d.pull();
    d.sync.commit({ set: [row('x', 9, { spent: 9 })] });
    await settle();
    cloud.put('A', row('x', 3, { spent: 3 }));
    await d.pull();
    assert.equal(d.row('x').spent, 9);
    assert.equal(cloud.get('A', 'x').spent, 9);
});

test('a row with no edit time follows the cloud instead of guessing', async () => {
    const cloud = fakeCloud();
    const d = await device(cloud, 'A');
    await d.pull();
    d.sync.commit({ set: [row('x', 9, { price: 9 })] });
    await settle();
    cloud.put('A', { id: 'x', createdAt: 1, price: 4 });
    await d.pull();
    assert.equal(d.row('x').price, 4);
});

// ─── Accounts ───

test('switching accounts never uploads or shows the first account\'s rows', async () => {
    const cloud = fakeCloud();
    const a = await device(cloud, 'A');
    a.storage.setItem('vehicles', JSON.stringify(['A car']));
    await a.pull();
    a.sync.commit({ set: [row('a1', 5)] });
    await settle();
    a.sync.disconnected();
    a.sync.commit({ set: [row('a-offline', 6)] });
    a.sync.stop();

    const b = await device(cloud, 'B', {}, { storage: a.storage });
    await b.pull();
    assert.deepStrictEqual(b.ids(), []);
    assert.equal(b.storage.json('vehicles'), null, 'vehicles belong to the account too');
    assert.deepStrictEqual(cloud.ids('B'), []);

    const back = await device(cloud, 'A', {}, { storage: a.storage });
    assert.deepStrictEqual(back.ids(), ['a-offline', 'a1']);
    assert.deepStrictEqual(back.storage.json('vehicles'), ['A car']);
    await back.pull();
    assert.deepStrictEqual(cloud.ids('A'), ['a-offline', 'a1']);
});

test('a reply that lands after an account switch does not touch the new account', async () => {
    const cloud = fakeCloud();
    const a = await device(cloud, 'A');
    await a.pull();
    a.sync.commit({ set: [row('a1', 5)] });
    a.sync.stop();
    const b = await device(cloud, 'B', {}, { storage: a.storage });
    await settle();
    await b.pull();
    assert.deepStrictEqual(b.ids(), []);
    assert.deepStrictEqual(cloud.ids('B'), []);
});

test('entries made without an account reach one only after the person says so', async () => {
    for (const answer of [true, false]) {
        const cloud = fakeCloud();
        cloud.put('A', row('a1', 1));
        const storage = fakeStorage();
        const store = (await load()).createStore({ storage, key: KEY });
        store.resolveOwner(null);
        store.commit({ set: [row('guest', 5)] });
        let reply = null;
        const d = await device(cloud, 'A', {}, { storage, owner: null, ask: (n, r) => { reply = r; assert.equal(n, 1); } });
        await d.pull();
        assert.deepStrictEqual([cloud.ids('A'), d.ids()], [['a1'], ['guest']], 'nothing moves before the answer');
        reply(answer);
        await d.pull();
        assert.deepStrictEqual(cloud.ids('A'), answer ? ['a1', 'guest'] : ['a1']);
        assert.deepStrictEqual(d.ids(), answer ? ['a1', 'guest'] : ['a1']);
    }
});

test('vehicles made without an account also wait for the answer', async () => {
    const { createStore, createSync } = await load();
    const storage = fakeStorage({ vehicles: ['mine'] });
    const store = createStore({ storage, key: KEY, extraKeys: ['vehicles'], hasExtras: () => storage.getItem('vehicles') !== null });
    store.resolveOwner(null);
    let asked = 0;
    const sync = createSync({ store, write: async () => {}, remove: async () => {}, askToAdopt: (n, reply) => { asked++; reply(false); } });
    sync.start('A');
    sync.snapshot([], { confirmed: true });
    assert.deepStrictEqual([asked, store.owner(), storage.getItem('vehicles')], [1, 'A', null]);
});

test('logging out puts the account aside, with its unsent changes, until it signs in again', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('a1', 1));
    const d = await device(cloud, 'A');
    d.storage.setItem('vehicles', JSON.stringify(['private']));
    await d.pull();
    cloud.reject = 'unavailable';
    d.sync.commit({ set: [row('unsent', 5)] });
    await settle();
    cloud.reject = null;
    d.sync.stop();
    d.store.signedOut({ hide: true });
    assert.deepStrictEqual([d.ids(), d.store.owner(), d.storage.getItem('vehicles')], [[], null, null]);
    assert.ok(d.store.isAside('A'));

    // Someone without an account uses the device, then A returns and adds that entry.
    d.store.commit({ set: [row('guest', 6)] });
    const again = await device(cloud, 'A', {}, { storage: d.storage, owner: null, ask: (n, reply) => reply(true) });
    assert.deepStrictEqual(again.ids(), ['guest']);
    await again.pull();
    assert.deepStrictEqual([cloud.ids('A'), again.ids()], [['a1', 'guest', 'unsent'], ['a1', 'guest', 'unsent']]);
    assert.deepStrictEqual(again.storage.json('vehicles'), ['private']);
    again.sync.stop();
    again.store.signedOut({ hide: true });
    assert.deepStrictEqual(again.ids(), [], 'the added entry is now the account\'s alone');
});

test('"Keep separate" is remembered for that account and these records, and never means Add', async () => {
    const { createStore } = await load();
    const cloud = fakeCloud();
    const storage = fakeStorage();
    const store = createStore({ storage, key: KEY });
    store.resolveOwner(null);
    store.commit({ set: [row('guest', 5)] });
    const asked = [];
    const signIn = async (uid, answer) => {
        const d = await device(cloud, uid, {}, { storage, owner: null, ask: (n, reply) => { asked.push(uid); reply(answer); } });
        await d.pull();
        d.sync.stop();
        return d;
    };
    const first = await signIn('A', false);
    first.store.signedOut({ hide: true });
    assert.deepStrictEqual(first.ids(), ['guest']);
    first.store.commit({ set: [row('guest-2', 6)] });

    const again = await signIn('A', true);
    assert.deepStrictEqual([asked, again.ids(), cloud.ids('A')], [['A'], [], []], 'not asked twice, nothing added');
    again.store.signedOut({ hide: true });
    const other = await signIn('B', false);
    assert.deepStrictEqual([asked, cloud.ids('B')], [['A', 'B'], []], 'another account is asked');
    assert.deepStrictEqual(other.store.localAside().rows.map(r => r.id).sort(), ['guest', 'guest-2']);
});

test('records kept separate can be added later, once', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('a1', 1));
    const storage = fakeStorage();
    const store = (await load()).createStore({ storage, key: KEY });
    store.resolveOwner(null);
    store.commit({ set: [row('guest', 5)] });
    const d = await device(cloud, 'A', {}, { storage, owner: null, ask: (n, reply) => reply(false) });
    await d.pull();
    assert.deepStrictEqual(cloud.ids('A'), ['a1']);
    d.sync.addLocal();
    await settle();
    assert.deepStrictEqual([cloud.ids('A'), d.ids(), d.store.localAside()], [['a1', 'guest'], ['a1', 'guest'], null]);
});

test('a session that ends by itself never swaps the account for the local records', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('a1', 1));
    const storage = fakeStorage();
    const store = (await load()).createStore({ storage, key: KEY });
    store.resolveOwner(null);
    store.commit({ set: [row('guest', 5)] });
    const d = await device(cloud, 'A', {}, { storage, owner: null, ask: (n, reply) => reply(false) });
    await d.pull();
    d.sync.stop();
    d.store.signedOut();
    assert.deepStrictEqual([d.ids(), d.store.owner()], [['a1'], 'A']);
    d.store.signedOut({ hide: true });
    assert.deepStrictEqual(d.ids(), ['guest']);
});

test('each storage state has its own words', async () => {
    const { describeSync } = await import('./sync-badge.js');
    const say = (state, extra) => describeSync({ state, waiting: 0, ...extra });
    const texts = [say('local'), say('local', { isChecking: true }), say('local', { isAccountCopy: true }), say('undecided'),
        say('connecting'), say('synced'), say('failed'), say('pending', { waiting: 2 }), say('connecting', { isOffline: true }), say('pending', { waiting: 2, isOffline: true })];
    assert.ok(texts.every(Boolean));
    assert.strictEqual(new Set(texts).size, texts.length - 1, 'only checking and connecting read the same');
    assert.strictEqual(say('local', { isOffline: true }), say('local'), 'without an account, offline changes nothing');
});

test('an empty device brings back what was put aside for the account', async () => {
    const cloud = fakeCloud();
    const d = await device(cloud, 'A');
    cloud.reject = 'unavailable';
    d.sync.commit({ set: [row('unsent', 5)] });
    cloud.reject = null;
    d.sync.stop();
    d.store.signedOut({ hide: true });
    const again = await device(cloud, 'A', {}, { storage: d.storage, owner: null });
    await again.pull();
    assert.deepStrictEqual(cloud.ids('A'), ['unsent']);
});

test('a tab still signed in cannot send or store anything after another tab logged out', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('a1', 1));
    const d = await device(cloud, 'A');
    await d.pull();
    d.store.signedOut({ hide: true });
    d.store.commit({ set: [row('guest', 5)] });
    await d.pull();
    assert.deepStrictEqual([cloud.ids('A'), d.ids()], [['a1'], ['guest']]);
});

test('a session that ends by itself keeps the rows on the device, still owned by that account', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('x', 1));
    const d = await device(cloud, 'A');
    await d.pull();
    d.sync.stop();
    d.store.signedOut();
    d.store.commit({ set: [row('later', 5)] });
    const b = await device(cloud, 'B', {}, { storage: d.storage });
    await b.pull();
    assert.deepStrictEqual(cloud.ids('B'), []);
});

// ─── Upgrading from the version before this one ───

test('upgrade with a live session: local-only rows and newer edits are uploaded', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('x', 1, { spent: 300 }));
    const d = await device(cloud, 'A', { [KEY]: [row('x', 5, { spent: 350 }), row('never-synced', 4)] });
    await d.pull();
    assert.deepStrictEqual(cloud.ids('A'), ['never-synced', 'x']);
    assert.equal(cloud.get('A', 'x').spent, 350);
});

test('upgrade while signed out: ownership is unclear, so nothing uploads until answered', async () => {
    for (const answer of [true, false]) {
        const cloud = fakeCloud();
        cloud.put('B', row('b1', 1));
        let asked = null;
        const storage = fakeStorage({ [KEY]: [row('mystery', 4)] });
        const d = await device(cloud, 'B', {}, { storage, owner: null, ask: (n, reply) => { asked = { n, reply }; } });
        await d.pull();
        assert.equal(asked.n, 1);
        assert.deepStrictEqual(cloud.ids('B'), ['b1']);
        assert.deepStrictEqual(d.ids(), ['mystery'], 'still visible while undecided');
        asked.reply(answer);
        await d.pull();
        assert.deepStrictEqual(cloud.ids('B'), answer ? ['b1', 'mystery'] : ['b1']);
        assert.deepStrictEqual(d.ids(), answer ? ['b1', 'mystery'] : ['b1']);
        if (!answer) {
            d.sync.stop();
            d.store.signedOut({ hide: true });
            assert.deepStrictEqual(d.ids(), ['mystery'], 'logging out brings the unclaimed rows back');
        }
    }
});

test('upgrade while signed out: no question when the account already has every row', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('x', 1));
    let asked = false;
    const d = await device(cloud, 'A', { [KEY]: [row('x', 1)] }, { owner: null, ask: () => { asked = true; } });
    await d.pull();
    assert.equal(asked, false);
    assert.equal(d.store.owner(), 'A');
});

// ─── Storage trouble ───

test('a full disk fails the save loudly and leaves stored rows intact', async () => {
    const { createStore } = await load();
    const storage = fakeStorage();
    const store = createStore({ storage, key: KEY });
    store.commit({ set: [row('x', 1)] });
    storage.full = true;
    assert.throws(() => store.commit({ set: [row('y', 2)] }), /Quota/);
    storage.full = false;
    assert.deepStrictEqual(store.rows().map(r => r.id), ['x']);
});

test('a save from one tab keeps rows added by another', async () => {
    const { createStore } = await load();
    const storage = fakeStorage();
    const one = createStore({ storage, key: KEY });
    const two = createStore({ storage, key: KEY });
    one.commit({ set: [row('x', 1)] });
    two.commit({ set: [row('y', 2)] });
    assert.deepStrictEqual(one.rows().map(r => r.id).sort(), ['x', 'y']);
});

test('the row list keeps the format the previous app version reads', async () => {
    const { createStore } = await load();
    const storage = fakeStorage();
    createStore({ storage, key: KEY }).commit({ set: [row('x', 1)] });
    assert.deepStrictEqual(storage.json(KEY), [row('x', 1)]);
});

test('unreadable stored rows are set aside, not overwritten', async () => {
    const { createStore } = await load();
    const storage = fakeStorage();
    storage.setItem(KEY, '[{"id":"x"');
    const store = createStore({ storage, key: KEY });
    assert.deepStrictEqual(store.rows(), []);
    store.commit({ set: [row('y', 2)] });
    assert.equal(storage.getItem(KEY + '@unreadable'), '[{"id":"x"');
});

test('an account switch cut off at any point never pairs rows with the wrong account', async () => {
    const { createStore } = await load();
    for (let cutAt = 1; cutAt < 20; cutAt++) {
        const storage = fakeStorage();
        const seed = createStore({ storage, key: KEY, extraKeys: ['vehicles'] });
        seed.setOwner('B'); seed.commit({ set: [row('b1', 1)] });
        seed.switchTo('A'); seed.commit({ set: [row('a1', 1)] });

        let steps = 0;
        const limit = (fn) => (...args) => { if (++steps > cutAt) throw new Error('killed'); return fn(...args); };
        const dying = { ...storage, setItem: limit(storage.setItem.bind(storage)), removeItem: limit(storage.removeItem) };
        let finished = true;
        try { createStore({ storage: dying, key: KEY, extraKeys: ['vehicles'] }).switchTo('B'); } catch { finished = false; }

        const after = createStore({ storage, key: KEY, extraKeys: ['vehicles'] });
        const expected = { A: ['a1'], B: ['b1'] };
        assert.deepStrictEqual(after.rows().map(r => r.id), expected[after.owner()], `cut after ${cutAt}`);
        after.switchTo(after.owner() === 'A' ? 'B' : 'A');
        assert.deepStrictEqual(after.rows().map(r => r.id), expected[after.owner()], `other account, cut after ${cutAt}`);
        if (finished) return;
    }
});

// ─── Deletion markers ───

const marked = { markers: true };
const both = async (d) => { await d.pull(); await d.pullMarkers(); };

test('an old app bringing back a deleted row is undone, and the row is kept for recovery', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('x', 1)); cloud.put('A', row('y', 1));
    const d = await device(cloud, 'A', {}, marked);
    await both(d);
    d.sync.commit({ del: ['x'] });
    await settle();
    assert.deepStrictEqual(cloud.ids('A'), ['y']);
    assert.ok(cloud.marks.A.x > 0);

    cloud.put('A', row('x', 1));           // a device on the old version writes it back
    await both(d);
    assert.deepStrictEqual(d.ids(), ['y']);
    assert.deepStrictEqual(cloud.ids('A'), ['y']);
    assert.ok(d.store.recovered().filter(r => r.row.id === 'x').length === 1);
});

test('a deletion reaches a device that never saw the row in the cloud', async () => {
    const cloud = fakeCloud();
    cloud.marks.A = { stale: 5 };
    const d = await device(cloud, 'A', { [KEY]: [row('stale', 1), row('mine', 1)] }, marked);
    await both(d);
    assert.deepStrictEqual(d.ids(), ['mine']);
    assert.deepStrictEqual(cloud.ids('A'), ['mine']);
    assert.ok(!cloud.writes.includes('stale'));
});

test('a deletion beats an edit made elsewhere, which stays recoverable', async () => {
    const cloud = fakeCloud();
    cloud.marks.A = { x: 5 };
    cloud.put('A', row('x', 99, { spent: 777 }));
    const d = await device(cloud, 'A', {}, marked);
    await d.pullMarkers();
    await d.pull();
    assert.deepStrictEqual(d.ids(), []);
    assert.deepStrictEqual(cloud.ids('A'), []);
    assert.strictEqual(d.store.recovered().find(r => r.row.id === 'x').row.spent, 777);
});

test('nothing is uploaded until the deletions are known', async () => {
    const cloud = fakeCloud();
    const d = await device(cloud, 'A', {}, marked);
    d.sync.commit({ set: [row('a', 1)] });
    await d.pull();
    assert.deepStrictEqual(cloud.writes, []);
    await d.pullMarkers(false);
    assert.deepStrictEqual(cloud.writes, []);
    await d.pullMarkers();
    assert.deepStrictEqual(cloud.ids('A'), ['a']);
});

test('an outdated offline copy cannot bring back a deletion the server has confirmed', async () => {
    const cloud = fakeCloud();
    cloud.put('A', row('x', 1)); cloud.put('A', row('y', 1));
    const d = await device(cloud, 'A', {}, marked);
    await both(d);
    const outdated = cloud.docs('A');
    d.sync.commit({ del: ['x'] });
    await settle();
    d.sync.markers([], { confirmed: false });
    d.sync.snapshot(outdated, { confirmed: false });
    assert.deepStrictEqual(d.ids(), ['y']);
    assert.deepStrictEqual(cloud.ids('A'), ['y']);
    // Restoring it afterwards still works.
    d.sync.commit({ set: [row('x', 1)], revive: true });
    await settle(); await both(d);
    assert.deepStrictEqual(d.ids(), ['x', 'y']);
});

test('when markers cannot be read, syncing carries on without them', async () => {
    const cloud = fakeCloud();
    const d = await device(cloud, 'A', {}, marked);
    d.sync.commit({ set: [row('a', 1)] });
    await d.pull();
    d.sync.markersUnavailable();
    await settle();
    assert.deepStrictEqual(cloud.ids('A'), ['a']);
});

test('a restored row stays, on every device, in whatever order the news arrives', async () => {
    const cloud = fakeCloud();
    cloud.marks.A = { x: 5 };
    const one = await device(cloud, 'A', {}, marked);
    const two = await device(cloud, 'A', {}, marked);
    await both(one); await both(two);
    one.sync.commit({ set: [row('x', 1)], revive: true });
    await settle();
    assert.deepStrictEqual(cloud.ids('A'), ['x']);
    assert.deepStrictEqual(cloud.markers('A'), []);
    await two.pull();                       // the row arrives before the marker's removal
    assert.deepStrictEqual(cloud.ids('A'), ['x']);
    await two.pullMarkers(); await both(one);
    assert.deepStrictEqual([one.ids(), two.ids(), cloud.ids('A')], [['x'], ['x'], ['x']]);

    two.sync.commit({ del: ['x'] });        // and it can be deleted again
    await settle(); await both(one);
    assert.deepStrictEqual([one.ids(), cloud.ids('A')], [[], []]);
});

test('a restored row edited before it uploads is still a restored row', async () => {
    const cloud = fakeCloud();
    cloud.marks.A = { x: 5 };
    const d = await device(cloud, 'A', {}, marked);
    d.sync.commit({ set: [row('x', 1)], revive: true });
    d.sync.commit({ set: [row('x', 2, { spent: 5 })] });
    await both(d);
    assert.deepStrictEqual(d.ids(), ['x']);
    assert.strictEqual(cloud.get('A', 'x').spent, 5);
});
