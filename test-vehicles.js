// Checks vehicle identity and setup: node --test test-vehicles.js
const test = require('node:test');
const assert = require('node:assert');
const load = async () => ({ ...await import('./fuel-cycles.js'), ...await import('./vehicles.js') });

const input = (extra) => ({ name: '', type: 'Car', condition: 'new', initialOdometer: 0, primaryFuel: 'CNG', additionalFuels: [], distanceMode: null, ...extra });
const oldRow = (vehicleType, fuelType = 'Petrol', extra) => ({ id: vehicleType + fuelType, vehicleType, fuelType, km: 0, spent: 1, price: 1, date: '2026-09-01', createdAt: 1, ...extra });

test('someone new starts with no vehicles', async () => {
    const { vehicleList } = await load();
    assert.deepStrictEqual(vehicleList(null, []), []);
});

test('someone upgrading keeps the vehicles they had, saved or not', async () => {
    const { vehicleList, readSaved } = await load();
    assert.deepStrictEqual(vehicleList(null, [oldRow('Car')]).map(v => v.id), ['Car', 'Bike', 'Scooty']);
    assert.deepStrictEqual(vehicleList(null, [oldRow('Activa')]).map(v => v.id), ['Car', 'Bike', 'Scooty', 'Activa']);
    const saved = readSaved([{ id: 'Activa', name: 'Activa', type: 'Scooty', initialOdometer: 5 }]);
    assert.deepStrictEqual(vehicleList(saved, [oldRow('Bike')]), saved);
    assert.deepStrictEqual(vehicleList([], [oldRow('Bike')]), [], 'an emptied list does not bring the examples back');
    assert.strictEqual(readSaved([{ name: 'Scooty', type: 'Scooty', initialOdometer: 0 }])[0].initialOdometer, 11768);
});

test('a new vehicle called Scooty gets no made-up reading', async () => {
    const { createVehicle, readSaved } = await load();
    assert.strictEqual(readSaved([createVehicle(input({ name: 'Scooty', type: 'Scooty' }), [], [], 'v1')])[0].initialOdometer, 0);
});

test('a new vehicle never takes over the fills of an old one with the same name', async () => {
    const { createVehicle, vehicleKey } = await load();
    const rows = [oldRow('Bike')];
    const bike = createVehicle(input({ name: 'Bike', type: 'Bike' }), [], rows, 'v1');
    assert.deepStrictEqual([bike.name, bike.recordName], ['Bike', 'Bike (2)']);
    assert.strictEqual(vehicleKey(rows[0], [bike]), 'Bike');
});

test('names are optional and may repeat', async () => {
    const { createVehicle } = await load();
    const first = createVehicle(input(), [], [], 'v1');
    const second = createVehicle(input(), [first], [], 'v2');
    assert.deepStrictEqual([first.name, second.name], ['My Car', 'My Car (2)']);
    const twin = createVehicle(input({ name: 'My Car' }), [first], [], 'v3');
    assert.strictEqual(twin.name, 'My Car');
    assert.notStrictEqual(twin.recordName, first.recordName);
});

test('renaming or correcting an old vehicle leaves its old fills alone', async () => {
    const { updateVehicle, linkFills, vehicleKey } = await load();
    const before = { id: 'Activa', name: 'Activa', type: 'Scooty', initialOdometer: 5000, fuelTypes: ['Petrol'] };
    const rows = [oldRow('Activa', 'Petrol', { id: 'a', km: 5000 }), oldRow('Activa', 'Petrol', { id: 'b', km: 5200, date: '2026-09-02' })];
    const after = updateVehicle(before, input({ name: 'Blue', type: 'Scooty', primaryFuel: 'Petrol', initialOdometer: 100 }));
    assert.strictEqual(vehicleKey(rows[0], [after]), 'Activa');
    assert.deepStrictEqual(linkFills(rows, [after]).entries, linkFills(rows, [before]).entries);
    assert.strictEqual(updateVehicle(after, input({ initialOdometer: 7 })).legacyOdometer, 5000);
});

