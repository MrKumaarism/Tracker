/* ═══════════════════════════════════════════════════════
   How fills are linked into measured distances.

   No storage and no DOM in here: node --test test-fuel-cycles.js

   A fill saved by this version carries `log`: exactly what was typed and what
   it meant (trip meter, odometer or not known). Nothing is guessed from the
   size of a number. Fills from before that have no `log`; they keep the rules
   and the results they always had (see linkOldFills).

   For fills with a `log`:
     - Distance belongs to the vehicle. Only a fill of its main fuel ends a
       cycle; an additional fuel is an expense and never touches a distance.
     - A trip reading is the distance since the last main-fuel fill.
     - An odometer reading needs an earlier reading to measure from.
     - Without enough information the distance is unknown, which is not zero.
     - A cycle never runs from one tracking period into the next.
   ═══════════════════════════════════════════════════════ */

import { resolvePeriods, currentPeriod, baselineOf, FIRST_PERIOD } from './tracking-periods.js';

const FUEL_UNITS = { Petrol: 'L', CNG: 'kg', Diesel: 'L', LPG: 'L' };
export const FUELS = Object.keys(FUEL_UNITS);
export const fuelUnit = (fuel) => FUEL_UNITS[fuel] || 'L';

export const LOG_VERSION = 1;
const MODES = ['trip', 'odometer', 'unknown'];
const LARGE_DISTANCE_KM = 1500;
const OLD_SCOOTY_START = 11768;   // what older versions assumed; still needed to read their fills the same way
const OLD_ODOMETER_FROM = 500;

