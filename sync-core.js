/* ═══════════════════════════════════════════════════════
   Local storage + cloud sync rules, shared by Fuel and Inventory.

   No Firebase and no DOM in here, so every rule can be tested with
   `node --test test-sync-core.js`.

   The rules:
     1. A save is a save once it is on this device. The cloud is a copy.
     2. A row waiting to upload is never removed because the cloud lacks it.
     3. Rows are only sent after the server's current copy has been seen, so
        a phone that was offline cannot overwrite a newer edit.
     4. "Missing from the cloud" means deleted only if the server once had it
        and the server itself (not the offline cache) says it is gone.
     5. Rows belong to one account. Another account signing in on this device
        never sees or uploads them.

   The row list keeps its original key and format, so the previous version of
   the app can still read it after a rollback. Bookkeeping sits beside it.
   ═══════════════════════════════════════════════════════ */

const UPGRADE_OWNER_KEY = 'tracker_upgrade_owner';
const UNCLAIMED = '?';        // rows from before accounts were tracked
const RECOVERED_MAX = 200;

/** Edit time that always beats the version it replaces, even if a clock is slow. */
export function nextStamp(previous) {
    return Math.max(Date.now(), (previous?.updatedAt || 0) + 1);
}

export function createStore({ storage, key, extraKeys = [], derive = (rows) => rows }) {
    const metaKey = `${key}__sync`;
    const movedKeys = [key, ...extraKeys];

    const parse = (k) => {
        try { return JSON.parse(storage.getItem(k)); } catch { return undefined; }
    };
    const put = (k, value) => storage.setItem(k, JSON.stringify(value));

    function rows() {
        const parsed = parse(key);
        if (Array.isArray(parsed)) return parsed;
        const raw = storage.getItem(key);
        // Damaged text is still somebody's data. Keep it before anything saves over it.
        if (raw && raw !== 'null' && storage.getItem(`${key}@unreadable`) === null) {
            storage.setItem(`${key}@unreadable`, raw);
        }
        return [];
    }

    // owner: account id, null (made here, never signed in), '?' (unknown), undefined (not decided)
    const meta = () => ({ known: [], pending: {}, seq: 0, ...parse(metaKey) });

    /** Bookkeeping first: a crash in between then costs a re-upload, not a row. */
    function save(nextRows, nextMeta) {
        const before = storage.getItem(metaKey);
        put(metaKey, nextMeta);
        try {
            put(key, nextRows);
        } catch (err) {
            if (before === null) storage.removeItem(metaKey);
            else storage.setItem(metaKey, before);
            throw err;
        }
    }

    function keepForRecovery(list, owner) {
        if (!list.length) return;
        const kept = [...recovered(), ...list.map(e => ({ ...e, owner, at: Date.now() }))];
        put(`${key}@recovered`, kept.slice(-RECOVERED_MAX));
    }

    function recovered() {
        return parse(`${key}@recovered`) || [];
    }

    // ─── Changes made on this device ───
    function commit({ set = [], del = [] }) {
        const m = meta();
        const pending = { ...m.pending };
        let seq = m.seq;
        for (const row of set) pending[row.id] = { op: 'set', n: ++seq };
        for (const id of del) pending[id] = { op: 'del', n: ++seq };

        // Re-read rather than trusting the caller's list: another tab may have saved.
        const touched = new Set([...set.map(r => r.id), ...del]);
        const next = derive([...rows().filter(r => !touched.has(r.id)), ...set]);
        save(next, { ...m, pending, seq });
        return next;
    }

    /** Recompute and store without marking anything as edited. */
    function refresh() {
        const next = derive(rows());
        put(key, next);
        return next;
    }

    function settle(id, n, op) {
        const m = meta();
        const known = new Set(m.known);
        if (op === 'set') known.add(id); else known.delete(id);
        const pending = { ...m.pending };
        if (pending[id]?.n === n) delete pending[id];
        put(metaKey, { ...m, pending, known: [...known] });
    }

    // ─── What the cloud says ───
    function applySnapshot(docs, { confirmed, busy = () => false }) {
        const m = meta();
        const known = new Set(m.known);
        const pending = { ...m.pending };
        const remote = new Map(docs.map(d => [d.row.id, d.row]));
        const local = new Map(rows().map(r => [r.id, r]));
        const next = [];
        const lost = [];
        const adopted = [];
        let seq = m.seq;
        const queue = (id) => { pending[id] = { op: 'set', n: ++seq }; adopted.push(id); };

        for (const [id, theirs] of remote) {
            const ours = local.get(id);
            const waiting = pending[id];
            if (waiting?.op === 'del') continue;
            if (!ours) { delete pending[id]; next.push(theirs); continue; }

            const comparable = ours.updatedAt && theirs.updatedAt;
            if (waiting) {
                if (comparable && theirs.updatedAt > ours.updatedAt) {
                    lost.push({ row: ours, reason: 'newer-edit-elsewhere' });
                    delete pending[id];
                    next.push(theirs);
                } else next.push(ours);
            } else if (comparable && ours.updatedAt > theirs.updatedAt) {
                // An older copy was written over this one, or it never uploaded.
                if (confirmed) queue(id);
                next.push(ours);
            } else next.push(theirs);
        }

        let removed = 0;
        for (const [id, ours] of local) {
            if (remote.has(id)) continue;
            if (pending[id]?.op === 'del') continue;
            if (confirmed && known.has(id) && !busy(id)) {
                lost.push({ row: ours, reason: 'deleted-elsewhere' });
                delete pending[id];
                removed++;
                continue;
            }
            if (confirmed && !pending[id]) queue(id);
            next.push(ours);
        }

        if (confirmed) {
            for (const [id, p] of Object.entries(pending)) {
                if (p.op === 'del' && !remote.has(id) && !busy(id)) delete pending[id];
            }
        }

        keepForRecovery(lost, m.owner);
        save(derive(next), {
            ...m, pending, seq,
            known: confirmed ? docs.filter(d => !d.unsent).map(d => d.row.id) : m.known,
        });
        return { adopted: adopted.length, removed, replaced: lost.length - removed };
    }

    // ─── Whose rows are these ───
    const tagOf = (owner) => (owner && owner !== UNCLAIMED ? owner : 'device');
    const stashKey = (k, tag) => `${k}@${tag}`;

    function setOwner(owner) {
        put(metaKey, { ...meta(), owner });
    }

    /** Put the current rows aside and bring in the ones filed under `tag`. */
    function swapTo(tag, owner) {
        const from = tagOf(meta().owner);
        let slot = from;
        for (let i = 2; storage.getItem(stashKey(metaKey, slot)) !== null; i++) slot = `${from}-${i}`;
        for (const k of [...movedKeys, metaKey]) {
            const value = k === metaKey ? JSON.stringify(meta()) : storage.getItem(k);
            if (value !== null) storage.setItem(stashKey(k, slot), value);
        }
        // Everything is safely copied. From here an interruption is finished by
        // finishSwap() on the next start, so rows never pair with the wrong owner.
        put(metaKey, { moving: { tag, owner } });
        finishSwap();
    }

    function finishSwap() {
        const { moving } = parse(metaKey) || {};
        if (!moving) return;
        for (const k of movedKeys) {
            const value = storage.getItem(stashKey(k, moving.tag));
            if (value === null) storage.removeItem(k);
            else storage.setItem(k, value);
        }
        put(metaKey, { ...parse(stashKey(metaKey, moving.tag)), owner: moving.owner });
        for (const k of [...movedKeys, metaKey]) storage.removeItem(stashKey(k, moving.tag));
    }

    /**
     * Called once, with whoever is signed in when the page opens. Rows saved by
     * an older version carry no owner. A session that was already open is good
     * evidence they are that account's; being signed out is evidence of nothing.
     * Fuel and Inventory share the answer, since either page may open first.
     */
    function resolveOwner(uid) {
        if (storage.getItem(UPGRADE_OWNER_KEY) === null) put(UPGRADE_OWNER_KEY, uid || UNCLAIMED);
        if (meta().owner !== undefined) return;
        setOwner(rows().length ? parse(UPGRADE_OWNER_KEY) : null);
    }

    /** Signed out: if unclaimed rows were set aside on this device, show them again. */
    function signedOut() {
        if (storage.getItem(stashKey(metaKey, 'device')) !== null) swapTo('device', UNCLAIMED);
    }

    finishSwap();
    if (storage.getItem(metaKey) === null && !rows().length) setOwner(null);

    return {
        rows, commit, refresh, settle, applySnapshot, recovered, resolveOwner, signedOut, setOwner,
        owner: () => meta().owner,
        pending: () => meta().pending,
        switchTo: (uid) => swapTo(uid, uid),
        flag: (name) => meta()[`flag_${name}`],
        setFlag: (name, value) => put(metaKey, { ...meta(), [`flag_${name}`]: value }),
        unclaimed: () => meta().owner === UNCLAIMED,
    };
}