test('the main fuel is asked for only when the history leaves doubt', async () => {
    const { fuelSetup } = await load();
    const car = { id: 'Car', fuelTypes: ['CNG', 'Petrol'] };
    const pick = ({ primary, additionals }) => [primary, additionals.join()];
    assert.deepStrictEqual(pick(fuelSetup(car, [])), [null, '']);
    assert.deepStrictEqual(pick(fuelSetup(car, [{ fuelType: 'CNG', status: 'pending' }, { fuelType: 'Petrol', status: 'support' }])), ['CNG', 'Petrol']);
    assert.deepStrictEqual(pick(fuelSetup(car, [{ fuelType: 'CNG', status: 'pending' }, { fuelType: 'Petrol', status: 'pending' }])), [null, '']);
    assert.deepStrictEqual(pick(fuelSetup({ id: 'B', fuelTypes: ['Petrol'] }, [])), ['Petrol', '']);
    assert.deepStrictEqual(pick(fuelSetup({ ...car, primaryFuel: 'Diesel', additionalFuel: null }, [])), ['Diesel', '']);
    assert.deepStrictEqual(pick(fuelSetup({ ...car, primaryFuel: 'CNG', additionalFuel: 'Petrol' }, [])), ['CNG', 'Petrol'], 'saved by the previous version');
    assert.deepStrictEqual(pick(fuelSetup({ ...car, primaryFuel: 'CNG', additionalFuels: ['Petrol', 'LPG'] }, [])), ['CNG', 'Petrol,LPG']);
});

test('a vehicle set up on another device is rebuilt from its fills', async () => {
    const { createVehicle, logFor, vehicleList } = await load();
    const van = createVehicle(input({ name: 'Van', additionalFuels: ['Petrol'], distanceMode: 'odometer' }), [], [], 'v1');
    const row = (n, log) => ({ id: `r${n}`, date: `2026-10-0${n}`, createdAt: n, spent: 1, price: 1, ...logFor(van, log) });
    const rows = [row(1, { fuelType: 'CNG', role: 'primary', mode: 'odometer', reading: 10 }), row(2, { fuelType: 'Petrol', role: 'additional', mode: 'unknown', reading: null })];
    const [built, ...rest] = vehicleList(null, rows);
    assert.strictEqual(rest.length, 0);
    for (const key of ['id', 'recordName', 'name', 'type', 'primaryFuel', 'additionalFuel', 'additionalFuels', 'distanceMode']) assert.deepStrictEqual(built[key], van[key], key);
    assert.strictEqual(built.initialOdometer, undefined, 'a starting reading is not made up');
    assert.deepStrictEqual(vehicleList(null, rows, ['v1']), []);
});

test('the name of a vehicle deleted for good is not reused for matching fills', async () => {
    const { createVehicle } = await load();
    const car = createVehicle(input({ name: 'Activa' }), [], [], 'v1', [{ id: 'Activa', at: 1 }]);
    assert.deepStrictEqual([car.name, car.recordName], ['Activa', 'Activa (2)']);
});

// ─── Several devices ───

test('the later edit of each vehicle wins, whichever device it was made on', async () => {
    const { mergeVehicles } = await load();
    const v = (id, updatedAt, name = id) => ({ id, name, updatedAt });
    const here = { list: [v('a', 5, 'new'), v('b', 1, 'old'), v('mine', 1)] };
    const there = { list: [v('a', 2, 'stale'), v('theirs', 1)], archived: [v('b', 9, 'sold')] };
    for (const merged of [mergeVehicles(here, there), mergeVehicles(there, here)]) {
        assert.deepStrictEqual(merged.list.map(x => x.name).sort(), ['mine', 'new', 'theirs']);
        assert.deepStrictEqual(merged.archived.map(x => x.name), ['sold']);
    }
});

