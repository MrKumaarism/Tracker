/* ═══════════════════════════════════════════════════════
   Backup files: what goes in, what may come back out.

   No storage and no DOM in here: node --test test-backup.js

   A backup file is input like any other. Rows are checked one by one, a bad
   row is left out and counted, and unknown fields are kept so a file made by
   a slightly newer app loses nothing.
   ═══════════════════════════════════════════════════════ */

const FORMAT = 'fuel-tracker-backup';
const VERSION = 1;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isAmount = (v) => typeof v === 'number' && Number.isFinite(v);
const isMaybeAmount = (v) => v === undefined || v === null || isAmount(v);
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const listOf = (v) => (Array.isArray(v) ? v : []);

/** `account`: id of the Google account the data belongs to, or null when it never had one. */
export function buildBackup({ entries, vehicles, archivedVehicles = [], cities, purchases, recovered, account = null }) {
    return {
        format: FORMAT,
        version: VERSION,
        exportedAt: new Date().toISOString(),
        account,
        entries, vehicles, archivedVehicles, cities, purchases, recovered,
    };
}

/** An id becomes part of a cloud path. The same file must always give the same id. */
function withSafeId(row, index) {
    const id = isText(row.id)
        ? row.id.replace(/[^\w-]/g, '_')
        : `imported-${row.date || row.productKey}-${row.createdAt || 0}-${index}`.replace(/[^\w-]/g, '_');
    return id === row.id ? row : { ...row, id };
}

const isFill = (r) => isObject(r) && isText(r.fuelType) && isText(r.vehicleType) && isAmount(r.km)
    && isDate(r.date) && isMaybeAmount(r.spent) && isMaybeAmount(r.price);

const isPurchase = (r) => isObject(r) && isText(r.productKey) && isText(r.productName)
    && isAmount(r.price ?? r.unitPrice);

const isVehicle = (v) => isObject(v) && isText(v.name) && isMaybeAmount(v.initialOdometer);

/** Icons are drawn as they are, so nothing that could be markup. */
function withSafeIcon({ emoji, ...vehicle }) {
    return isText(emoji) && emoji.length <= 16 && !/[<>&"'`]/.test(emoji) ? { ...vehicle, emoji } : vehicle;
}

function readCities(cities) {
    if (!isObject(cities)) return null;
    const chosen = Object.entries(cities).filter(([fuel, city]) =>
        ['Petrol', 'CNG'].includes(fuel) && typeof city === 'string' && /^[a-z-]+$/i.test(city));
    return chosen.length ? Object.fromEntries(chosen) : null;
}

/** Accepts a backup, or the plain list of fills that older versions exported. */
export function readBackup(data) {
    const isOldExport = Array.isArray(data);
    if (!isOldExport && data?.format !== FORMAT) throw new Error('This is not a Fuel Tracker backup');
    if (!isOldExport && !(data.version <= VERSION)) throw new Error('This backup is from a newer version of the app');

    const source = isOldExport ? { entries: data } : data;
    const pick = (list, isValid) => listOf(list).filter(isValid);
    const entries = pick(source.entries, isFill).map(withSafeId);
    const purchases = pick(source.purchases, isPurchase).map(withSafeId);
    const vehicles = pick(source.vehicles, isVehicle).map(withSafeIcon);
    const archivedVehicles = pick(source.archivedVehicles, isVehicle).map(withSafeIcon);
    const cities = readCities(source.cities);

    if (!entries.length && !purchases.length && !vehicles.length && !archivedVehicles.length && !cities) throw new Error('No entries found in this file');
    const total = [source.entries, source.purchases, source.vehicles, source.archivedVehicles].reduce((n, list) => n + listOf(list).length, 0);
    const kept = entries.length + purchases.length + vehicles.length + archivedVehicles.length;
    const account = isText(source.account) ? source.account : null;
    return { entries, purchases, vehicles, archivedVehicles, cities, account, rejected: total - kept };
}

/**
 * May this file be restored here? One person can have several accounts, and
 * their records must never end up in each other.
 *   ok             it belongs to the account shown here
 *   claim          nothing is here yet: the device takes over the file's account
 *   unknown        the file does not say (older versions): the person decides
 *   sign-in        entries without an account are here: sign in to the file's first
 *   other-account  it belongs to another account
 */
export function restoreTarget(account, { signedInAs, owner, isEmpty }) {
    if (!account) return 'unknown';
    const here = signedInAs || (owner === '?' ? null : owner);
    if (here) return here === account ? 'ok' : 'other-account';
    return isEmpty ? 'claim' : 'sign-in';
}

const editedAt = (row) => row.updatedAt || row.createdAt || 1;

/** Rows worth restoring: missing here, or a later edit than the one here. */
export function newerRows(current, incoming) {
    const here = new Map(current.map(r => [r.id, r]));
    const picked = new Map();
    for (const row of incoming) {
        const rival = picked.get(row.id) || here.get(row.id);
        if (!rival || editedAt(row) > editedAt(rival)) picked.set(row.id, { ...row, updatedAt: editedAt(row) });
    }
    return [...picked.values()];
}

/** Adds vehicles that are missing here. The ones here keep their details. */
export function addVehicles(current, incoming) {
    // Vehicles are matched by id, never by name: two may share a name.
    const idOf = (v) => String(v.id ?? v.name).trim().toLowerCase();
    const saved = new Map(incoming.map(v => [idOf(v), v]));
    const here = new Set(current.map(idOf));
    // In vehicles from older versions, a starting reading of 0 means it was never filled in.
    const lacksStart = (v) => v.initialOdometer == null || (v.initialOdometer === 0 && !v.condition);
    return [
        ...current.map(v => (lacksStart(v) && saved.get(idOf(v))?.initialOdometer
            ? { ...v, initialOdometer: saved.get(idOf(v)).initialOdometer } : v)),
        ...[...saved.values()].filter(v => !here.has(idOf(v))),
    ];
}
