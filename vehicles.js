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
    const extra = logs.find(l => l.role === 'additional' && l.fuelType !== main?.fuelType);
    const about = logs[0];
    const type = about && VEHICLE_TYPES[about.kind] ? about.kind : (VEHICLE_TYPES[id] ? id : 'Other');
    const mode = logs.find(l => l.role === 'primary' && l.mode !== 'unknown')?.mode;
    return {
        id,
        name: about?.vehicleName || about?.vehicleType || id,
        ...(about && about.vehicleType !== id && { recordName: about.vehicleType }),
        type,
        emoji: iconFor(type),
        fuelTypes: unique([main?.fuelType, extra?.fuelType, ...newest.map(e => e.fuelType)]),
        ...(main && { primaryFuel: main.fuelType, additionalFuel: extra?.fuelType || null }),
        ...(mode && { distanceMode: mode }),
    };
}

/**
 * The vehicles to offer. Someone new gets none. Someone whose fills arrived
 * from their account gets the vehicles those fills belong to.
 */
export function vehicleList(saved, rows, removed = []) {
    const isRemoved = (id) => removed.includes(id);
    const isOld = (e) => !readLog(e);
    const base = saved.length || !rows.some(isOld) ? saved : OLD_EXAMPLES;
    const fillsOf = new Map();
    for (const row of rows) {
        const id = vehicleKey(row, base);
        fillsOf.set(id, [...(fillsOf.get(id) || []), row]);
    }
    const known = base.map(v => (saved.length || !fillsOf.get(v.id)?.some(readLog)
        ? v : { ...v, ...vehicleFromFills(v.id, fillsOf.get(v.id)) }));
    // With saved vehicles, an old fill without one belongs to a vehicle that was deleted.
    const missing = [...fillsOf].filter(([id, fills]) => !known.some(v => v.id === id)
        && (!saved.length || fills.some(readLog)));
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

function settingsFrom({ name, type, condition, initialOdometer, primaryFuel, additionalFuel, distanceMode }) {
    const extra = additionalFuel && additionalFuel !== primaryFuel ? additionalFuel : null;
    return {
        name, type, emoji: iconFor(type), condition, initialOdometer,
        primaryFuel, additionalFuel: extra, distanceMode,
        fuelTypes: unique([primaryFuel, extra]),
    };
}

export function createVehicle(input, vehicles, rows, id) {
    const name = input.name || freeName(input.type === 'Other' ? 'My Vehicle' : `My ${input.type}`, vehicles, []);
    return { id, recordName: freeName(name, vehicles, rows), ...settingsFrom({ ...input, name }) };
}

/** Fills already logged keep what they were saved with; this only changes what comes next. */
export function updateVehicle(vehicle, input) {
    const isOld = !vehicle.recordName;
    return {
        ...vehicle,
        ...settingsFrom({ ...input, name: input.name || vehicle.name }),
        // Old fills were measured from this reading, so a correction must not move them.
        ...(isOld && { legacyOdometer: vehicle.legacyOdometer ?? vehicle.initialOdometer ?? 0 }),
    };
}

/**
 * Which fuel ends a cycle. Vehicles from older versions never said, so it is
 * taken from their history when that leaves no doubt, and asked otherwise.
 */
export function fuelSetup(vehicle, fills) {
    if (vehicle.primaryFuel) {
        return { primary: vehicle.primaryFuel, additional: vehicle.additionalFuel || null, options: [] };
    }
    const measuredBy = unique(fills.filter(e => e.status !== 'support').map(e => e.fuelType));
    const options = unique([...(vehicle.fuelTypes || []), ...fills.map(e => e.fuelType)]);
    const primary = measuredBy.length === 1 ? measuredBy[0] : (options.length === 1 ? options[0] : null);
    return { primary, additional: primary ? options.find(f => f !== primary) || null : null, options };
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