test('a deleted vehicle stays deleted through later edits, until it is restored', async () => {
    const { mergeVehicles } = await load();
    const gone = { deleted: [{ id: 'a', at: 10 }] };
    const count = (m) => [m.list.length, m.deleted.length];
    for (const [other, expected] of [[{ id: 'a', name: 'a', updatedAt: 99 }, [0, 1]], [{ id: 'a', name: 'a', updatedAt: 99, restoredAt: 98 }, [1, 0]]]) {
        assert.deepStrictEqual(count(mergeVehicles(gone, { list: [other] })), expected);
        assert.deepStrictEqual(count(mergeVehicles({ list: [other] }, gone)), expected);
    }
});

test('field order does not count as a change', async () => {
    const { isSameSettings } = await load();
    assert.ok(isSameSettings({ list: [{ id: 'a', x: { p: 1, q: 2 }, y: undefined }] }, { list: [{ x: { q: 2, p: 1 }, id: 'a' }], archived: [] }));
    assert.ok(!isSameSettings({ list: [{ id: 'a' }] }, { archived: [{ id: 'a' }] }));
});

// ─── Changing the type ───

test('changing the type changes the type and its icon, and nothing else', async () => {
    const { createVehicle, updateVehicle, VEHICLE_TYPES } = await load();
    const full = { ...createVehicle(input({ name: 'Van', additionalFuels: ['Petrol'], distanceMode: 'trip', initialOdometer: 700, cities: { CNG: 'noida' }, prices: { CNG: 90 } }), [], [], 'v1'), periods: [{ id: '2027-01-01~a' }], updatedAt: 5 };
    const unset = { id: 'Swift', name: 'Swift', type: 'Car', initialOdometer: 0, fuelTypes: ['CNG', 'Petrol'], emoji: '🚗' };
    for (const before of [full, unset]) {
        for (const type of ['Bike', 'Scooty', 'Other', 'Car']) {
            const { type: newType, emoji, legacyOdometer, legacyType, ...after } = updateVehicle(before, { type });
            const { type: _, emoji: __, ...rest } = before;
            assert.deepStrictEqual([newType, emoji], [type, VEHICLE_TYPES[type]]);
            assert.deepStrictEqual(after, rest);
        }
    }
});

test('changing the type of one old vehicle leaves the old distances of every vehicle alone', async () => {
    const { updateVehicle, linkFills } = await load();
    const activa = { id: 'Activa', name: 'Activa', type: 'Scooty', initialOdometer: 5000 };
    const bike = { id: 'Bike', name: 'Bike', type: 'Bike', initialOdometer: 0 };
    const rows = [oldRow('Bike', 'Petrol', { id: 'a' }), oldRow('Bike', 'Petrol', { id: 'b', km: 5200, date: '2026-09-05' }), oldRow('Scooty', 'Petrol', { id: 'c' }), oldRow('Scooty', 'Petrol', { id: 'd', km: 5300, date: '2026-09-06' })];
    const before = linkFills(rows, [activa, bike]).entries;
    let changed = activa;
    for (const type of ['Bike', 'Car', 'Other']) {
        changed = updateVehicle(changed, { type });
        assert.deepStrictEqual(linkFills(rows, [changed, bike]).entries, before, type);
    }
});

test('different settings changed on two devices are both kept', async () => {
    const { createVehicle, updateVehicle, stampChanges, mergeVehicles } = await load();
    const start = stampChanges({}, createVehicle(input({ name: 'Van', additionalFuels: ['Petrol'], cities: { CNG: 'noida', Petrol: 'noida' } }), [], [], 'v1'), 100);
    const edit = (v, changes, at) => stampChanges(v, updateVehicle(v, changes), at);
    const phone = edit(edit(start, { name: 'Blue' }, 200), { cities: { CNG: 'delhi', Petrol: 'noida' } }, 210);
    const desk = edit(edit(start, { type: 'Bike' }, 205), { cities: { CNG: 'noida', Petrol: 'pune' }, initialOdometer: 5 }, 220);
    for (const [a, b] of [[phone, desk], [desk, phone]]) {
        const [v, ...rest] = mergeVehicles({ list: [a] }, { list: [b] }).list;
        assert.strictEqual(rest.length, 0);
        assert.deepStrictEqual([v.id, v.name, v.type, v.emoji, v.cities, v.initialOdometer, v.primaryFuel, v.additionalFuels],
            ['v1', 'Blue', 'Bike', '🏍️', { CNG: 'delhi', Petrol: 'pune' }, 5, 'CNG', ['Petrol']]);
    }
});

