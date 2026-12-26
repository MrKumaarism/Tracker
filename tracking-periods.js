/* ═══════════════════════════════════════════════════════
   Tracking periods: "Start Fresh" without deleting anything.

   No storage and no DOM in here: node --test test-tracking-periods.js

   A period is { id, start, mode, baseline } on the vehicle, and every fill
   logged in it carries `period: id`. The fill has to say so itself, because
   vehicle settings may not reach the person's other devices while fills do.
   The start date is part of the id for the same reason. A fill without a
   period belongs to the same one as the fill before it, which covers older
   versions of the app and everything logged before the first Start Fresh.

   That first period has no id. Where it started is kept on the vehicle, as
   `trackingStart` and `initialOdometer`. Neither says anything about how or
   when the vehicle was purchased.
   ═══════════════════════════════════════════════════════ */

import { byTime, readLog, runningCost } from './fuel-cycles.js';

export const FIRST_PERIOD = null;
const PERIOD_ID = /^\d{4}-\d{2}-\d{2}~\w+$/;
export const isPeriodId = (id) => typeof id === 'string' && PERIOD_ID.test(id);
const startOf = (id) => id.slice(0, 10);

/** Which period each fill of one vehicle is in. */
export function resolvePeriods(fills) {
    let current = FIRST_PERIOD;
    return new Map([...fills].sort(byTime).map((fill) => {
        if (isPeriodId(fill.period)) current = fill.period;
        return [fill.id, current];
    }));
}

/** Every period of a vehicle, oldest first: the ones set here and any that only its fills know. */
export function periodsOf(vehicle, fills) {
    const known = (Array.isArray(vehicle?.periods) ? vehicle.periods : []).filter(p => isPeriodId(p?.id));
    const ids = new Set(known.map(p => p.id));
    const fromFills = [...new Set(fills.map(f => f.period).filter(isPeriodId))].filter(id => !ids.has(id));
    const started = [...known, ...fromFills.map(id => ({ id }))].map(p => ({ ...p, start: startOf(p.id) }));
    // Two on the same day stay in the order they were made: sort() keeps equal items in place.
    return [{ id: FIRST_PERIOD, start: vehicle?.trackingStart || null }, ...started.sort((a, b) => a.start.localeCompare(b.start))];
}

export const currentPeriod = (vehicle, fills) => periodsOf(vehicle, fills).at(-1);

/**
 * The odometer where a period started, or null when nobody said. Zero is a
 * reading, except in vehicles from older versions, which stored 0 for "empty".
 */
export function baselineOf(vehicle, periodId = FIRST_PERIOD) {
    if (periodId) return vehicle?.periods?.find(p => p.id === periodId)?.baseline ?? null;
    const isNeverEntered = vehicle?.initialOdometer === 0 && !vehicle.recordName && !vehicle.changedAt?.initialOdometer;
    return isNeverEntered ? null : vehicle?.initialOdometer ?? null;
}

/** Where the current period started. `isFixed`: Start Fresh set the date, and its fills carry it. */
export function trackingStart(vehicle, fills) {
    const { id, start } = currentPeriod(vehicle, fills);
    return { start, baseline: baselineOf(vehicle, id), isFixed: id !== FIRST_PERIOD };
}

/** Corrects where the current period started. Fills and earlier periods stay as they are. */
export function withTrackingStart(vehicle, fills, change) {
    const { id, start } = currentPeriod(vehicle, fills);
    if (id === FIRST_PERIOD) {
        return {
            ...vehicle,
            ...('start' in change && { trackingStart: change.start }),
            ...('baseline' in change && { initialOdometer: change.baseline }),
        };
    }
    if (!('baseline' in change)) return vehicle;
    const periods = vehicle.periods || [];
    const known = periods.some(p => p.id === id) ? periods : [...periods, { id, start, mode: vehicle.distanceMode }];
    return { ...vehicle, periods: known.map(p => (p.id === id ? { ...p, baseline: change.baseline } : p)) };
}

