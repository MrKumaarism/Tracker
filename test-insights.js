// Checks what the Insights page concludes from the fills: node --test test-insights.js
const test = require('node:test');
const assert = require('node:assert');
const load = () => import('./insights.js');

const TODAY = '2026-12-15';
let n = 0;
/** One measured ₹500 tank of 5 units, unless told otherwise. */
const tank = (date, mileage, extra = {}) => ({
    id: `f${++n}`, createdAt: n, date, vehicleType: 'Van', fuelType: 'CNG', spent: 500, qty: 5,
    status: 'completed', mileage, distanceDriven: mileage * 5, ...extra,
});
const tanks = (list, extra) => list.map((m, i) => tank(`2026-0${i + 1}-10`, m, extra));
const key = (e) => e.vehicleType;
const about = async (entries, months = 0) => (await load()).takeaways(entries, { keyOf: key, nameOf: key, today: TODAY, months });
const titles = async (...args) => (await about(...args)).map(t => `${t.tone}: ${t.title}`);

test('a mileage trend needs three tanks on both sides', async () => {
    assert.deepStrictEqual(await titles(tanks([20, 20, 15, 15, 15])), []);
    assert.deepStrictEqual(await titles(tanks([20, 20, 20, 16, 16, 16])), ['bad: Van goes 20% less far on its fuel']);
    assert.deepStrictEqual(await titles(tanks([20, 20, 20, 22, 22, 22])), ['good: Van goes 10% further on its fuel']);
    assert.deepStrictEqual(await titles(tanks([20, 21, 19, 20, 21, 20])), ['info: Van is steady']);
});

test('a chosen period is compared with the one before it, not with everything', async () => {
    const on = (dates, m) => dates.map(d => tank(d, m));
    const rows = [...on(['2026-01-05', '2026-01-15', '2026-01-25'], 40), ...on(['2026-07-05', '2026-08-05', '2026-09-05'], 20), ...on(['2026-10-05', '2026-11-05', '2026-12-05'], 20)];
    assert.deepStrictEqual(await titles(rows, 3), ['info: Van is steady']);
    assert.deepStrictEqual(await titles(rows, 1), [], 'one tank is not a trend');
});

test('a period ends on the same day as the one it is compared with', async () => {
    const { periodOfMonths } = await load();
    const { now, before } = periodOfMonths(1, TODAY);
    const dates = ['2026-10-31', '2026-11-01', '2026-11-15', '2026-11-16', '2026-12-01', '2026-12-15', '2026-12-16'].map(date => ({ date }));
    assert.deepStrictEqual(dates.filter(now).map(d => d.date), ['2026-12-01', '2026-12-15']);
    assert.deepStrictEqual(dates.filter(before).map(d => d.date), ['2026-11-01', '2026-11-15']);
    assert.deepStrictEqual([now({ date: '' }), periodOfMonths(0, TODAY).now({ date: '' })], [false, true]);
});

/** A history of ordinary tanks, then the one in question and the fill that closed it. */
const withLast = (odd, closer = {}, usual = [24, 23.5, 25, 24.2, 24.6]) => {
    const before = usual.map((m, i) => tank(`2026-0${i + 5}-10`, m, { qty: 8, spent: 700, distanceDriven: m * 8 }));
    const last = tank('2026-12-05', null, { qty: 8, spent: 700, ...odd });
    const next = tank('2026-12-12', null, { qty: 8, spent: 700, status: 'pending', distanceDriven: null, ...closer });
    return { rows: [...before, last, next], last, next, closerOf: (id) => (id === last.id ? next : null) };
};
const asked = async ({ rows, closerOf }, months = 0) => (await load()).takeaways(rows, { keyOf: key, nameOf: key, today: TODAY, months, closerOf }).filter(t => t.tone === 'watch');

test('a mistyped distance is reported with what is usual, and points at the fill it was typed on', async () => {
    const c = withLast({ distanceDriven: 19.3 });
    const [t, ...more] = await asked(c);
    assert.strictEqual(more.length, 0);
    assert.strictEqual(t.title, 'Check a Van reading');
    assert.match(t.text, /^19\.3 km on 8 kg is 2\.4 km\/kg and ₹36\.27 per km\. Usual for this vehicle is about 24\.2 km\/kg and ₹3\.62\. A digit may be missing/);
    assert.deepStrictEqual([t.fillId, t.confirmKm], [c.next.id, 19.3]);
    const missed = await asked(withLast({ distanceDriven: 392 }));
    assert.match(missed[0].text, /A fill may be missing/);
});