test('the same setting changed on two devices keeps the later value, and both devices agree', async () => {
    const { stampChanges, mergeVehicles, isSameSettings } = await load();
    const v = (name, at) => stampChanges({ id: 'a', name: 'x', type: 'Car' }, { id: 'a', name, type: 'Car' }, at);
    assert.strictEqual(mergeVehicles({ list: [v('late', 9)] }, { list: [v('early', 5)] }).list[0].name, 'late');
    // Even at the very same moment both must settle on one, or they would correct each other forever.
    const one = { list: [v('one', 7)] }, two = { list: [v('two', 7)] };
    assert.ok(isSameSettings(mergeVehicles(one, two), mergeVehicles(two, one)));
});

test('archiving on one device and renaming on the other are both kept', async () => {
    const { stampChanges, mergeVehicles } = await load();
    const start = { id: 'a', name: 'x', type: 'Car', updatedAt: 1 };
    const archived = stampChanges(start, start, 10, { state: true });
    const renamed = stampChanges(start, { ...start, name: 'y' }, 20);
    for (const merged of [mergeVehicles({ archived: [archived] }, { list: [renamed] }), mergeVehicles({ list: [renamed] }, { archived: [archived] })]) {
        assert.deepStrictEqual([merged.list.length, merged.archived.map(v => v.name)], [0, ['y']]);
    }
});

test('a device that knows less never erases what another one knows', async () => {
    const { mergeVehicles } = await load();
    const full = { id: 'a', name: 'x', type: 'Car', initialOdometer: 500, distanceMode: 'trip' };
    const fromFills = { id: 'a', name: 'x', type: 'Car' };
    for (const [a, b] of [[full, fromFills], [fromFills, full]]) assert.strictEqual(mergeVehicles({ list: [a] }, { list: [b] }).list[0].initialOdometer, 500);
});

test('three devices settle on the same vehicles in whatever order they sync', async () => {
    const { stampChanges, mergeVehicles, isSameSettings } = await load();
    const base = { id: 'a', name: 'x', type: 'Car', cities: { CNG: 'delhi' } };
    const copies = [
        { list: [stampChanges(base, { ...base, name: 'one', cities: {} }, 5)] },
        { list: [stampChanges(base, { ...base, name: 'two', type: 'Bike' }, 5)] },
        { archived: [stampChanges(base, { ...base, type: 'Other' }, 5, { state: true })] },
    ];
    const orders = [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1]].map(order => order.map(i => copies[i]).reduce(mergeVehicles));
    for (const other of orders) {
        assert.ok(isSameSettings(orders[0], other));
        for (const copy of copies) assert.ok(isSameSettings(mergeVehicles(other, copy), other), 'syncing again changes nothing');
    }
    assert.deepStrictEqual(orders[0].archived[0].cities, {}, 'a cleared city stays cleared');
});

