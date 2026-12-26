// Checks Start Fresh and per-period figures: node --test test-tracking-periods.js
const test = require('node:test');
const assert = require('node:assert');
const load = async () => ({ ...await import('./fuel-cycles.js'), ...await import('./vehicles.js'), ...await import('./tracking-periods.js') });

const van = { id: 'v1', recordName: 'Van', name: 'Van', type: 'Car', initialOdometer: 0, primaryFuel: 'CNG', additionalFuels: ['Petrol'], distanceMode: 'odometer' };
const oldVan = { id: 'Car', name: 'Car', type: 'Car', initialOdometer: 0, fuelTypes: ['CNG'] };
const oldFill = (n, km) => ({ id: `o${n}`, vehicleType: 'Car', fuelType: 'CNG', km, tripEntered: km, price: 100, spent: 500, qty: 5, date: `2026-09-0${n}`, createdAt: n, updatedAt: n });
const show = (entries) => entries.map(e => [e.status, e.distanceDriven]);

async function maker(vehicle) {
    const { logFor } = await load();
    let n = 0;
    return (date, mode, reading, extra = {}, fuelType = 'CNG', role = 'primary') => ({
        id: `n${++n}`, date, createdAt: 1000 + n, updatedAt: 1000 + n, price: 100, spent: 500, qty: 5,
        ...logFor(vehicle, { fuelType, role, mode, reading }), ...extra,
    });
}
const fresh = (start, extra) => ({ start, mode: 'odometer', baseline: null, primaryFuel: 'CNG', additionalFuels: [], ...extra });

test('starting fresh leaves earlier results alone and connects nothing across', async () => {
    const { linkFills, startFresh, periodFor } = await load();
    const fill = await maker(van);
    const before = [fill('2026-10-01', 'odometer', 1000), fill('2026-10-10', 'odometer', 1200)];
    const now = startFresh(van, fresh('2027-01-01', { baseline: 5000 }), 'a1');
    const alone = linkFills(before, [now]).entries;
    assert.deepStrictEqual(show(alone), [['completed', 200], ['unmeasured', null]], 'the open cycle keeps its cost only');

    const period = periodFor(now, before, '2027-01-05');
    const rows = [...before, fill('2027-01-05', 'odometer', 5100, { period }), fill('2027-01-09', 'odometer', 5250, { period })];
    const { entries } = linkFills(rows, [now]);
    assert.deepStrictEqual(entries.slice(0, 2), alone);
    assert.deepStrictEqual(show(entries).slice(2), [['completed', 150], ['pending', null]]);
    // A device that never heard of the new period still reads it from the fills.
    assert.deepStrictEqual(linkFills(rows, [van]).entries, entries);
});

test('starting fresh works the same for a history from older versions', async () => {
    const { linkFills, startFresh, withoutPeriod } = await load();
    const rows = [oldFill(1, 0), oldFill(2, 140), oldFill(3, 150)];
    const alone = linkFills(rows, [oldVan]).entries;
    const now = startFresh(oldVan, fresh('2027-01-01', { mode: 'trip' }), 'a1');
    const { entries } = linkFills(rows, [now]);
    assert.deepStrictEqual(entries.slice(0, 2), alone.slice(0, 2));
    assert.strictEqual(entries[2].status, 'unmeasured');
    assert.deepStrictEqual(linkFills(entries, [withoutPeriod(now, now.periods[0].id)]).entries, alone, 'undoing it brings the open cycle back');
});

test('a fill goes into the period of its date, also when an older version logs it', async () => {
    const { resolvePeriods, startFresh, periodFor } = await load();
    const fill = await maker(van);
    const one = startFresh(van, fresh('2027-01-01'), 'a1');
    const two = startFresh(one, fresh('2027-01-01'), 'b2');
    const first = one.periods[0].id, second = two.periods[1].id;
    assert.strictEqual(periodFor(one, [], '2026-12-31'), undefined);
    assert.strictEqual(periodFor(one, [], '2027-01-01'), first);
    assert.strictEqual(periodFor(two, [], '2027-03-01'), second, 'the later of two on one day');
    const rows = [fill('2026-12-01', 'trip', 1), fill('2027-01-02', 'trip', 1, { period: first }), fill('2027-01-04', 'trip', 1), fill('2026-12-20', 'trip', 1)];
    assert.deepStrictEqual([...resolvePeriods(rows).entries()].sort().map(([, p]) => p), [null, first, first, null]);
    assert.deepStrictEqual([...resolvePeriods([{ ...rows[0], period: { bad: 1 } }]).values()], [null]);
});

test('figures are per period and per fuel, and units are never mixed', async () => {
    const { linkFills, startFresh, periodSummaries } = await load();
    const now = startFresh(van, fresh('2027-01-01', { baseline: 5000 }), 'a1');
    const period = now.periods[0].id;
    const fill = await maker(now);
    const rows = [
        fill('2026-10-01', 'odometer', 1000), fill('2026-10-02', 'unknown', null, { spent: 300 }, 'Petrol', 'additional'), fill('2026-10-10', 'odometer', 1200),
        fill('2027-01-05', 'odometer', 5100, { period }), fill('2027-01-09', 'odometer', 5250, { period }), fill('2027-01-20', 'odometer', 5400, { period }, 'Petrol'),
        fill('2027-01-25', 'odometer', 5500, { period }, 'Petrol'),
    ];
    const { entries, periodOf } = linkFills(rows, [now]);
    const [current, past] = periodSummaries(now, entries, periodOf);
    assert.deepStrictEqual([current.isCurrent, current.start, current.end, current.baseline, current.km, current.count], [true, '2027-01-01', null, 5000, 400, 4]);
    assert.deepStrictEqual(current.fuels.map(f => [f.fuel, f.mileage]), [['CNG', 30], ['Petrol', 20]]);
    assert.deepStrictEqual([past.isCurrent, past.start, past.end, past.km, past.spent, past.unmeasuredSpent], [false, '2026-10-01', '2027-01-01', 200, 1300, 500]);
    assert.strictEqual(past.cost.extraSpent, 300);
    assert.strictEqual(past.cost.combinedPerKm, 4);
});

