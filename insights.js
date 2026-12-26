/* ═══════════════════════════════════════════════════════
   What the fills say: figures for the charts, and takeaways in plain words.

   No storage and no DOM in here: node --test test-insights.js

   Input is what linkFills made of the stored rows. Everything is arithmetic on
   recorded fills, and every takeaway carries `why`: what was compared and when
   it is shown. Without enough measured tanks nothing is said.

     - Spending more is not the same as using more. A change is taken apart into
       distance, price and mileage before it is called good or bad.
     - One tank swings with how full it was, so tanks are compared in groups, as
       ratios of sums.
     - km/L and km/kg are never put together, and a distance belongs to one fill.

   `tone`:  bad    a negative trend        watch  doubtful or missing data
            good   a real improvement      info   neither
   ═══════════════════════════════════════════════════════ */

import { byTime, fuelUnit } from './fuel-cycles.js';

const MIN_TANKS = 3;             // on each side of a comparison
const STEADY = 0.05;             // changes smaller than this say nothing
const MIN_PEERS = 4;             // other tanks of the same vehicle and fuel
const FAR_TOO_GOOD = 1.8;        // times the usual
const FAR_TOO_LOW = 0.5;
const LONG_HISTORY = 20;
const PLAIN_TANK = 0.35;
const TANK_ROOM = 1.25;          // a tank may hold somewhat more than was ever bought at once
const UNUSUAL_TANK = 0.1;
const SPEND_CHANGE = 0.1;
const LARGE_EXTRA = 0.25;
const LATEST_START_DAY = 7;      // a period counts as fully logged when the log is at least this old
const MAX_TAKEAWAYS = 6;
const TONES = ['bad', 'watch', 'good', 'info'];

