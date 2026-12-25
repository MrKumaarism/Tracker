// Checks how fills with an explicit reading are linked: node --test test-fuel-cycles.js
const test = require('node:test');
const assert = require('node:assert');
const load = async () => ({ ...await import('./fuel-cycles.js'), ...await import('./vehicles.js') });

const cng = { id: 'v1', recordName: 'Van', name: 'Van', type: 'Car', initialOdometer: 0, primaryFuel: 'CNG', additionalFuel: 'Petrol' };
const old = { id: 'Activa', name: 'Activa', type: 'Scooty', initialOdometer: 5000, fuelTypes: ['Petrol'] };

/** fill(day, mode, reading): one main-fuel purchase of ₹500 for 5 units. */
async function maker(vehicle = cng, fuelType = 'CNG') {
    const { logFor } = await load();
    let n = 0;
    return (day, mode, reading = null, extra = {}) => ({
        id: `n${++n}`, date: `2026-10-${String(day).padStart(2, '0')}`, createdAt: 1000 + n, updatedAt: 1000 + n,
        price: 100, spent: 500, qty: 5, unit: 'km/kg',
        ...logFor(vehicle, { fuelType, role: 'primary', mode, reading, ...extra }), ...extra.plain,
    });
}
const oldFill = (n, km, isOdometer) => ({
    id: `o${n}`, vehicleType: 'Activa', fuelType: 'Petrol', km, tripEntered: km, ...(isOdometer && { odometer: km }),
    price: 100, spent: 500, qty: 5, date: `2026-09-0${n}`, createdAt: n, updatedAt: n,
});
const show = (entries) => entries.map(e => [e.status, e.distanceDriven]);

test('trip meter and odometer give the same result for the same journey', async () => {
    const { linkFills } = await load();
    const fill = await maker();
    const trip = linkFills([fill(1, 'trip'), fill(10, 'trip', 140), fill(15, 'trip', 90.5)], [cng]).entries;
    const odo = linkFills([fill(1, 'odometer', 68450), fill(10, 'odometer', 68590), fill(15, 'odometer', 68680.5)], [cng]).entries;
    assert.deepStrictEqual(show(trip), [['completed', 140], ['completed', 90.5], ['pending', null]]);
    assert.deepStrictEqual(show(odo), show(trip));
    assert.strictEqual(linkFills([fill(1, 'trip', null, { plain: { spent: 700 } }), fill(10, 'trip', 140)], [cng]).entries[0].costPerKm, 5);
});

test('the size of a number never decides what it means', async () => {
    const { linkFills } = await load();
    const fill = await maker();
    assert.deepStrictEqual(show(linkFills([fill(1, 'trip'), fill(2, 'trip', 1240), fill(3, 'trip', 620)], [cng]).entries),
        [['completed', 1240], ['completed', 620], ['pending', null]]);
    assert.deepStrictEqual(show(linkFills([fill(1, 'odometer', 0), fill(2, 'odometer', 90)], [cng]).entries),
        [['completed', 90], ['pending', null]]);
});

test('kilometres driven before the first purchase are never credited to it', async () => {
    const { linkFills } = await load();
    const used = { ...cng, initialOdometer: 68000 };
    const fill = await maker(used);
    const { entries } = linkFills([fill(1, 'odometer', 68450), fill(2, 'odometer', 68640)], [used]);
    assert.deepStrictEqual(show(entries), [['completed', 190], ['pending', null]]);
});

test('unknown, lower or unmatched readings leave the distance unknown and start again', async () => {
    const { linkFills } = await load();
    const fill = await maker();
    const run = (...fills) => show(linkFills(fills, [cng]).entries);
    assert.deepStrictEqual(run(fill(1, 'trip'), fill(2, 'unknown'), fill(3, 'trip', 100)), [['unmeasured', null], ['completed', 100], ['pending', null]]);
    assert.deepStrictEqual(run(fill(1, 'odometer', 90000), fill(2, 'odometer', 40), fill(3, 'odometer', 200)), [['unmeasured', null], ['completed', 160], ['pending', null]]);
    assert.deepStrictEqual(run(fill(1, 'trip'), fill(2, 'odometer', 5000), fill(3, 'odometer', 5100)), [['unmeasured', null], ['completed', 100], ['pending', null]]);
});

test('switching methods keeps measuring when an odometer reading is known', async () => {
    const { linkFills } = await load();
    const fill = await maker();
    assert.deepStrictEqual(show(linkFills([fill(1, 'odometer', 5000), fill(2, 'trip', 200), fill(3, 'odometer', 5400)], [cng]).entries),
        [['completed', 200], ['completed', 200], ['pending', null]]);
});

test('zero is a distance, not a missing one, and never divides', async () => {
    const { linkFills } = await load();
    const fill = await maker();
    const [first] = linkFills([fill(1, 'odometer', 10), fill(1, 'odometer', 10)], [cng]).entries;
    assert.deepStrictEqual([first.status, first.distanceDriven, first.mileage, first.costPerKm], ['completed', 0, null, null]);
});