const round = (n, places) => +n.toFixed(places);
const isNumber = (n) => typeof n === 'number' && Number.isFinite(n);
export const byTime = (a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt;

/** Older versions counted petrol in "Car" as backup fuel: cost only. */
const isOldBackupFuel = (e) => e.vehicleType === 'Car' && e.fuelType === 'Petrol';

/**
 * What was typed for this fill, or null for a fill from an older version.
 * An older version on another device can edit a fill without knowing about
 * `log`, so the plain fields are compared with the copy kept inside it.
 */
export function readLog(entry) {
    const log = entry.log;
    const isValid = log?.v === LOG_VERSION && typeof log.vehicleId === 'string' && log.vehicleId
        && MODES.includes(log.mode) && ['primary', 'additional'].includes(log.role)
        && (log.reading === null || (isNumber(log.reading) && log.reading >= 0));
    if (!isValid || log.vehicleType !== entry.vehicleType || log.fuelType !== entry.fuelType) return null;
    if (log.role === 'additional' || log.km === entry.km) return log;
    const mode = log.mode === 'unknown' ? (entry.odometer > 0 ? 'odometer' : 'trip') : log.mode;
    return { ...log, mode, reading: isNumber(entry.km) && entry.km >= 0 ? entry.km : null };
}

/** The vehicle a fill belongs to. Never matched on a display name, which can change or repeat. */
export function vehicleKey(entry, vehicles) {
    const log = readLog(entry);
    if (log) return log.vehicleId;
    const owner = vehicles.find(v => v.id === entry.vehicleType) || vehicles.find(v => v.recordName === entry.vehicleType);
    return owner ? owner.id : entry.vehicleType;
}

// ─── Fills from older versions ───

/** The starting reading older versions used for a vehicle name. */
function oldStart(name, vehicles) {
    const wanted = String(name || '').toLowerCase();
    const match = wanted && vehicles.find(v => !v.recordName && (v.id.toLowerCase() === wanted || (v.legacyType ?? v.type)?.toLowerCase() === wanted));
    const start = match ? (match.legacyOdometer ?? match.initialOdometer) : undefined;
    if (isNumber(start)) return start;
    return name === 'Scooty' ? OLD_SCOOTY_START : 0;
}

/** Older versions also stored short trips as odometer readings; these are the ones they relied on. */
const isRealOdometer = (reading, start) => reading >= OLD_ODOMETER_FROM || (start > 0 && reading >= start);

/** Fills in what very old rows lack, as older versions did. */
function completeRow(row, vehicles) {
    const e = { ...row };
    if (e.cost !== undefined && e.spent === undefined) { e.spent = e.cost; delete e.cost; }
    if (!isNumber(e.spent)) e.spent = 0;
    if (typeof e.km !== 'number' || isNaN(e.km)) e.km = 0;
    if (!e.price && e.spent && e.qty) e.price = round(e.spent / e.qty, 2);
    if (!e.price) e.price = e.fuelType === 'CNG' ? 83 : 102;
    if (!e.unit) e.unit = `km/${fuelUnit(e.fuelType)}`;
    if (!e.createdAt) e.createdAt = Date.now();
    if (!e.updatedAt) e.updatedAt = e.createdAt;
    if (e.tripEntered === undefined) e.tripEntered = e.km;
    e.qty = round(e.spent / e.price, 3);
    if (readLog(e) || e.odometer) return e;

    const start = oldStart(e.vehicleType, vehicles);
    if ((start > 0 && e.tripEntered >= start) || e.tripEntered >= OLD_ODOMETER_FROM) e.odometer = e.tripEntered;
    else if (e.km >= OLD_ODOMETER_FROM) e.odometer = e.km;
    return e;
}

const unmeasured = (status) => ({ distanceDriven: null, mileage: null, costPerKm: null, status });

function measured(entry, distance) {
    const counts = entry.qty > 0 && distance > 0;
    return {
        distanceDriven: distance,
        mileage: counts ? round(distance / entry.qty, 2) : null,
        costPerKm: counts ? round(entry.spent / distance, 2) : null,
        status: 'completed',
    };
}

/**
 * The older rules, kept as they were: one chain per vehicle and fuel, and the
 * size of a number decides whether it was an odometer reading. Newer fills in
 * the chain only serve as context; linkVehicle decides everything next to them.
 */
function linkOldFills(chain, vehicles, odometer, previous, isFirstPeriod) {
    const isNew = (e) => Boolean(readLog(e));
    const typed = (e) => {
        const log = readLog(e);
        if (!log) return { odo: e.odometer > 0 ? e.odometer : (odometer.get(e.id) || 0), trip: e.tripEntered };
        return { odo: log.mode === 'odometer' ? log.reading || 0 : 0, trip: log.mode === 'trip' ? log.reading || 0 : 0 };
    };
    const start = isFirstPeriod ? oldStart(chain[0].vehicleType, vehicles) : 0;

    chain.forEach((entry, i) => {
        if (isNew(entry)) return;
        const next = chain[i + 1];
        if (!next || isNew(next)) { Object.assign(entry, unmeasured('pending')); return; }

        const nextKm = typed(next).odo || typed(next).trip || 0;
        let from = null;
        if (typed(entry).odo) {
            from = typed(entry).odo;
        } else if (i === 0) {
            if (start > 0) from = start;
        } else {
            const before = typed(chain[i - 1]);
            if (before.odo) {
                from = before.odo;
                // This fill came after its own trip, so the clock had moved on
                // by then. Without this the trip is counted twice. Small
                // numbers may be trips themselves.
                const reading = from + (entry.tripEntered || 0);
                if (isRealOdometer(from, start) && nextKm >= reading) from = reading;
            } else if (!isNew(chain[i - 1]) && isRealOdometer(before.trip, start)) {
                from = before.trip;
            }
        }

        let distance = next.tripEntered || 0;
        if (from !== null && nextKm >= from) {
            distance = round(nextKm - from, 1);
            if (!typed(entry).odo) odometer.set(entry.id, from);
            if (!typed(next).odo) odometer.set(next.id, nextKm);
        }
        Object.assign(entry, measured(entry, distance));
        previous.set(next.id, entry.id);
    });
}

// ─── Fills from this version, and where the two meet ───

/** The fill whose cycle ends when `fuel` is bought next. */
function previousFill(seen, fuel) {
    const last = seen.at(-1);
    if (!last || readLog(last)) return last;
    for (let i = seen.length - 1; i >= 0 && !readLog(seen[i]); i--) {
        if (seen[i].fuelType === fuel) return seen[i];
    }
    return last;
}

function readingOf(entry, start) {
    const log = readLog(entry);
    if (log) return log;
    if (isRealOdometer(entry.odometer, start)) return { mode: 'odometer', reading: entry.odometer };
    return entry.tripEntered > 0 ? { mode: 'trip', reading: entry.tripEntered } : { mode: 'unknown', reading: null };
}

/** Distance since `before` (the odometer at the last fill, if known) and the odometer now. */
function step({ mode, reading }, before, missedBefore) {
    if (reading === null || mode === 'unknown') return { distance: null };
    // A fill in between was never logged: the last one did not cover all of this distance.
    if (missedBefore) return { distance: null, odometer: mode === 'odometer' ? reading : undefined };
    if (mode === 'trip') {
        return { distance: reading, odometer: before === undefined ? undefined : round(before + reading, 2) };
    }
    const distance = before === undefined || reading < before ? null : round(reading - before, 2);
    return { distance, odometer: reading };
}

/** Cycles that can no longer be completed keep their cost, without a distance. */
const giveUp = (fills) => fills.filter(f => f.status === 'pending').forEach(f => Object.assign(f, unmeasured('unmeasured')));

function linkVehicle(fills, vehicles, odometer, previous, periodOf) {
    const startOf = (fill) => oldStart(fill.vehicleType, vehicles);
    let seen = [];
    let mainFuel = null;
    for (const fill of fills) {
        if (seen.length && periodOf.get(seen.at(-1).id) !== periodOf.get(fill.id)) {
            giveUp(seen);
            seen = [];
            mainFuel = null;
        }
        const log = readLog(fill);
        // An older version on another device logged a fuel that is not the main one.
        if (!log && mainFuel && fill.fuelType !== mainFuel) {
            Object.assign(fill, unmeasured('support'));
            continue;
        }
        const last = previousFill(seen, fill.fuelType);
        if (log || (last && readLog(last))) {
            if (last && !readLog(last) && !isRealOdometer(odometer.get(last.id), startOf(last))) odometer.delete(last.id);
            const now = step(readingOf(fill, startOf(fill)), last && odometer.get(last.id), fill.missedBefore === true);
            if (last) {
                Object.assign(last, now.distance === null ? unmeasured('unmeasured') : measured(last, now.distance));
                previous.set(fill.id, last.id);
            }
            if (now.odometer === undefined) odometer.delete(fill.id);
            else odometer.set(fill.id, now.odometer);
            Object.assign(fill, unmeasured('pending'));
        }
        if (log) mainFuel = fill.fuelType;
        seen.push(fill);
    }
    // Nothing can end a cycle that a later fill of another main fuel has passed by.
    giveUp(seen.slice(0, -1));
}

function groupBy(list, keyOf) {
    const groups = new Map();
    for (const item of list) {
        const key = keyOf(item);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }
    return [...groups.values()];
}

/**
 * Links every fill to the distance it was measured by.
 * `odometer`: reading at a fill, typed or worked out. `previous`: which fill a fill completed.
 * `periodOf`: the tracking period a fill is in.
 */
export function linkFills(rows, vehicles) {
    const entries = rows.map(r => completeRow(r, vehicles));
    const odometer = new Map(entries.filter(e => !readLog(e) && e.odometer > 0).map(e => [e.id, e.odometer]));
    const previous = new Map();
    const isExtra = (e) => { const log = readLog(e); return log ? log.role === 'additional' : isOldBackupFuel(e); };

    for (const e of entries.filter(isExtra)) {
        Object.assign(e, unmeasured('support'));
        if (!readLog(e)) e.tripEntered = 0;
    }
    const perVehicle = groupBy(entries, e => vehicleKey(e, vehicles));
    const periodOf = new Map(perVehicle.flatMap(own => [...resolvePeriods(own)]));
    const fills = entries.filter(e => !isExtra(e));
    for (const chain of groupBy(fills, e => `${vehicleKey(e, vehicles)}_${e.fuelType}_${periodOf.get(e.id)}`)) {
        linkOldFills(chain.sort(byTime), vehicles, odometer, previous, periodOf.get(chain[0].id) === FIRST_PERIOD);
    }
    for (const all of perVehicle) {
        const own = all.filter(e => !isExtra(e)).sort(byTime);
        const vehicle = vehicles.find(v => v.id === vehicleKey(all[0], vehicles));
        const now = currentPeriod(vehicle, all).id;
        if (own.some(readLog) || now !== FIRST_PERIOD) linkVehicle(own, vehicles, odometer, previous, periodOf);
        // Started fresh since the last fill: what was open then stays without a distance.
        if (own.length && periodOf.get(own.at(-1).id) !== now) giveUp(own);
    }
    return { entries, odometer, previous, periodOf };
}

/**
 * What saving `draft` would do, worked out by the same rules that will apply
 * once it is saved. `warnings` are things to confirm, never reasons to refuse.
 */
export function previewFill(rows, draft, vehicles) {
    const others = rows.filter(r => r.id !== draft.id);
    const linked = linkFills([...others, draft], vehicles);
    const byId = new Map(linked.entries.map(e => [e.id, e]));
    const closed = byId.get(linked.previous.get(draft.id)) || null;
    const nextId = [...linked.previous].find(([, before]) => before === draft.id)?.[0];
    const log = readLog(draft);
    const before = closed ? linked.odometer.get(closed.id) : undefined;
    const warnings = [];
    if (log?.role === 'primary' && log.reading !== null) {
        const next = nextId && readingOf(byId.get(nextId), oldStart(byId.get(nextId).vehicleType, vehicles));
        const vehicle = vehicles.find(v => v.id === log.vehicleId);
        const start = baselineOf(vehicle, draft.period);
        if (log.mode === 'odometer') {
            if (before !== undefined && log.reading < before) warnings.push('lower');
            else if (isNumber(start) && log.reading < start) warnings.push('below-start');
            if (next?.mode === 'odometer' && next.reading < log.reading) warnings.push('above-next');
        }
        if (closed?.distanceDriven === 0) warnings.push('zero');
        if (closed?.distanceDriven > LARGE_DISTANCE_KM) warnings.push('large');
    }
    return { closed, before, warnings };
}

// ─── Typing only the last three digits of an odometer ───

const SUFFIX_DIGITS = 3;
const BLOCK = 10 ** SUFFIX_DIGITS;

/** The digits that rarely change, shown in front of the field. Empty when there are none. */
export const odometerPrefix = (before) => (before >= BLOCK ? String(Math.floor(before / BLOCK)) : '');

/**
 * The full reading behind what was typed. `status`:
 *   full        typed completely
 *   suffix      the last three digits, on from the last reading
 *   crossing    the last three digits only fit after the next thousand: confirm
 *   ambiguous   this vehicle's usual distance would also fit a thousand further: confirm
 *   incomplete  one or two digits, which could mean anything
 */
export function expandOdometer(text, before, longestCycle = 0) {
    const typed = String(text).trim();
    const value = Number(typed);
    if (typed === '' || !(value >= 0)) return { reading: null, status: 'empty' };
    const whole = typed.split('.')[0];
    if (!odometerPrefix(before) || whole.length > SUFFIX_DIGITS) return { reading: value, status: 'full' };
    if (whole.length < SUFFIX_DIGITS) return { reading: null, status: 'incomplete' };
    const near = round(Math.floor(before / BLOCK) * BLOCK + value, 2);
    if (near < before) return { reading: near + BLOCK, status: 'crossing' };
    const isAmbiguous = near + BLOCK - before <= longestCycle;
    return { reading: near, status: isAmbiguous ? 'ambiguous' : 'suffix' };
}

// ─── Money ───

/**
 * Running cost of one vehicle, with and without its additional fuel. An
 * additional purchase counts with the cycle it was bought in, and only once
 * that cycle has a distance. It is an estimate: nobody knows how much of that
 * fuel was burnt by then.
 */
export function runningCost(fills, isCounted = () => true) {
    const cycles = fills.filter(e => e.status !== 'support').sort(byTime);
    const counted = new Set(cycles.filter(e => e.status === 'completed' && isCounted(e)));
    const sum = (list, field) => list.reduce((total, e) => total + (e[field] || 0), 0);
    const km = sum([...counted], 'distanceDriven');
    if (!(km > 0)) return null;
    const extras = fills.filter(e => e.status === 'support' && counted.has(cycles.findLast(c => c.date <= e.date)));
    const spent = sum([...counted], 'spent');
    const extraSpent = sum(extras, 'spent');
    return { km, spent, extraSpent, perKm: spent / km, combinedPerKm: (spent + extraSpent) / km };
}

// A tank's distance is only known once the NEXT fill is logged, so it is
// credited to the month the tank was bought — not the month it was driven
// out. Pending (latest) fills therefore contribute spend but no distance.
//
// `isTrusted`: a tank whose distance looks wrong keeps its money and its
// kilometres in the totals, and stays out of `rated`, which averages use.
export function buildMonthlySummary(list, keyOf = (e) => e.vehicleType, isTrusted = () => true) {
    const months = new Map();

    list.forEach(e => {
        const key = (e.date || '').slice(0, 7);
        if (!key) return;

        if (!months.has(key)) {
            months.set(key, {
                key, spent: 0, entries: 0, pending: 0,
                km: 0, spentCompleted: 0,
                spentPending: 0, qtyPending: 0, spentUnmeasured: 0,
                spentSupport: 0, qtySupport: 0, doubtful: 0, rated: { km: 0, spent: 0, qty: 0 }, groups: new Map(),
            });
        }
        const m = months.get(key);

        const vehicle = keyOf(e);
        const gKey = vehicle + '|' + e.fuelType;
        if (!m.groups.has(gKey)) {
            m.groups.set(gKey, {
                key: vehicle, vehicleType: e.vehicleType, fuelType: e.fuelType, sample: e,
                spent: 0, qty: 0, km: 0, qtyCompleted: 0,
                spentCompleted: 0, spentPending: 0, qtyPending: 0,
                support: true, rated: { km: 0, spent: 0, qty: 0 },
                entries: 0, pending: 0,
            });
        }
        const g = m.groups.get(gKey);

        const done  = e.status === 'completed';
        const spent = e.spent || 0;
        const qty   = e.qty || 0;
        const km    = done ? (e.distanceDriven || 0) : 0;

        m.spent += spent; m.entries++; m.km += km;
        g.spent += spent; g.qty += qty; g.entries++; g.km += km;

        if (e.status === 'support') {
            // Cost only — never a pending cycle, never part of an average.
            m.spentSupport += spent;
            m.qtySupport   += qty;
            return;
        }
        g.support = false;
        if (done) {
            m.spentCompleted += spent;
            g.spentCompleted += spent;
            g.qtyCompleted   += qty;
            if (!isTrusted(e)) { m.doubtful++; return; }
            for (const { rated } of [m, g]) { rated.km += km; rated.spent += spent; rated.qty += qty; }
        } else if (e.status === 'unmeasured') {
            // Driven, but nobody knows how far: spend only.
            m.spentUnmeasured += spent;
        } else {
            m.pending++;
            m.spentPending += spent;
            m.qtyPending   += qty;
            g.pending++;
            g.spentPending += spent;
            g.qtyPending   += qty;
        }
    });

    return [...months.values()].sort((a, b) => b.key.localeCompare(a.key));
}
