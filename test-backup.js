// Checks for backup files: node --test test-backup.js
const test = require('node:test');
const assert = require('node:assert');
const load = () => import('./backup.js');

const fill = (id, extra = {}) => ({ id, fuelType: 'CNG', vehicleType: 'Car', km: 140, tripEntered: 140, date: '2026-09-01', spent: 500, price: 90, createdAt: 1, updatedAt: 1, ...extra });
const buy = (id, extra = {}) => ({ id, productKey: 'rice', productName: 'Rice', unit: 'kg', price: 60, createdAt: 1, ...extra });
const car = { id: 'Car', name: 'Car', type: 'Car', initialOdometer: 100, fuelTypes: ['CNG', 'Petrol'], emoji: '🚗' };

test('everything in a backup comes back unchanged', async () => {
    const { buildBackup, readBackup } = await load();
    const data = {
        entries: [fill('a', { odometer: 45000, future: 'kept' })], vehicles: [car],
        cities: { Petrol: 'delhi', CNG: 'noida' }, purchases: [buy('p')],
        recovered: { fuel: [fill('gone')], inventory: [] },
    };
    const back = readBackup(JSON.parse(JSON.stringify(buildBackup(data))));
    for (const key of ['entries', 'vehicles', 'cities', 'purchases']) assert.deepStrictEqual(back[key], data[key], key);
    assert.strictEqual(back.rejected, 0);
});

test('the older export, a plain list of fills, can still be imported', async () => {
    const { readBackup } = await load();
    const back = readBackup([fill('a')]);
    assert.deepStrictEqual([back.entries.length, back.purchases.length, back.vehicles.length, back.cities], [1, 0, 0, null]);
});

test('other files and newer formats are refused with a reason', async () => {
    const { readBackup } = await load();
    assert.throws(() => readBackup({ hello: 1 }), /not a Fuel Tracker backup/);
    assert.throws(() => readBackup(null), /not a Fuel Tracker backup/);
    assert.throws(() => readBackup({ format: 'fuel-tracker-backup', version: 99 }), /newer version/);
    assert.throws(() => readBackup([{ nope: 1 }]), /No entries/);
});

test('damaged rows are counted and left out; unsafe ids and markup are not let in', async () => {
    const { buildBackup, readBackup } = await load();
    const back = readBackup(JSON.parse(JSON.stringify(buildBackup({
        entries: [fill('ok'), fill('../../x'), { id: 'bad' }, null, fill('day', { date: '<b>' })],
        vehicles: [{ ...car, emoji: '<img src=x>' }, { name: '' }, null],
        cities: { Petrol: 5, CNG: 'noida' }, purchases: [buy('p', { price: null, unitPrice: 5 }), { id: 'q' }],
    }))));
    assert.deepStrictEqual([back.entries.length, back.purchases.length, back.vehicles.length, back.rejected], [2, 1, 1, 6]);
    assert.ok(back.entries.every(e => /^[\w-]+$/.test(e.id)));
    assert.strictEqual(back.vehicles[0].emoji, undefined);
    assert.deepStrictEqual(back.cities, { CNG: 'noida' });
});

test('restoring adds what is missing and never undoes a newer edit', async () => {
    const { newerRows, addVehicles } = await load();
    const current = [fill('same'), fill('edited', { updatedAt: 9, spent: 1 })];
    const picked = newerRows(current, [fill('same'), fill('edited'), fill('missing'), fill('older', { updatedAt: 1 }), fill('older', { updatedAt: 2 })]);
    assert.deepStrictEqual(picked.map(r => [r.id, r.updatedAt]), [['missing', 1], ['older', 2]]);

    const merged = addVehicles([{ ...car, initialOdometer: 7 }], [car, { ...car, id: 'B', name: 'B' }]);
    assert.deepStrictEqual(merged.map(v => [v.name, v.initialOdometer]), [['Car', 7], ['B', 100]]);
});