test('an additional fuel never ends a cycle or takes a distance', async () => {
    const { linkFills, runningCost } = await load();
    const fill = await maker();
    const petrol = (day, spent) => fill(day, 'unknown', null, { fuelType: 'Petrol', role: 'additional', plain: { spent } });
    const rows = [
        petrol(1, 99), fill(2, 'trip', null, { plain: { spent: 700 } }), petrol(2, 300),
        fill(10, 'trip', 140, { plain: { spent: 700 } }), fill(15, 'trip', 140, { plain: { spent: 700 } }),
        fill(20, 'trip', 140, { plain: { spent: 700 } }), petrol(21, 200),
    ];
    const { entries } = linkFills(rows, [cng]);
    assert.deepStrictEqual(entries.map(e => e.status), ['support', 'completed', 'support', 'completed', 'completed', 'pending', 'support']);
    const cost = runningCost(entries);
    assert.deepStrictEqual([cost.km, cost.spent, cost.extraSpent, cost.perKm], [420, 2100, 300, 5]);
    assert.strictEqual(cost.combinedPerKm.toFixed(2), '5.71');
    assert.strictEqual(runningCost(entries.slice(5)), null);
});

test('changing the main fuel ends the open cycle once, whatever fuel it was', async () => {
    const { linkFills } = await load();
    const fill = await maker();
    const { entries } = linkFills([fill(1, 'trip'), fill(5, 'trip', 100, { fuelType: 'Petrol' }), fill(9, 'trip', 80, { fuelType: 'Petrol' })], [cng]);
    assert.deepStrictEqual(show(entries), [['completed', 100], ['completed', 80], ['pending', null]]);
});

test('two vehicles with the same name stay apart, and a rename changes nothing', async () => {
    const { linkFills } = await load();
    const twin = { ...cng, id: 'v2', recordName: 'Van (2)' };
    const a = await maker(cng), b = await maker(twin);
    const rows = [a(1, 'trip'), { ...b(2, 'trip'), id: 'b1' }, a(3, 'trip', 50), { ...b(4, 'trip', 70), id: 'b2' }];
    const expected = [['completed', 50], ['completed', 70], ['pending', null], ['pending', null]];
    assert.deepStrictEqual(show(linkFills(rows, [cng, twin]).entries), expected);
    assert.deepStrictEqual(show(linkFills(rows, [{ ...cng, name: 'Blue' }, twin]).entries), expected);
});

// ─── Where old and new fills meet ───

test('new fills continue an old history without changing it', async () => {
    const { linkFills } = await load();
    const history = [oldFill(1, 5000, true), oldFill(2, 5132, true), oldFill(3, 5300, true)];
    const alone = linkFills(history, [old]).entries;
    const fill = await maker(old, 'Petrol');
    for (const next of [fill(1, 'odometer', 5450), fill(1, 'trip', 150)]) {
        const { entries } = linkFills([...history, next], [old]);
        assert.deepStrictEqual(entries.slice(0, 2), alone.slice(0, 2));
        assert.deepStrictEqual(show(entries).slice(2), [['completed', 150], ['pending', null]]);
    }
    const trips = [oldFill(1, 0), oldFill(2, 140)];
    const start0 = { ...old, initialOdometer: 0 };
    assert.deepStrictEqual(show(linkFills([...trips, fill(1, 'trip', 90)], [start0]).entries), [['completed', 140], ['completed', 90], ['pending', null]]);
    assert.deepStrictEqual(show(linkFills([...trips, fill(1, 'odometer', 9000)], [start0]).entries), [['completed', 140], ['unmeasured', null], ['pending', null]]);
});

test('a short trip that an older version stored as an odometer reading is not trusted as one', async () => {
    const { previewFill, linkFills } = await load();
    const start0 = { ...old, initialOdometer: 0 };
    const fill = await maker(start0, 'Petrol');
    const trips = [oldFill(1, 140), oldFill(2, 150, true)];
    const preview = previewFill(trips, fill(1, 'odometer', 45000), [start0]);
    assert.deepStrictEqual([preview.closed.status, preview.before, preview.warnings], ['unmeasured', undefined, []]);
    const late = { ...oldFill(1, 150, true), id: 'late', date: '2026-10-20' };
    assert.deepStrictEqual(show(linkFills([fill(1, 'trip'), late], [start0]).entries), [['completed', 150], ['pending', null]]);
});

