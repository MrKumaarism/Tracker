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
     5. Rows belong to one account, or to nobody but this device. Another
        account signing in never sees or uploads them, rows made without an
        account are only added to one after asking, and logging out puts the
        account's rows aside until it signs in again.
     6. A deletion leaves a marker (id + time) in the cloud. A row an old app
        puts back afterwards is removed again, unless it was restored later:
        restoring stamps the row with `restoredAt` and lifts the marker.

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

/** Was this row deleted after it was last restored? */
const isDeleted = (row, marks) => marks.has(row.id) && marks.get(row.id) >= (row.restoredAt || 0);
const NO_MARKS = new Map();

/**
 * `hasExtras`: is there something worth asking about in the extra keys?
 * `joinExtras(theirs)`: add extras made without an account to the account's.
 */
export function createStore({ storage, key, extraKeys = [], derive = (rows) => rows, hasExtras = () => false, joinExtras = () => {} }) {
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
        // An old app can put the same row back repeatedly; one copy is enough.
        const have = recovered();
        const isNew = ({ row }) => !have.some(h => h.owner === owner && h.row?.id === row.id && h.row.updatedAt === row.updatedAt);
        const kept = [...have, ...list.filter(isNew).map(e => ({ ...e, owner, at: Date.now() }))];
        put(`${key}@recovered`, kept.slice(-RECOVERED_MAX));
    }

    function recovered() {
        return parse(`${key}@recovered`) || [];
    }

    // ─── Changes made on this device ───
    /** `revive`: the person is restoring these rows, so earlier deletions no longer count. */
    function commit({ set = [], del = [], revive = false }, marks = NO_MARKS) {
        const m = meta();
        const pending = { ...m.pending };
        let seq = m.seq;
        // Re-read rather than trusting the caller's list: another tab may have saved.
        const current = rows();
        const byId = new Map(current.map(r => [r.id, r]));
        const after = (...times) => Math.max(Date.now(), ...times.map(t => (t || 0) + 1));

        const saved = set.map((row) => {
            const before = m.pending[row.id];
            const restoredAt = revive ? after(marks.get(row.id), before?.at) : (row.restoredAt ?? byId.get(row.id)?.restoredAt);
            pending[row.id] = { op: 'set', n: ++seq, ...((revive || before?.revive) && { revive: true }) };
            return restoredAt ? { ...row, restoredAt } : row;
        });
        for (const id of del) pending[id] = { op: 'del', n: ++seq, at: after(byId.get(id)?.restoredAt) };

        const touched = new Set([...set.map(r => r.id), ...del]);
        const next = derive([...current.filter(r => !touched.has(r.id)), ...saved]);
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
    function applySnapshot(docs, { confirmed, busy = () => false, marks = NO_MARKS }) {
        const m = meta();
        const known = new Set(m.known);
        const pending = { ...m.pending };
        const remote = new Map(docs.map(d => [d.row.id, d.row]));
        const next = [];
        const lost = [];
        const dropped = rows().filter(r => isDeleted(r, marks));
        const local = new Map(rows().filter(r => !isDeleted(r, marks)).map(r => [r.id, r]));
        for (const row of dropped) {
            lost.push({ row, reason: 'deleted-elsewhere' });
            if (pending[row.id]?.op === 'set') delete pending[row.id];
        }
        const adopted = [];
        let seq = m.seq;
        const queue = (id) => { pending[id] = { op: 'set', n: ++seq }; adopted.push(id); };

        let removed = dropped.length;
        for (const [id, theirs] of remote) {
            const ours = local.get(id);
            if (pending[id]?.op === 'del') {
                // Restored on another device after this deletion: the restore stands.
                if (!(theirs.restoredAt > pending[id].at) || busy(id)) continue;
                delete pending[id];
            }
            if (!ours && isDeleted(theirs, marks)) {
                lost.push({ row: theirs, reason: 'deleted-elsewhere' });
                removed++;
                if (confirmed) pending[id] = { op: 'del', n: ++seq, at: marks.get(id) };
                continue;
            }
            const waiting = pending[id];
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

    /** Deletions became known. `inCloud`: ids the server still had when it last answered. */
    function applyMarks(marks, inCloud) {
        const m = meta();
        const all = rows();
        const gone = all.filter(r => isDeleted(r, marks));
        if (!gone.length) return 0;
        const pending = { ...m.pending };
        let seq = m.seq;
        for (const { id } of gone) {
            if (inCloud.has(id)) pending[id] = { op: 'del', n: ++seq, at: marks.get(id) };
            else delete pending[id];
        }
        const ids = new Set(gone.map(r => r.id));
        keepForRecovery(gone.map(row => ({ row, reason: 'deleted-elsewhere' })), m.owner);
        save(derive(all.filter(r => !ids.has(r.id))), { ...m, pending, seq, known: m.known.filter(id => !ids.has(id)) });
        return gone.length;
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
        return slot;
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

    const isAccount = (owner) => Boolean(owner) && owner !== UNCLAIMED;
    const isAside = (uid) => storage.getItem(stashKey(metaKey, uid)) !== null;
    const dropAside = (slot) => [metaKey, ...movedKeys].forEach(k => storage.removeItem(stashKey(k, slot)));

    /**
     * `hide`: the person logged out, so the account's rows go out of sight and
     * the ones made without an account show again. Without it the session ended
     * by itself: nothing moves, and the account's copy stays usable.
     */
    function signedOut({ hide = false } = {}) {
        if (hide && isAccount(meta().owner)) swapTo('device', isAside('device') ? UNCLAIMED : null);
    }

    // "Keep separate" is noted with the local rows themselves, per account. It
    // only stops the question; adding them always takes an explicit choice.
    const isKeptApart = (uid) => (meta().keptApartFrom || []).includes(uid);
    function keepApart(uid) {
        if (!isKeptApart(uid)) put(metaKey, { ...meta(), keptApartFrom: [...(meta().keptApartFrom || []), uid] });
        swapTo(uid, uid);
    }

    /** What was made on this device without an account and is out of sight now, or null. */
    function localAside() {
        if (!isAside('device')) return null;
        const at = (k) => parse(stashKey(k, 'device'));
        return { rows: at(key) || [], extras: Object.fromEntries(extraKeys.map(k => [k, at(k)])), meta: at(metaKey) || {} };
    }

    /** Adds that to the account in use. */
    function addLocal() {
        const mine = localAside();
        if (!mine || !isAccount(meta().owner)) return;
        joinExtras(mine);
        const theirs = new Map(rows().map(r => [r.id, r]));
        commit({ set: mine.rows.filter(r => !((theirs.get(r.id)?.updatedAt || 0) >= (r.updatedAt || 1))) });
        // Last: cut off before this, they are still here to be added again.
        dropAside('device');
    }

    /** Nothing here that somebody made: bring in the account's own copy, if it was set aside. */
    function openAccount(uid) {
        dropAside(swapTo(uid, uid));
    }

    /** The person wants what is on this device in their account. */
    function joinTo(uid) {
        put(metaKey, { ...meta(), keptApartFrom: undefined });
        if (!isAside(uid)) { setOwner(uid); return; }
        swapTo(uid, uid);
        addLocal();
    }

    finishSwap();
    if (storage.getItem(metaKey) === null && !rows().length) setOwner(null);

    return {
        rows, commit, refresh, settle, applySnapshot, applyMarks, recovered, resolveOwner, signedOut, setOwner,
        openAccount, joinTo, isAside, isKeptApart, keepApart, localAside, addLocal,
        hasContent: () => rows().length > 0 || hasExtras(),
        hasAccount: () => isAccount(meta().owner),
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
 * write(row, { revive }) / remove(id, deletedAt) return promises that settle on
 * the server's answer. With `markers`, nothing is sent until the deletions are
 * known; deletedAt is undefined when they cannot be used.
 */
export function createSync({ store, write, remove, onEvent = () => {}, askToAdopt, markers: usesMarkers = false }) {
    let uid = null;
    let live = false;          // the server, not the cache, answered last
    let undecided = false;
    let asked = false;
    let lastDocs = null;
    let listenError = null;
    let session = 0;
    let marks = new Map();
    let marksState = null;    // 'live' | 'unavailable' | null (not answered yet)
    let inCloud = new Set();
    const inFlight = new Map();
    const failed = new Map();

    const changed = () => onEvent({ type: 'status', ...status() });

    function start(nextUid) {
        stop();
        uid = nextUid;
        const owner = store.owner();
        if (store.hasAccount()) { if (owner !== uid) store.switchTo(uid); }
        else if (store.hasContent() && store.isKeptApart(uid)) store.switchTo(uid);
        else if (store.hasContent()) undecided = true;
        else store.openAccount(uid);
        changed();
    }

    function stop() {
        session++;
        uid = null;
        live = undecided = asked = false;
        lastDocs = listenError = marksState = null;
        marks = new Map();
        inCloud = new Set();
        inFlight.clear();
        failed.clear();
    }

    /** Another tab may have logged out or switched account a moment before this one hears of it. */
    const isOurs = () => Boolean(uid) && (undecided ? !store.hasAccount() : store.owner() === uid);

    function snapshot(docs, { confirmed }) {
        if (!isOurs()) return;
        listenError = null;
        if (undecided) {
            if (confirmed) { lastDocs = docs; decide(); }
            return;
        }
        live = confirmed;
        if (confirmed) inCloud = new Set(docs.map(d => d.row.id));
        try {
            const result = store.applySnapshot(docs, { confirmed, marks, busy: (id) => inFlight.has(id) });
            onEvent({ type: 'rows', ...result });
        } catch (err) {
            listenError = err;
        }
        flush();
        changed();
    }

    function markers(list, { confirmed }) {
        if (!isOurs()) return;
        // An offline copy may be older than deletions already confirmed in this session.
        marks = new Map([...(confirmed ? [] : marks), ...list.map(m => [m.id, m.deletedAt])]);
        if (confirmed) marksState = 'live';
        if (undecided) return;
        try {
            const removed = store.applyMarks(marks, inCloud);
            if (removed) onEvent({ type: 'rows', adopted: 0, removed, replaced: 0 });
        } catch (err) {
            listenError = err;
        }
        flush();
        changed();
    }

    /** The markers cannot be read: sync as before rather than not at all. */
    function markersUnavailable() {
        marksState = 'unavailable';
        flush();
        changed();
    }

    const marksReady = () => !usesMarkers || marksState !== null;

    function decide() {
        const remote = new Set(lastDocs.map(d => d.row.id));
        const extra = store.rows().filter(r => !remote.has(r.id)).length;
        if (!extra && store.rows().length) return adopt(true, 0);
        if (asked || !askToAdopt) return;
        asked = true;
        const mine = session;
        askToAdopt(extra, (yes) => { if (mine === session && undecided) adopt(yes, extra); });
        changed();
    }

    function adopt(yes, extra) {
        try {
            if (yes) store.joinTo(uid);
            else store.keepApart(uid);
        } catch (err) {
            console.error('Could not open the account here:', err);
            asked = false;
            listenError = err;
            changed();
            return;
        }
        undecided = false;
        onEvent({ type: 'owner', kept: yes, extra });
        snapshot(lastDocs, { confirmed: true });
    }

    function flush() {
        if (!isOurs() || !live || undecided || !marksReady()) return;
        const pending = store.pending();
        const byId = new Map(store.rows().map(r => [r.id, r]));
        for (const [id, change] of Object.entries(pending)) {
            const { op, n } = change;
            if (inFlight.has(id) || failed.get(id)?.n === n) continue;
            if (op === 'set' && !byId.has(id)) { store.settle(id, n, 'del'); continue; }
            send(id, change, byId.get(id));
        }
    }

    async function send(id, { op, n, at, revive = false }, row) {
        const mine = session;
        inFlight.set(id, n);
        let error = null;
        const deletedAt = marksState === 'unavailable' ? undefined : at || Date.now();
        try {
            await (op === 'set' ? write(row, { revive: revive && marksState !== 'unavailable' }) : remove(id, deletedAt));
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
            if (op === 'del' && deletedAt) marks.set(id, deletedAt);
            store.settle(id, n, op);
        }
        flush();
        changed();
    }

    function commit(change) {
        const rows = store.commit(change, marks);
        flush();
        changed();
        return rows;
    }

    /** The person wants the records they kept separate in this account after all. */
    function addLocal() {
        if (!isOurs() || undecided) return;
        store.addLocal();
        flush();
        changed();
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
            : live && marksReady() ? 'synced' : 'connecting';
        return { state, waiting, code: problem?.code || null };
    }

    return {
        start, stop, snapshot, markers, markersUnavailable, commit, addLocal, retry, status,
        disconnected() { live = false; if (marksState === 'live') marksState = null; changed(); },
        listenFailed(err) { live = false; listenError = err; changed(); },
        isLive: () => live && !undecided,
        /** Everything is here, everything is sent, and deletions leave a marker. */
        canDeleteForGood: () => status().state === 'synced' && marksState === 'live',
    };
}