test('a backup restores settings changed later than here, and never older ones', async () => {
    const { restoreVehicles } = await load();
    const here = { id: 'v', name: 'Mine', type: 'Car', emoji: '🚗', prices: { CNG: 80 }, initialOdometer: 0, changedAt: { name: 50, type: 10 }, updatedAt: 50 };
    const file = { ...here, name: 'Old name', type: 'Bike', emoji: '🏍️', prices: { CNG: 95 }, initialOdometer: 900, condition: 'used', changedAt: { name: 20, type: 30 }, updatedAt: 30 };
    const restore = (ours, theirs) => restoreVehicles({ list: [], archived: [], deleted: [], ...ours }, { list: [], archived: [], ...theirs }, 99);

    const [mixed] = restore({ list: [here] }, { list: [file] }).list;
    assert.deepStrictEqual([mixed.name, mixed.type, mixed.emoji, mixed.prices.CNG], ['Mine', 'Bike', '🏍️', 80], 'undated settings here stay');
    assert.strictEqual(mixed.initialOdometer, 900, 'a start that was never filled in is taken from the file');
    assert.deepStrictEqual(mixed.changedAt, { name: 50, type: 30 });

    const { changedAt, updatedAt, ...undated } = file;
    assert.strictEqual(restore({ list: [here] }, { list: [undated] }).list[0].type, 'Car', 'an older file has no dates and changes nothing');

    const away = restore({ archived: [here] }, { list: [file] });
    assert.deepStrictEqual([away.list.length, away.archived.length], [0, 1], 'archived here stays archived');
    const back = restore({ archived: [here] }, { list: [{ ...file, changedAt: { state: 60 } }] });
    assert.deepStrictEqual([back.list.length, back.archived.length], [1, 0], 'unless it was taken back later');

    const undone = restore({ deleted: [{ id: 'V', at: 70 }] }, { list: [file] });
    assert.deepStrictEqual([undone.list[0].restoredAt, undone.deleted.length], [99, 0]);
    const same = { list: [here], archived: [], deleted: [] };
    assert.deepStrictEqual(restore(same, { list: [here] }), same);
});

test('damaged vehicle fields are dropped instead of stopping the app', async () => {
    const { readSaved } = await load();
    const [v] = readSaved([{ id: 'x', name: 'X', type: 5, fuelTypes: {}, additionalFuels: 'Petrol', periods: { a: 1 }, cities: [], prices: 4, primaryFuel: 'CNG', initialOdometer: '7', later: 'kept' }]);
    assert.deepStrictEqual(v, { id: 'x', name: 'X', primaryFuel: 'CNG', later: 'kept' });
});

test('"Not sure" is an answer for one fill, never a vehicle\'s usual way of measuring', async () => {
    const { readSaved } = await load();
    assert.strictEqual(readSaved([{ id: 'x', name: 'X', distanceMode: 'unknown' }])[0].distanceMode, undefined);
    assert.strictEqual(readSaved([{ id: 'x', name: 'X', distanceMode: 'trip' }])[0].distanceMode, 'trip');
});

test('cities chosen on two devices are both kept, the later one for the same fuel', async () => {
    const { mergeCities } = await load();
    const here = { Petrol: 'mumbai', CNG: 'delhi' };
    const edits = { Petrol: { from: 'noida', at: 10 } };
    const other = mergeCities(here, edits, { fuelCities: { Petrol: 'noida', CNG: 'pune' }, updatedAt: 20 });
    assert.deepStrictEqual(other, { cities: { Petrol: 'mumbai', CNG: 'pune' }, edits });
    const later = mergeCities(here, edits, { fuelCities: { Petrol: 'jaipur', CNG: 'pune' }, updatedAt: 20 });
    assert.deepStrictEqual(later, { cities: { Petrol: 'jaipur', CNG: 'pune' }, edits: {} });
    const earlier = mergeCities(here, edits, { fuelCities: { Petrol: 'jaipur' }, updatedAt: 5 });
    assert.deepStrictEqual(earlier, { cities: { Petrol: 'mumbai', CNG: 'delhi' }, edits });
});

test('how a vehicle was purchased may stay unspecified, and says nothing about the odometer', async () => {
    const { createVehicle, readSaved } = await load();
    const made = createVehicle(input({ condition: undefined, initialOdometer: null, trackingStart: '2026-12-01' }), [], [], 'v1');
    const [back] = readSaved(JSON.parse(JSON.stringify([made])));
    assert.deepStrictEqual([back.condition, back.initialOdometer, back.trackingStart, back.purchaseDate], [undefined, null, '2026-12-01', null]);
});