/**
 * Kilometres on the odometer since a period started. Only from readings that
 * were typed; null when the start is unknown or the meter ran backwards. It
 * includes driving no fuel was logged for, so it never enters cost or mileage.
 */
function drivenSince(baseline, fills) {
    const readings = [...fills].sort(byTime).map(readLog).filter(l => l?.mode === 'odometer' && l.reading !== null).map(l => l.reading);
    if (baseline === null || !readings.length) return null;
    const isRising = [baseline, ...readings].every((n, i, all) => i === 0 || n >= all[i - 1]);
    return isRising ? +(readings.at(-1) - baseline).toFixed(2) : null;
}

/** What to store as `period` on a fill of this date. Undefined: nothing to store. */
export function periodFor(vehicle, fills, date) {
    return periodsOf(vehicle, fills).findLast(p => p.id !== FIRST_PERIOD && p.start <= date)?.id;
}

/** Logged fills never move to another period, so a new one cannot start before the last of them. */
export function earliestStart(fills) {
    return fills.reduce((latest, f) => (f.date > latest ? f.date : latest), '');
}

export function startFresh(vehicle, { start, mode, baseline, primaryFuel, additionalFuels }, token) {
    const period = {
        id: `${start}~${token}`, start, mode,
        baseline: mode === 'odometer' && Number.isFinite(baseline) ? baseline : null,
    };
    return {
        ...vehicle, distanceMode: mode, primaryFuel, additionalFuels, additionalFuel: additionalFuels[0] || null,
        fuelTypes: [primaryFuel, ...additionalFuels],
        periods: [...(vehicle.periods || []), period],
    };
}

/** Undo a Start Fresh that has no fills yet. */
export const withoutPeriod = (vehicle, id) => ({ ...vehicle, periods: (vehicle.periods || []).filter(p => p.id !== id) });

/** Figures per period, newest first. Averages use only tanks that pass `isTrusted`. Every fuel keeps its own unit: km/L and km/kg are never averaged. */
export function periodSummaries(vehicle, fills, periodOf, isTrusted = () => true) {
    const periods = periodsOf(vehicle, fills);
    const sum = (list, field) => list.reduce((total, e) => total + (e[field] || 0), 0);
    return periods.map((period, i) => {
        const own = fills.filter(f => (periodOf.get(f.id) ?? FIRST_PERIOD) === period.id).sort(byTime);
        const fuels = [...new Set(own.map(f => f.fuelType))];
        const cycles = own.filter(f => f.status !== 'support');
        const baseline = baselineOf(vehicle, period.id);
        const firstFill = own[0]?.date;
        return {
            ...period,
            isCurrent: i === periods.length - 1,
            start: (period.start && firstFill < period.start ? firstFill : period.start || firstFill) || null,
            end: periods[i + 1]?.start || null,
            baseline,
            driven: drivenSince(baseline, own),
            count: own.length,
            spent: sum(own, 'spent'),
            km: sum(cycles.filter(f => f.status === 'completed'), 'distanceDriven'),
            cost: runningCost(own, isTrusted),
            doubtful: own.filter(f => f.status === 'completed' && !isTrusted(f)).length,
            unmeasuredSpent: sum(own.filter(f => f.status === 'unmeasured'), 'spent'),
            activeSpent: sum(own.filter(f => f.status === 'pending'), 'spent'),
            fuels: fuels.map((fuel) => {
                const bought = own.filter(f => f.fuelType === fuel);
                const done = bought.filter(f => f.status === 'completed' && isTrusted(f));
                const km = sum(done, 'distanceDriven');
                const qty = sum(done, 'qty');
                return { fuel, spent: sum(bought, 'spent'), qty: sum(bought, 'qty'), mileage: km > 0 && qty > 0 ? km / qty : null };
            }),
            cycles: cycles.reverse(),
        };
    }).filter(p => p.count > 0 || p.isCurrent).reverse();
}
