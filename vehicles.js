/* ═══════════════════════════════════════════════════════
   Vehicles: who they are, and how each one is tracked.

   No storage and no DOM in here: node --test test-vehicles.js

   `id` never changes and is the only thing fills are matched by. Vehicles
   from older versions have their original name as id, so their fills still
   find them after a rename. Newer vehicles have a generated id, plus a
   `recordName`: a unique name written into each fill for older versions of
   the app, which know vehicles by name only.
   ═══════════════════════════════════════════════════════ */

import { readLog, vehicleKey, byTime } from './fuel-cycles.js';

export const VEHICLE_TYPES = { Car: '🚗', Bike: '🏍️', Scooty: '🛵', Other: '🚙' };
export const iconFor = (type) => VEHICLE_TYPES[type] || VEHICLE_TYPES.Car;

const OLD_SCOOTY_START = 11768;
// Shown to people who used an older version without ever saving a vehicle.
const OLD_EXAMPLES = [
    { id: 'Car', name: 'Car', type: 'Car', initialOdometer: 0, fuelTypes: ['CNG', 'Petrol'], emoji: '🚗' },
    { id: 'Bike', name: 'Bike', type: 'Bike', initialOdometer: 0, fuelTypes: ['Petrol'], emoji: '🏍️' },
    { id: 'Scooty', name: 'Scooty', type: 'Scooty', initialOdometer: OLD_SCOOTY_START, fuelTypes: ['Petrol'], emoji: '🛵' },
];

const lower = (text) => String(text).trim().toLowerCase();
const unique = (list) => [...new Set(list.filter(Boolean))];

/** Same vehicle in two lists, e.g. here and in a backup. */
export const isSameVehicle = (a, b) => lower(a.id ?? a.name) === lower(b.id ?? b.name);

/** Vehicles as saved, completed the way older versions completed them. */
export function readSaved(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(v => v && typeof v.name === 'string').map((saved) => {
        const v = { ...saved, id: String(saved.id ?? saved.name) };
        const isOldScooty = !v.recordName && v.legacyOdometer === undefined && lower(v.name) === 'scooty';
        return isOldScooty && !v.initialOdometer ? { ...v, initialOdometer: OLD_SCOOTY_START } : v;
    });
}

/** A vehicle this device has no settings for, rebuilt from what its fills say. */
export function vehicleFromFills(id, fills) {
    const newest = [...fills].sort(byTime).reverse();
    const logs = newest.map(readLog).filter(Boolean);
    const main = logs.find(l => l.role === 'primary');
    const extras = unique(logs.filter(l => l.role === 'additional' && l.fuelType !== main?.fuelType).map(l => l.fuelType));
    const about = logs[0];
    const type = about && VEHICLE_TYPES[about.kind] ? about.kind : (VEHICLE_TYPES[id] ? id : 'Other');
    const mode = logs.find(l => l.role === 'primary' && l.mode !== 'unknown')?.mode;
    return {
        id,
        name: about?.vehicleName || about?.vehicleType || id,
        ...(about && about.vehicleType !== id && { recordName: about.vehicleType }),
        type,
        emoji: iconFor(type),
        fuelTypes: unique([main?.fuelType, ...extras, ...newest.map(e => e.fuelType)]),
        ...(main && { primaryFuel: main.fuelType, additionalFuels: extras, additionalFuel: extras[0] || null }),
        ...(mode && { distanceMode: mode }),
    };
}

/**
 * The vehicles to offer. Someone new gets none. Someone whose fills arrived
 * from their account gets the vehicles those fills belong to. `saved` is null
 * when nothing was ever saved, which is not the same as an empty list.
 */
export function vehicleList(savedList, rows, removed = []) {
    const saved = savedList || [];
    const isRemoved = (id) => removed.includes(id);
    const isOld = (e) => !readLog(e);
    const base = savedList || !rows.some(isOld) ? saved : OLD_EXAMPLES;
    const fillsOf = new Map();
    for (const row of rows) {
        const id = vehicleKey(row, base);
        fillsOf.set(id, [...(fillsOf.get(id) || []), row]);
    }
    const known = base.map(v => (savedList || !fillsOf.get(v.id)?.some(readLog)
        ? v : { ...v, ...vehicleFromFills(v.id, fillsOf.get(v.id)) }));
    // With saved vehicles, an old fill without one belongs to a vehicle that was deleted.
    const missing = [...fillsOf].filter(([id, fills]) => !known.some(v => v.id === id)
        && (!savedList || fills.some(readLog)));
    return [...known, ...missing.map(([id, fills]) => vehicleFromFills(id, fills))].filter(v => !isRemoved(v.id));
}

/** Free among all vehicles and all fills, so an old fill can never land on a new vehicle. */
function freeName(name, vehicles, rows) {
    const taken = new Set([
        ...vehicles.flatMap(v => [v.id, v.recordName, v.name]),
        ...rows.map(r => r.vehicleType),
    ].filter(Boolean).map(lower));
    if (!taken.has(lower(name))) return name;
    let n = 2;
    while (taken.has(lower(`${name} (${n})`))) n++;
    return `${name} (${n})`;
}