const sum = (list, field) => list.reduce((total, e) => total + (e[field] || 0), 0);
const percent = (change) => `${Math.abs(change * 100).toFixed(0)}%`;
const rupees = (n, digits = 0) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: digits, minimumFractionDigits: digits })}`;
const median = (list) => { const s = [...list].sort((a, b) => a - b); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };
const mileageOf = (tanks) => sum(tanks, 'distanceDriven') / sum(tanks, 'qty');
const isMeasured = (e) => e.status === 'completed' && e.distanceDriven > 0 && e.qty > 0;

function groupBy(list, keyOf) {
    const groups = new Map();
    for (const item of list) groups.set(keyOf(item), [...(groups.get(keyOf(item)) || []), item]);
    return groups;
}

// ─── Periods ───

/** 'YYYY-MM' some months before or after another. */
export function shiftMonth(month, by) {
    const [y, m] = month.split('-').map(Number);
    const n = y * 12 + (m - 1) + by;
    return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
}

/**
 * This many calendar months up to today, and as many before them up to the
 * same day, so a month that has just begun is not compared with a full one.
 * 0 months means everything, with nothing to compare it to.
 */
export function periodOfMonths(months, today) {
    if (!months) return { now: () => true, before: () => false };
    const [month, day] = [today.slice(0, 7), today.slice(8)];
    const within = (from, to) => (e) => Boolean(e.date) && e.date >= `${from}-01` && e.date <= to;
    const start = shiftMonth(month, 1 - months);
    return { now: within(start, today), before: within(shiftMonth(start, -months), `${shiftMonth(month, -months)}-${day}`) };
}

/**
 * Were fills logged during the whole period before this one? If the log began
 * halfway through, its totals are small for that reason alone, so spending and
 * distance cannot be compared. Rates, such as km per litre, still can.
 */
export function hasFullPeriodBefore(entries, months, today) {
    if (!months) return false;
    const first = entries.reduce((a, e) => (e.date && e.date < a ? e.date : a), today);
    return first <= `${shiftMonth(today.slice(0, 7), 1 - 2 * months)}-${String(LATEST_START_DAY).padStart(2, '0')}`;
}

// ─── Figures ───

const NONE = new Map();

/**
 * Headline figures of some fills. `quality`: share of finished main-fuel tanks
 * with a distance. `odd`: tanks that look wrong; they stay in the money and
 * the distance, and out of the rates.
 */
export function keyFigures(entries, odd = NONE) {
    const measured = entries.filter(isMeasured);
    const trusted = measured.filter(e => !odd.has(e.id));
    const trustedKm = sum(trusted, 'distanceDriven');
    const finished = entries.filter(e => ['completed', 'unmeasured'].includes(e.status));
    const km = sum(measured, 'distanceDriven');
    return {
        fills: entries.length, spent: sum(entries, 'spent'), km,
        perKm: trustedKm > 0 ? sum(trusted, 'spent') / trustedKm : null,
        mileage: [...groupBy(trusted, e => e.fuelType)].map(([fuel, own]) => ({ fuel, unit: `km/${fuelUnit(fuel)}`, value: mileageOf(own) })),
        finished: finished.length,
        unknown: finished.length - finished.filter(e => e.status === 'completed').length,
        quality: finished.length ? finished.filter(e => e.status === 'completed').length / finished.length : null,
    };
}

// ─── Readings that look wrong ───

/**
 * Does this tank contradict the others of the same vehicle and fuel? Null when
 * it does not, or when there are too few to tell.
 *
 * Far from the usual is not enough. Someone who tops up with 2 litres gets a
 * strange figure for that tank and nothing is wrong. So the fuel is followed:
 * at the usual mileage, could it have been in the tank? The largest amount
 * ever bought at once says how much fits.
 */
export function judgeTank(tank, others, nextQty = tank.qty) {
    const peers = others.filter(e => e.id !== tank.id && isMeasured(e));
    if (peers.length < MIN_PEERS || !isMeasured(tank)) return null;
    const usual = median(peers.map(e => e.distanceDriven / e.qty));
    const mileage = tank.distanceDriven / tank.qty;
    const [isHigh, isLow] = [mileage > usual * FAR_TOO_GOOD, mileage < usual * FAR_TOO_LOW];
    if (!isHigh && !isLow) return null;
    const holds = TANK_ROOM * Math.max(nextQty, tank.qty, ...peers.map(e => e.qty));
    const burnt = tank.distanceDriven / usual;
    const isPossible = isHigh ? burnt <= holds : tank.qty - burnt + nextQty <= holds;
    if (isPossible) return null;
    return { isHigh, usual, mileage, perKm: tank.spent / tank.distanceDriven, usualPerKm: median(peers.map(e => e.spent / e.distanceDriven)), peers: peers.length };
}

/**
 * The person looked at an unusual distance and says it is right. That is kept
 * with the reading it came from, together with the distance, so it no longer
 * counts once a correction nearby gives another distance.
 */
export const isConfirmed = (tank, closer) => closer?.confirmedKm !== undefined && closer.confirmedKm === tank.distanceDriven;

/**
 * Mileage over time: one series per vehicle and fuel, oldest tank first.
 * `closerOf` gives the fill whose reading ended a tank. `odd` are the tanks
 * that look wrong; they are left out of `tanks` and of every average.
 */
export function mileageSeries(entries, keyOf, closerOf = () => null) {
    const measured = entries.filter(isMeasured).sort(byTime);
    return [...groupBy(measured, e => `${keyOf(e)}|${e.fuelType}`)].map(([id, own]) => {
        // In a long history one tank hardly moves the middle, so most need no closer look.
        const middle = own.length > LONG_HISTORY ? median(own.map(e => e.distanceDriven / e.qty)) : null;
        const isPlain = (e) => middle !== null && Math.abs(e.distanceDriven / e.qty / middle - 1) < PLAIN_TANK;
        const doubts = new Map(own.map((tank) => {
            if (isPlain(tank)) return [tank.id, null];
            const closer = closerOf(tank.id);
            return [tank.id, isConfirmed(tank, closer) ? null : judgeTank(tank, own, closer?.qty)];
        }));
        const tanks = own.filter(c => !doubts.get(c.id));
        const average = mileageOf(tanks);
        const level = (m) => (m >= average * (1 + UNUSUAL_TANK) ? 'high' : m <= average * (1 - UNUSUAL_TANK) ? 'low' : 'usual');
        return {
            id, vehicle: keyOf(own[0]), fuel: own[0].fuelType, unit: `km/${fuelUnit(own[0].fuelType)}`, sample: own[0], average, tanks,
            odd: own.filter(c => doubts.get(c.id)).map(tank => ({ tank, closer: closerOf(tank.id), ...doubts.get(tank.id) })),
            points: own.map((c) => {
                const mileage = c.distanceDriven / c.qty;
                return { id: c.id, date: c.date, mileage, km: c.distanceDriven, spent: c.spent, level: doubts.get(c.id) ? 'odd' : level(mileage) };
            }),
        };
    });
}

/** Every tank that looks wrong, by its id. */
export const oddTanks = (entries, keyOf, closerOf) => new Map(mileageSeries(entries, keyOf, closerOf).flatMap(s => s.odd.map(o => [o.tank.id, { ...o, unit: s.unit }])));

/**
 * May a rate be compared between two periods? Only for one vehicle on one
 * fuel. With several, the average also moves when they are driven in another
 * proportion, although none of them got better or worse.
 */
export function isOneSeries(now, before, keyOf, fuel) {
    const ids = (list) => new Set(list.filter(e => isMeasured(e) && (!fuel || e.fuelType === fuel)).map(e => `${keyOf(e)}|${e.fuelType}`));
    const [a, b] = [ids(now), ids(before)];
    return a.size === 1 && b.size === 1 && a.has([...b][0]);
}

/** A `field` split by `keyOf`, largest first. */
export function sharesOf(entries, keyOf, field = 'spent') {
    const total = sum(entries, field);
    if (!(total > 0)) return [];
    return [...groupBy(entries, keyOf)].map(([key, own]) => ({ key, value: sum(own, field), share: sum(own, field) / total }))
        .filter(s => s.value > 0).sort((a, b) => b.value - a.value);
}

/**
 * Time in even steps up to today, empty ones included: months, or years when
 * there are more than twelve months to show.
 */
export function timeline(entries, today, months) {
    const first = entries.reduce((a, e) => (e.date && e.date < a ? e.date : a), today);
    const span = (Number(today.slice(0, 4)) - Number(first.slice(0, 4))) * 12 + Number(today.slice(5, 7)) - Number(first.slice(5, 7)) + 1;
    const count = months || span;
    if (count > 12) {
        const years = Number(today.slice(0, 4)) - Number(first.slice(0, 4)) + 1;
        return Array.from({ length: years }, (_, i) => String(Number(first.slice(0, 4)) + i)).map(at => ({ at, fills: entries.filter(e => e.date?.startsWith(at)) }));
    }
    return Array.from({ length: Math.max(count, 1) }, (_, i) => shiftMonth(today.slice(0, 7), i - Math.max(count, 1) + 1))
        .map(at => ({ at, fills: entries.filter(e => e.date?.startsWith(at)) }));
}

/**
 * Why the cost of measured driving changed, in rupees that add up exactly.
 * Cost is distance ÷ mileage × price. Each factor gets its share through the
 * logarithmic mean, the one split that leaves no unexplained rest. A vehicle
 * or fuel measured in only one of the two periods is `other`.
 */
export function costDrivers(now, before, keyOf) {
    const measure = (list) => groupBy(list.filter(isMeasured), e => `${keyOf(e)}|${e.fuelType}`);
    const [a, b] = [measure(before), measure(now)];
    if (!a.size || !b.size) return null;
    const total = { distance: 0, price: 0, mileage: 0, other: 0 };
    for (const id of new Set([...a.keys(), ...b.keys()])) {
        const [old, own] = [a.get(id), b.get(id)];
        const [was, is] = [sum(old || [], 'spent'), sum(own || [], 'spent')];
        if (!old || !own) { total.other += is - was; continue; }
        const weight = Math.abs(is - was) < 1e-9 ? is : (is - was) / Math.log(is / was);
        const ratio = (of) => Math.log(of(own) / of(old));
        total.distance += weight * ratio(l => sum(l, 'distanceDriven'));
        total.price += weight * ratio(l => sum(l, 'spent') / sum(l, 'qty'));
        total.mileage -= weight * ratio(mileageOf);
    }
    const [was, is] = [before, now].map(l => sum(l.filter(isMeasured), 'spent'));
    return { ...total, was, is, change: is - was };
}

/** Tanks still waiting for the next fill, with the distance to expect from them. */
export function pendingTanks(entries, keyOf, closerOf) {
    const averages = new Map(mileageSeries(entries, keyOf, closerOf).map(s => [s.id, s.average]));
    return entries.filter(e => e.status === 'pending').sort(byTime).reverse().map((fill) => {
        const average = averages.get(`${keyOf(fill)}|${fill.fuelType}`);
        return { fill, km: average ? fill.qty * average : null };
    });
}

/** Vehicles side by side, cheapest main-fuel running cost first. Unmeasured ones come last. */
export function compareVehicles(entries, keyOf, odd = NONE) {
    return [...groupBy(entries, keyOf)].map(([key, own]) => ({ key, sample: own[0], ...keyFigures(own, odd) }))
        .sort((a, b) => (a.perKm ?? Infinity) - (b.perKm ?? Infinity));
}

// ─── Takeaways ───

/** Two groups of tanks to compare: the period and the one before, or without a period the latest and the rest. */
function sides(series, period) {
    const [now, before] = [series.tanks.filter(period.now), series.tanks.filter(period.before)];
    return period.months ? [now, before] : [series.tanks.slice(-MIN_TANKS), series.tanks.slice(0, -MIN_TANKS)];
}

function mileageTakeaway(series, period, nameOf) {
    const [now, before] = sides(series, period);
    if (now.length < MIN_TANKS || before.length < MIN_TANKS) return [];
    const name = nameOf(series.sample);
    const show = (n) => `${n.toFixed(1)} ${series.unit}`;
    const [is, was] = [mileageOf(now), mileageOf(before)];
    const change = is / was - 1;
    const why = `Compares ${now.length} measured ${series.fuel} tanks with the ${before.length} before them, as total distance ÷ total fuel. Shown from ${MIN_TANKS} tanks on each side.`;
    if (Math.abs(change) < STEADY) return [{ tone: 'info', title: `${name} is steady`, text: `${show(is)}, against ${show(was)} before.`, why }];
    if (change > 0) return [{ tone: 'good', title: `${name} goes ${percent(change)} further on its fuel`, text: `${show(is)}, up from ${show(was)}. Whatever changed, keep it.`, why }];
    return [{ tone: 'bad', title: `${name} goes ${percent(change)} less far on its fuel`, text: `${show(is)}, down from ${show(was)}. Check tyre pressure first, then air filter and service date. More city traffic or air conditioning does this too.`, why }];
}

/** What does not fit, in words. Also used while the reading is being typed. */
export function describeOdd({ tank, isHigh, usual, mileage, perKm, usualPerKm }, unit) {
    const [fuel] = unit.split('/').slice(-1);
    return `${tank.distanceDriven.toLocaleString('en-IN')} km on ${+tank.qty.toFixed(2)} ${fuel} is ${mileage.toFixed(1)} ${unit} and ${rupees(perKm, 2)} per km. Usual for this vehicle is about ${usual.toFixed(1)} ${unit} and ${rupees(usualPerKm, 2)}. `
        + (isHigh ? 'A fill may be missing from the log, the trip meter may not have been reset, or a digit is wrong.' : 'A digit may be missing, or the trip meter was reset early.');
}

/** One wrong odometer reading spoils the tank before it and the one after: ask about the first. */
function oddTakeaway(series, period, nameOf) {
    const shown = series.odd.filter(o => period.now(o.tank));
    let odd = shown.at(-1);
    if (!odd) return [];
    for (let before = odd; before; before = shown.find(o => o.closer?.id === odd.tank.id)) odd = before;
    const reading = odd.closer || odd.tank;
    return [{
        tone: 'watch', fillId: reading.id, confirmKm: odd.closer ? odd.tank.distanceDriven : undefined,
        title: `Check a ${nameOf(odd.tank)} reading`,
        text: describeOdd(odd, series.unit),
        why: `Compared with ${odd.peers} other ${series.fuel} tanks of this vehicle. Shown when a tank gives more than ${FAR_TOO_GOOD} times or less than half of the middle value, and a part-filled tank cannot explain it. What you paid still counts. Mileage and cost per km leave this tank out until you correct or confirm it.`,
    }];
}

const DRIVER_TEXT = {
    distance: (up) => (up ? 'you drove more' : 'you drove less'),
    price: (up) => (up ? 'fuel cost more' : 'fuel cost less'),
    mileage: (up) => (up ? 'mileage went down' : 'mileage went up'),
    other: () => 'different vehicles were measured',
};

/** Driving more is a choice, not a problem: only price and mileage are called good or bad. */
function costTakeaway(now, before, keyOf) {
    const drivers = costDrivers(now, before, keyOf);
    if (!drivers || Math.abs(drivers.change / drivers.was) < SPEND_CHANGE) return [];
    const isUp = drivers.change > 0;
    const [main] = Object.keys(DRIVER_TEXT).sort((a, b) => (isUp ? drivers[b] - drivers[a] : drivers[a] - drivers[b]));
    const [is, was] = [keyFigures(now).perKm, keyFigures(before).perKm];
    return [{
        tone: ['distance', 'other'].includes(main) ? 'info' : isUp ? 'bad' : 'good',
        title: `Measured driving cost ${percent(drivers.change / drivers.was)} ${isUp ? 'more' : 'less'}, mainly because ${DRIVER_TEXT[main](isUp)}`,
        text: `${rupees(drivers.is)} against ${rupees(drivers.was)}. A kilometre cost ${rupees(is, 2)}, before it was ${rupees(was, 2)}.`,
        why: 'Splits the change into distance, price per unit and mileage. Tanks without a distance are not part of it. Shown when the change is 10% or more.',
    }];
}

function unknownTakeaway(now) {
    const { unknown, finished } = keyFigures(now);
    if (!unknown) return [];
    const spent = sum(now.filter(e => e.status === 'unmeasured'), 'spent');
    return [{
        tone: 'watch', title: `${unknown} of ${finished} finished tanks ${unknown === 1 ? 'has' : 'have'} no distance`,
        text: `${rupees(spent)} is missing from mileage and cost per km. A trip meter or odometer reading at every fill keeps them complete.`,
        why: 'Counts main-fuel tanks that were followed by another fill, but without a usable reading.',
    }];
}

function vehicleTakeaways(now, keyOf, nameOf, odd) {
    const found = [...groupBy(now, keyOf)].flatMap(([, own]) => {
        const part = sum(own.filter(e => e.status === 'support'), 'spent') / sum(own, 'spent');
        return part >= LARGE_EXTRA ? [{
            tone: 'info', title: `${percent(part)} of ${nameOf(own[0])}'s money is additional fuel`,
            text: 'It counts as cost only. If that fuel also moves the vehicle, its real mileage is lower than shown.',
            why: 'Shown when additional fuel is a quarter or more of what a vehicle cost.',
        }] : [];
    });
    const known = compareVehicles(now, keyOf, odd).filter(v => v.perKm);
    if (known.length < 2) return found;
    const [low, high] = [known[0], known.at(-1)];
    return [...found, {
        tone: 'info', title: `${nameOf(low.sample)} is cheapest to run`,
        text: `${rupees(low.perKm, 2)} per km. ${nameOf(high.sample)} costs ${rupees(high.perKm, 2)}, so 100 km on it cost ${rupees((high.perKm - low.perKm) * 100)} more.`,
        why: 'Money for measured main-fuel tanks ÷ their distance, per vehicle.',
    }];
}

/**
 * Plain text only; the page escapes it. Most important first.
 * `entries`: every fill of the chosen vehicles and fuels, whatever its date.
 */
export function takeaways(entries, { keyOf, nameOf, today, months, closerOf }) {
    const period = { ...periodOfMonths(months, today), months };
    const series = mileageSeries(entries, keyOf, closerOf);
    const odd = oddTanks(entries, keyOf, closerOf);
    const [now, before] = [entries.filter(period.now), entries.filter(period.before)];
    const trusted = (list) => list.filter(e => !odd.has(e.id));
    const found = [
        ...series.flatMap(s => mileageTakeaway(s, period, nameOf)),
        ...(hasFullPeriodBefore(entries, months, today) ? costTakeaway(trusted(now), trusted(before), keyOf) : []),
        ...series.flatMap(s => oddTakeaway(s, period, nameOf)),
        ...unknownTakeaway(now),
        ...vehicleTakeaways(now, keyOf, nameOf, odd),
    ];
    return found.sort((a, b) => TONES.indexOf(a.tone) - TONES.indexOf(b.tone)).slice(0, MAX_TAKEAWAYS);
}