test('a doubtful tank keeps its cost and leaves the rates until it is confirmed', async () => {
    const { oddTanks, keyFigures, mileageSeries } = await load();
    const c = withLast({ distanceDriven: 19.3 });
    const [plain, clean] = [keyFigures(c.rows), keyFigures(c.rows, oddTanks(c.rows, key, c.closerOf))];
    assert.deepStrictEqual([clean.spent, clean.km], [plain.spent, plain.km]);
    assert.deepStrictEqual([plain.mileage[0].value.toFixed(1), clean.mileage[0].value.toFixed(1)], ['20.6', '24.3']);
    const sure = withLast({ distanceDriven: 19.3 }, { confirmedKm: 19.3 });
    assert.deepStrictEqual(await asked(sure), []);
    assert.strictEqual(mileageSeries(sure.rows, key, sure.closerOf)[0].tanks.length, 6);
    assert.strictEqual((await asked(withLast({ distanceDriven: 19.3 }, { confirmedKm: 193 }))).length, 1, 'confirmed for another distance');
});

test('ordinary differences, top-ups and short histories are not questioned', async () => {
    assert.deepStrictEqual(await asked(withLast({ distanceDriven: 8 * 14 })), [], 'a bad tank is still a tank');
    assert.deepStrictEqual(await asked(withLast({ distanceDriven: 8 * 38 })), [], 'so is a good one');
    assert.deepStrictEqual(await asked(withLast({ qty: 2, spent: 175, distanceDriven: 190 })), [], '2 kg on top of a nearly full tank');
    assert.deepStrictEqual(await asked(withLast({ distanceDriven: 40 }, { qty: 1.5 })), [], 'filled up again after a short drive');
    assert.deepStrictEqual(await asked(withLast({ distanceDriven: 19.3 }, {}, [24, 24, 24])), [], 'three tanks are too few to judge a fourth');
});

test('one wrong odometer reading is asked about once', async () => {
    const usual = withLast({ distanceDriven: 19 }).rows.slice(0, 5);
    const [a, b] = [tank('2026-11-20', null, { qty: 8, distanceDriven: 19 }), tank('2026-12-01', null, { qty: 8, distanceDriven: 370 })];
    const end = tank('2026-12-10', null, { status: 'pending', distanceDriven: null });
    const closers = { [a.id]: b, [b.id]: end };
    const list = await asked({ rows: [...usual, a, b, end], closerOf: id => closers[id] });
    assert.deepStrictEqual(list.map(t => t.fillId), [b.id]);
});

test('the reasons for a change in cost add up to the change, to the paisa', async () => {
    const { costDrivers } = await load();
    const before = [tank('2026-11-01', 20), tank('2026-11-02', 45, { vehicleType: 'Activa', fuelType: 'Petrol' })];
    const now = [tank('2026-12-01', 16, { spent: 900, qty: 8, distanceDriven: 128 }), tank('2026-12-02', 50, { vehicleType: 'Activa', fuelType: 'Petrol', spent: 300, qty: 3, distanceDriven: 150 }), tank('2026-12-03', 30, { vehicleType: 'Bike', spent: 200, qty: 2, distanceDriven: 60 })];
    const d = costDrivers(now, before, key);
    assert.deepStrictEqual([d.was, d.is, d.change, d.other], [1000, 1400, 400, 200]);
    assert.ok(Math.abs(d.distance + d.price + d.mileage + d.other - d.change) < 1e-6);
    // Only the distance doubled.
    const same = costDrivers([tank('2026-12-01', 20), tank('2026-12-02', 20)], [tank('2026-11-01', 20)], key);
    assert.deepStrictEqual([same.distance, same.price, same.mileage].map(v => Math.round(v * 1e6) / 1e6 + 0), [500, 0, 0]);
    assert.strictEqual(costDrivers(now, [], key), null);
});

test('spending more by driving more is not called bad; dearer fuel and lower mileage are', async () => {
    const first = (entries) => titles(entries, 1).then(list => list[0]);
    const old = tank('2026-11-03', 20);
    assert.match(await first([old, tank('2026-12-05', 20), tank('2026-12-09', 20)]), /^info: .*100% more, mainly because you drove more/);
    assert.match(await first([old, tank('2026-12-05', 20, { spent: 700 })]), /^bad: .*because fuel cost more/);
    assert.match(await first([old, tank('2026-12-05', 14, { spent: 700, qty: 7, distanceDriven: 98 })]), /^bad: .*because mileage went down/);
    assert.match(await first([old, tank('2026-12-05', 25, { spent: 400, qty: 4, distanceDriven: 100 })]), /^good: .*20% less, mainly because mileage went up/);
});

test('totals are not compared with a period in which logging had only just begun', async () => {
    const { hasFullPeriodBefore } = await load();
    const rows = [tank('2026-11-12', 20), tank('2026-12-05', 20), tank('2026-12-09', 20)];
    assert.deepStrictEqual(await titles(rows, 1), []);
    assert.deepStrictEqual([hasFullPeriodBefore(rows, 1, TODAY), hasFullPeriodBefore([tank('2026-11-07', 20)], 1, TODAY), hasFullPeriodBefore([tank('2026-01-07', 20)], 6, TODAY), hasFullPeriodBefore([tank('2026-01-07', 20)], 0, TODAY)], [false, true, true, false]);
});