test('a fill added by an older version on another device still links', async () => {
    const { linkFills } = await load();
    const fill = await maker(old, 'Petrol');
    const later = (km, extra) => ({ ...oldFill(1, km), id: 'late', date: '2026-10-20', ...extra });
    assert.deepStrictEqual(show(linkFills([fill(1, 'trip'), later(120)], [old]).entries), [['completed', 120], ['pending', null]]);
    assert.deepStrictEqual(show(linkFills([fill(1, 'odometer', 6000), later(6120, { odometer: 6120 })], [old]).entries), [['completed', 120], ['pending', null]]);
    assert.deepStrictEqual(show(linkFills([fill(1, 'trip'), later(0, { fuelType: 'CNG' })], [old]).entries), [['pending', null], ['support', null]]);
});

test('an edit made by an older version is respected', async () => {
    const { linkFills, readLog, vehicleKey } = await load();
    const fill = await maker();
    const edited = { ...fill(2, 'trip', 140), km: 150, tripEntered: 150 };
    assert.deepStrictEqual(show(linkFills([fill(1, 'trip'), edited], [cng]).entries), [['completed', 150], ['pending', null]]);
    const moved = { ...fill(2, 'trip', 140), vehicleType: 'Activa' };
    assert.strictEqual(readLog(moved), null);
    assert.strictEqual(vehicleKey(moved, [cng, old]), 'Activa');
});

test('a damaged log falls back to the plain fields', async () => {
    const { readLog } = await load();
    const good = (await maker())(1, 'trip', 5);
    for (const bad of [{ mode: 'x' }, { reading: '5' }, { reading: -1 }, { vehicleId: '' }, { role: null }, { v: 9 }]) {
        assert.strictEqual(readLog({ ...good, log: { ...good.log, ...bad } }), null, JSON.stringify(bad));
    }
});

// ─── Before saving ───

test('the preview matches what saving does, and flags what to confirm', async () => {
    const { previewFill } = await load();
    const used = { ...cng, initialOdometer: 4000 };
    const fill = await maker(used);
    const rows = [fill(1, 'odometer', 5000), fill(20, 'odometer', 5600)];
    const check = (mode, reading, day = 10) => { const p = previewFill(rows, fill(day, mode, reading), [used]); return [p.closed?.distanceDriven ?? null, p.warnings]; };
    assert.deepStrictEqual(check('odometer', 5200), [200, []]);
    assert.deepStrictEqual(check('odometer', 4900), [null, ['lower']]);
    assert.deepStrictEqual(check('odometer', 5700), [700, ['above-next']]);
    assert.deepStrictEqual(check('odometer', 7600, 25), [2000, ['large']]);
    assert.deepStrictEqual(check('trip', 0), [0, ['zero']]);
    assert.deepStrictEqual(check('unknown', null), [null, []]);
    assert.deepStrictEqual(previewFill([], fill(1, 'odometer', 100), [used]).warnings, ['below-start']);
});

test('a missed fill keeps the reading but not a distance that spans two purchases', async () => {
    const { linkFills } = await load();
    const fill = await maker();
    const missed = { plain: { missedBefore: true } };
    assert.deepStrictEqual(show(linkFills([fill(1, 'odometer', 1000), fill(9, 'odometer', 1600, missed), fill(12, 'odometer', 1750)], [cng]).entries),
        [['unmeasured', null], ['completed', 150], ['pending', null]]);
    assert.deepStrictEqual(show(linkFills([fill(1, 'trip'), fill(9, 'trip', 200, missed), fill(12, 'trip', 90)], [cng]).entries),
        [['unmeasured', null], ['completed', 90], ['pending', null]]);
});

test('typing the last three digits gives the full odometer reading', async () => {
    const { expandOdometer, odometerPrefix } = await load();
    const read = (text, before, longest) => { const r = expandOdometer(text, before, longest); return [r.reading, r.status]; };
    assert.strictEqual(odometerPrefix(52340), '52');
    assert.deepStrictEqual([odometerPrefix(940), odometerPrefix(undefined), odometerPrefix(1000), odometerPrefix(123456.7)], ['', '', '1', '123']);
    assert.deepStrictEqual(read('615', 52340), [52615, 'suffix']);
    assert.deepStrictEqual(read('615.5', 52340), [52615.5, 'suffix']);
    assert.deepStrictEqual(read('340', 52340), [52340, 'suffix']);
    assert.deepStrictEqual(read('050', 68950), [69050, 'crossing']);
    assert.deepStrictEqual(read('120', 99850), [100120, 'crossing']);
    assert.deepStrictEqual(read('615', 52340, 1300), [52615, 'ambiguous']);
    assert.deepStrictEqual(read('52615', 52340), [52615, 'full']);
    assert.deepStrictEqual(read('41000', 52340), [41000, 'full'], 'a lower full reading is left to the usual warning');
    assert.deepStrictEqual(read('90', 940), [90, 'full']);
    for (const [text, status] of [['', 'empty'], ['6', 'incomplete'], ['61', 'incomplete'], ['-5', 'empty'], ['x', 'empty']]) {
        assert.deepStrictEqual(read(text, 52340), [null, status], text);
    }
});