/**
 * Drives one store against one account.
 * write(row) / remove(id) return promises that settle on the server's answer.
 */
export function createSync({ store, write, remove, onEvent = () => {}, askToAdopt }) {
    let uid = null;
    let live = false;          // the server, not the cache, answered last
    let undecided = false;
    let asked = false;
    let lastDocs = null;
    let listenError = null;
    let session = 0;
    const inFlight = new Map();
    const failed = new Map();

    const changed = () => onEvent({ type: 'status', ...status() });

    function start(nextUid) {
        stop();
        uid = nextUid;
        const owner = store.owner();
        if (owner === null || owner === undefined) store.setOwner(uid);
        else if (store.unclaimed()) undecided = true;
        else if (owner !== uid) store.switchTo(uid);
        changed();
    }

    function stop() {
        session++;
        uid = null;
        live = undecided = asked = false;
        lastDocs = listenError = null;
        inFlight.clear();
        failed.clear();
    }

    function snapshot(docs, { confirmed }) {
        if (!uid) return;
        listenError = null;
        if (undecided) {
            if (confirmed) { lastDocs = docs; decide(); }
            return;
        }
        live = confirmed;
        try {
            const result = store.applySnapshot(docs, { confirmed, busy: (id) => inFlight.has(id) });
            onEvent({ type: 'rows', ...result });
        } catch (err) {
            listenError = err;
        }
        flush();
        changed();
    }

    function decide() {
        const remote = new Set(lastDocs.map(d => d.row.id));
        const extra = store.rows().filter(r => !remote.has(r.id)).length;
        if (!extra) return adopt(true, 0);
        if (asked || !askToAdopt) return;
        asked = true;
        const mine = session;
        askToAdopt(extra, (yes) => { if (mine === session && undecided) adopt(yes, extra); });
        changed();
    }

    function adopt(yes, extra) {
        if (yes) store.setOwner(uid);
        else store.switchTo(uid);
        undecided = false;
        onEvent({ type: 'owner', kept: yes, extra });
        snapshot(lastDocs, { confirmed: true });
    }

    function flush() {
        if (!uid || !live || undecided) return;
        const pending = store.pending();
        const byId = new Map(store.rows().map(r => [r.id, r]));
        for (const [id, { op, n }] of Object.entries(pending)) {
            if (inFlight.has(id) || failed.get(id)?.n === n) continue;
            if (op === 'set' && !byId.has(id)) { store.settle(id, n, 'del'); continue; }
            send(id, op, n, byId.get(id));
        }
    }

    async function send(id, op, n, row) {
        const mine = session;
        inFlight.set(id, n);
        let error = null;
        try {
            await (op === 'set' ? write(row) : remove(id));
        } catch (err) {
            error = err;
        }
        // Signed out or switched account meanwhile: the row is still marked as
        // waiting in its own account, so it is simply sent again next time.
        if (mine !== session) return;
        inFlight.delete(id);
        if (error) failed.set(id, { n, code: error.code || error.message });
        else {
            failed.delete(id);
            store.settle(id, n, op);
        }
        flush();
        changed();
    }

    function commit(change) {
        const rows = store.commit(change);
        flush();
        changed();
        return rows;
    }

    function retry() {
        if (undecided) {
            asked = false;
            if (lastDocs) decide();
            return;
        }
        failed.clear();
        flush();
        changed();
    }

    function status() {
        const waiting = Object.keys(store.pending()).length;
        const problem = listenError || [...failed.values()][0];
        const state = !uid ? 'local'
            : undecided ? 'undecided'
            : problem ? 'failed'
            : waiting ? 'pending'
            : live ? 'synced' : 'connecting';
        return { state, waiting, code: problem?.code || null };
    }

    return {
        start, stop, snapshot, commit, retry, status,
        disconnected() { live = false; changed(); },
        listenFailed(err) { live = false; listenError = err; changed(); },
        isLive: () => live && !undecided,
    };
}