function settingsFrom({ name, type, condition, initialOdometer, primaryFuel, additionalFuels = [], distanceMode, purchaseDate = null, cities = {}, prices = {} }) {
    const extras = unique(additionalFuels).filter(f => f !== primaryFuel);
    return {
        name, type, emoji: iconFor(type), condition, initialOdometer, purchaseDate,
        // `additionalFuel` is what the previous version reads; it knows one.
        primaryFuel, additionalFuels: extras, additionalFuel: extras[0] || null, distanceMode,
        cities, prices,
        fuelTypes: unique([primaryFuel, ...extras]),
    };
}

/** `retired`: vehicles deleted for good. Their names stay taken, in case a late fill of theirs turns up. */
export function createVehicle(input, vehicles, rows, id, retired = []) {
    const name = input.name || freeName(input.type === 'Other' ? 'My Vehicle' : `My ${input.type}`, vehicles, []);
    return { id, recordName: freeName(name, [...vehicles, ...retired], rows), ...settingsFrom({ ...input, name }) };
}

/**
 * Applies only the settings in `changes`; everything else stays as it is.
 * Fills already logged keep what they were saved with.
 */
export function updateVehicle(vehicle, changes) {
    const { name, ...rest } = changes;
    const extras = 'primaryFuel' in rest ? unique(rest.additionalFuels || []).filter(f => f !== rest.primaryFuel) : null;
    return {
        ...vehicle,
        ...rest,
        name: name || vehicle.name,
        ...(rest.type && { emoji: iconFor(rest.type) }),
        ...(extras && { additionalFuels: extras, additionalFuel: extras[0] || null, fuelTypes: unique([rest.primaryFuel, ...extras]) }),
        // Old fills were measured with the reading and type the vehicle had then,
        // so a correction must not move them.
        ...(!vehicle.recordName && {
            legacyOdometer: vehicle.legacyOdometer ?? vehicle.initialOdometer ?? 0,
            legacyType: vehicle.legacyType ?? vehicle.type,
        }),
    };
}

/**
 * Which fuel ends a cycle. Vehicles from older versions never said, so it is
 * taken from their history when that leaves no doubt, and asked otherwise.
 */
export function fuelSetup(vehicle, fills) {
    if (vehicle.primaryFuel) {
        const extras = vehicle.additionalFuels || [vehicle.additionalFuel];
        return { primary: vehicle.primaryFuel, additionals: extras.filter(Boolean), options: [] };
    }
    const measuredBy = unique(fills.filter(e => e.status !== 'support').map(e => e.fuelType));
    const options = unique([...(vehicle.fuelTypes || []), ...fills.map(e => e.fuelType)]);
    const primary = measuredBy.length === 1 ? measuredBy[0] : (options.length === 1 ? options[0] : null);
    return { primary, additionals: primary ? options.filter(f => f !== primary) : [], options };
}

// ─── The same vehicles on several devices ───

const idKey = (v) => lower(v.id ?? v.name);
const editedAt = (v) => v.updatedAt || 0;

const sorted = (value) => {
    if (Array.isArray(value)) return value.map(sorted);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => [k, sorted(value[k])]));
};

const sameValue = (a, b) => JSON.stringify(sorted({ a })) === JSON.stringify(sorted({ a: b }));

// About the record itself, not settings somebody chose.
const BOOKKEEPING = ['id', 'recordName', 'legacyOdometer', 'legacyType', 'updatedAt', 'changedAt', 'restoredAt'];
// Fields that only make sense together change together.
const GROUPS = { type: ['type', 'emoji'], fuels: ['primaryFuel', 'additionalFuels', 'additionalFuel', 'fuelTypes'] };
const PER_FUEL = ['cities', 'prices'];

/** A vehicle taken apart into settings that can be changed independently of each other. */
function settingsOf(vehicle) {
    const settings = new Map();
    const grouped = Object.values(GROUPS).flat();
    for (const [name, fields] of Object.entries(GROUPS)) {
        const known = fields.filter(f => vehicle[f] !== undefined);
        if (known.length) settings.set(name, Object.fromEntries(known.map(f => [f, vehicle[f]])));
    }
    for (const field of PER_FUEL) {
        for (const [fuel, value] of Object.entries(vehicle[field] || {})) settings.set(`${field}.${fuel}`, { [field]: { [fuel]: value } });
    }
    for (const [field, value] of Object.entries(vehicle)) {
        const isOther = ![...BOOKKEEPING, ...grouped, ...PER_FUEL].includes(field);
        if (isOther && value !== undefined) settings.set(field, { [field]: value });
    }
    return settings;
}

/**
 * Notes when each setting was changed, so that edits made on two devices can
 * both be kept. `state`: the vehicle also moved to or from the archive.
 */
export function stampChanges(before, after, at, { state = false } = {}) {
    const [old, now] = [settingsOf(before), settingsOf(after)];
    const changed = [...new Set([...old.keys(), ...now.keys()])].filter(name => !sameValue(old.get(name), now.get(name)));
    const stamps = Object.fromEntries([...changed, ...(state ? ['state'] : [])].map(name => [name, at]));
    return { ...after, updatedAt: at, changedAt: { ...before.changedAt, ...stamps } };
}