test('unknown distances, additional fuel and the cheapest vehicle are named, each with its reason', async () => {
    const list = await about([
        tank('2026-12-01', null, { status: 'unmeasured', distanceDriven: null }), tank('2026-01-01', null, { status: 'unmeasured', distanceDriven: null }),
        tank('2026-12-02', 20), tank('2026-12-03', null, { status: 'support', fuelType: 'Petrol', spent: 1000, distanceDriven: null }),
        tank('2026-12-04', 40, { vehicleType: 'Activa', fuelType: 'Petrol' }),
    ], 1);
    assert.deepStrictEqual(list.map(t => t.title), ['1 of 3 finished tanks has no distance', "50% of Van's money is additional fuel", 'Activa is cheapest to run']);
    assert.ok(list.every(t => t.why.length > 20));
});

test('nothing is concluded from nothing', async () => {
    const { mileageSeries, sharesOf, keyFigures } = await load();
    assert.deepStrictEqual(await about([]), []);
    assert.deepStrictEqual(await about([tank('', 20), tank('2026-12-01', null, { status: 'pending', distanceDriven: null })]), []);
    assert.deepStrictEqual([mileageSeries([], key), sharesOf([], key)], [[], []]);
    const none = keyFigures([]);
    assert.deepStrictEqual([none.perKm, none.quality, none.mileage], [null, null, []]);
});

test('figures keep units apart, leave pending money out of the cost per km, and count a distance once', async () => {
    const { keyFigures, pendingTanks, compareVehicles } = await load();
    const rows = [tank('2026-12-01', 20), tank('2026-12-02', 50, { fuelType: 'Petrol' }), tank('2026-12-03', null, { status: 'pending', distanceDriven: null }), tank('2026-12-04', null, { status: 'support', distanceDriven: null, fuelType: 'Petrol' })];
    const f = keyFigures(rows);
    assert.deepStrictEqual([f.spent, f.km, f.perKm.toFixed(4), f.quality], [2000, 350, (1000 / 350).toFixed(4), 1]);
    assert.deepStrictEqual(f.mileage.map(m => [m.unit, m.value]), [['km/kg', 20], ['km/L', 50]]);
    assert.deepStrictEqual(pendingTanks(rows, key).map(p => p.km), [100]);
    assert.strictEqual(compareVehicles(rows, key).length, 1);
});

test('a rate is compared only for one vehicle on one fuel, and without tanks that look wrong', async () => {
    const { isOneSeries, keyFigures, oddTanks } = await load();
    const [van, activa] = [(d) => tank(d, 20), (d) => tank(d, 50, { vehicleType: 'Activa', fuelType: 'Petrol' })];
    assert.strictEqual(isOneSeries([van('2026-12-01')], [van('2026-11-01')], key), true);
    assert.strictEqual(isOneSeries([van('2026-12-01'), activa('2026-12-01')], [van('2026-11-01')], key), false);
    assert.strictEqual(isOneSeries([van('2026-12-01'), activa('2026-12-01')], [van('2026-11-01')], key, 'CNG'), true);
    assert.strictEqual(isOneSeries([activa('2026-12-01')], [van('2026-11-01')], key), false);
    const rows = tanks([20, 20, 20, 20, 41]);
    const f = keyFigures(rows, oddTanks(rows, key));
    assert.deepStrictEqual([f.mileage[0].value, f.perKm, f.km], [20, 5, 605]);
});

test('the timeline keeps empty months and turns into years when it gets long', async () => {
    const { timeline, sharesOf, shiftMonth } = await load();
    const rows = [tank('2026-10-10', 20), tank('2026-12-01', 50), tank('2026-12-02', 45, { vehicleType: 'Activa', spent: 1000 })];
    assert.deepStrictEqual(timeline(rows, TODAY, 3).map(b => [b.at, b.fills.length]), [['2026-10', 1], ['2026-11', 0], ['2026-12', 2]]);
    assert.deepStrictEqual(timeline(rows, TODAY, 0).map(b => b.at), ['2026-10', '2026-11', '2026-12']);
    assert.deepStrictEqual(timeline([...rows, tank('2024-03-01', 20)], TODAY, 0).map(b => [b.at, b.fills.length]), [['2024', 1], ['2025', 0], ['2026', 3]]);
    assert.deepStrictEqual(sharesOf(rows, key).map(s => [s.key, s.value, s.share]), [['Van', 1000, 0.5], ['Activa', 1000, 0.5]]);
    assert.deepStrictEqual([shiftMonth('2026-01', -1), shiftMonth('2026-12', 1), shiftMonth('2026-12', -12)], ['2025-12', '2027-01', '2025-12']);
});