test('a new vehicle has one empty current period', async () => {
    const { periodSummaries, earliestStart } = await load();
    const [only, ...rest] = periodSummaries(van, [], new Map());
    assert.deepStrictEqual([only.isCurrent, only.count, only.cost, rest.length], [true, 0, null, 0]);
    assert.strictEqual(earliestStart([]), '');
});

test('the reading a new period starts from is what new readings are checked against', async () => {
    const { startFresh, previewFill } = await load();
    const now = startFresh({ ...van, initialOdometer: 90000 }, fresh('2027-01-01', { baseline: 50 }), 'a1');
    const fill = await maker(now);
    const period = now.periods[0].id;
    assert.deepStrictEqual(previewFill([], fill('2027-01-02', 'odometer', 60, { period }), [now]).warnings, []);
    assert.deepStrictEqual(previewFill([], fill('2027-01-02', 'odometer', 40, { period }), [now]).warnings, ['below-start']);
});

test('an unknown starting odometer is not zero, and each period has its own', async () => {
    const { baselineOf, startFresh } = await load();
    assert.strictEqual(baselineOf({ ...van, initialOdometer: 0 }), 0, 'typed for a new vehicle');
    assert.strictEqual(baselineOf({ ...van, initialOdometer: null }), null);
    assert.strictEqual(baselineOf(oldVan), null, 'older versions stored 0 when nothing was entered');
    assert.strictEqual(baselineOf({ ...oldVan, changedAt: { initialOdometer: 5 } }), 0, 'unless somebody chose 0 since');
    const later = startFresh({ ...van, initialOdometer: 900 }, fresh('2027-01-01'), 'a1');
    assert.strictEqual(baselineOf(later, '2027-01-01~a1'), null, 'never borrowed from an earlier period');
    assert.strictEqual(baselineOf(later), 900);
});

test('where tracking starts can be corrected for the current period only', async () => {
    const { withTrackingStart, trackingStart, startFresh } = await load();
    const first = withTrackingStart(van, [], { start: '2026-09-01', baseline: 12000 });
    assert.deepStrictEqual([first.trackingStart, first.initialOdometer], ['2026-09-01', 12000]);
    assert.deepStrictEqual(trackingStart(first, []), { start: '2026-09-01', baseline: 12000, isFixed: false });
    const later = startFresh(first, fresh('2027-01-01', { baseline: 13000 }), 'a1');
    const fixed = withTrackingStart(later, [], { start: '2020-01-01', baseline: 13500 });
    assert.deepStrictEqual([fixed.initialOdometer, fixed.trackingStart], [12000, '2026-09-01'], 'the earlier period stays');
    assert.deepStrictEqual(trackingStart(fixed, []), { start: '2027-01-01', baseline: 13500, isFixed: true });
});

test('distance driven since tracking began comes from typed odometer readings only', async () => {
    const { linkFills, periodSummaries } = await load();
    const fill = await maker(van);
    const total = (baseline, rows) => {
        const vehicle = { ...van, initialOdometer: baseline };
        const { entries, periodOf } = linkFills(rows, [vehicle]);
        const [now] = periodSummaries(vehicle, entries, periodOf);
        return [now.driven, now.km, now.cost?.perKm ?? null];
    };
    const rows = [fill('2026-10-01', 'odometer', 1300), fill('2026-10-10', 'odometer', 1500)];
    assert.deepStrictEqual(total(1000, rows), [500, 200, 2.5], 'the 300 km before the first fill get no fuel or cost');
    assert.strictEqual(total(1000, rows.slice(0, 1))[0], 300);
    assert.strictEqual(total(null, rows)[0], null, 'nothing is made up without a start');
    assert.strictEqual(total(2000, rows)[0], null, 'nor when the start does not fit');
    assert.strictEqual(total(1000, [...rows, fill('2026-10-20', 'odometer', 40)])[0], null, 'nor when the meter was replaced');
    assert.strictEqual(total(1000, [fill('2026-10-01', 'trip', null), fill('2026-10-10', 'trip', 200)])[0], null, 'trip readings are not an odometer');
});

test('a tracking start never moves fills or their results', async () => {
    const { linkFills, withTrackingStart, periodFor, periodSummaries } = await load();
    const fill = await maker(van);
    const rows = [fill('2026-10-01', 'odometer', 1300), fill('2026-10-10', 'odometer', 1500)];
    const set = withTrackingStart(van, rows, { start: '2026-09-15', baseline: 1000 });
    assert.deepStrictEqual(linkFills(rows, [set]).entries, linkFills(rows, [van]).entries);
    assert.ok(!periodFor(set, rows, '2026-10-20'), 'fills of the first period still carry no period');
    assert.strictEqual(periodSummaries(set, rows, new Map())[0].start, '2026-09-15');
    assert.strictEqual(periodSummaries({ ...set, trackingStart: '2026-12-01' }, rows, new Map())[0].start, '2026-10-01', 'never later than a fill in it');
});