/** For a tie. It looks only at the values, so every device picks the same one, in any order. */
function settle(a, b) {
    if (a === undefined || b === undefined) return a ?? b;
    return JSON.stringify(sorted({ v: a })) >= JSON.stringify(sorted({ v: b })) ? a : b;
}

/** When each setting was changed. With only one edit time for all, it counts for every setting. */
function stampsOf(vehicle) {
    if (vehicle.changedAt || !vehicle.updatedAt) return vehicle.changedAt || {};
    return Object.fromEntries([...settingsOf(vehicle).keys(), 'state'].map(name => [name, vehicle.updatedAt]));
}

/** One vehicle out of two copies: for every setting, the value that was chosen last. */
function mergeCopies(a, b) {
    const [settingsA, settingsB] = [settingsOf(a), settingsOf(b)];
    const [stampsA, stampsB] = [stampsOf(a), stampsOf(b)];
    const latest = (name) => Math.max(stampsA[name] || 0, stampsB[name] || 0);
    const merged = Object.fromEntries(PER_FUEL.filter(f => a[f] || b[f]).map(f => [f, {}]));
    for (const name of new Set([...settingsA.keys(), ...settingsB.keys()])) {
        const lead = (stampsA[name] || 0) - (stampsB[name] || 0);
        const [valueA, valueB] = [settingsA.get(name), settingsB.get(name)];
        const value = lead > 0 ? valueA : lead < 0 ? valueB : settle(valueA, valueB);
        for (const [field, part] of Object.entries(value || {})) {
            merged[field] = PER_FUEL.includes(field) ? { ...merged[field], ...part } : part;
        }
    }
    for (const field of BOOKKEEPING) {
        const value = settle(a[field], b[field]);
        if (value !== undefined) merged[field] = value;
    }
    const names = [...new Set([...Object.keys(stampsA), ...Object.keys(stampsB)])];
    return {
        ...merged,
        ...((a.updatedAt || b.updatedAt) && { updatedAt: Math.max(editedAt(a), editedAt(b)) }),
        ...((a.restoredAt || b.restoredAt) && { restoredAt: Math.max(a.restoredAt || 0, b.restoredAt || 0) }),
        ...(names.length && { changedAt: Object.fromEntries(names.map(name => [name, latest(name)])) }),
    };
}

/**
 * Combines two copies of someone's vehicles by id. Different settings changed
 * on two devices are both kept; for the same setting the later choice wins. A
 * deletion beats any edit unless the vehicle was restored after it. The result
 * is the same whichever copy comes first.
 */
export function mergeVehicles(ours, theirs) {
    const records = ({ list = [], archived = [], deleted = [] }) => [
        ...list.map(v => ({ state: 'list', v })),
        ...archived.map(v => ({ state: 'archived', v })),
        ...deleted.map(v => ({ state: 'deleted', v })),
    ];
    const combine = (a, b) => {
        if (a.state === 'deleted' && b.state === 'deleted') return b.v.at > a.v.at ? b : a;
        const [gone, kept] = a.state === 'deleted' ? [a, b] : b.state === 'deleted' ? [b, a] : [];
        if (gone) return kept.v.restoredAt > gone.v.at ? kept : gone;
        const lead = (stampsOf(a.v).state || 0) - (stampsOf(b.v).state || 0);
        // Undecided: in use rather than put away, where it can be seen.
        const state = lead > 0 ? a.state : lead < 0 ? b.state : a.state === b.state ? a.state : 'list';
        return { state, v: mergeCopies(a.v, b.v) };
    };
    const merged = new Map();
    for (const record of [...records(ours), ...records(theirs)]) {
        const rival = merged.get(idKey(record.v));
        merged.set(idKey(record.v), rival ? combine(rival, record) : record);
    }
    const of = (state) => [...merged.values()].filter(r => r.state === state).map(r => r.v);
    return { list: of('list'), archived: of('archived'), deleted: of('deleted') };
}

/** Same content, whatever order the fields or vehicles are in. */
export function isSameSettings(a, b) {
    const text = ({ list = [], archived = [], deleted = [] }) => JSON.stringify([list, archived, deleted]
        .map(part => part.map(v => JSON.stringify(sorted(v))).sort()));
    return text(a) === text(b);
}

/** The `log` and the plain fields older versions read. */
export function logFor(vehicle, { fuelType, role, mode, reading }) {
    const isOdometer = role === 'primary' && mode === 'odometer' && reading !== null;
    const km = role === 'primary' ? reading ?? 0 : 0;
    const vehicleType = vehicle.recordName || vehicle.id;
    return {
        fuelType, vehicleType, km, tripEntered: km,
        odometer: isOdometer ? reading : undefined,
        log: {
            v: 1, vehicleId: vehicle.id, vehicleName: vehicle.name, kind: vehicle.type,
            vehicleType, fuelType, role, km,
            mode: role === 'primary' ? mode : 'unknown',
            reading: role === 'primary' ? reading : null,
        },
    };
}
