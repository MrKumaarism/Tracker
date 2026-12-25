// Checks that fills from older versions keep their distances: node --test test-distance.js
const test = require('node:test');
const assert = require('node:assert');
const load = async (vehicles, rows) => (await import('./fuel-cycles.js')).linkFills(structuredClone(rows), vehicles).entries;

const vehicles = [
    { id: 'Activa', name: 'Activa', type: 'Scooty', initialOdometer: 5000 },
    { id: 'Car', name: 'Car', type: 'Car', initialOdometer: 0 },
];
const fill = (n, vehicleType, fuelType, km, isOdometer) => ({
    id: `e${n}`, vehicleType, fuelType, km, tripEntered: km, ...(isOdometer && { odometer: km }),
    price: 100, spent: 500, qty: 5, date: `2026-09-0${n}`, createdAt: n, updatedAt: n,
});
const distances = (rows) => rows.map(r => r.distanceDriven);
const mixed = [fill(1, 'Activa', 'Petrol', 5000, true), fill(2, 'Activa', 'Petrol', 200), fill(3, 'Activa', 'Petrol', 5400, true)];

test('a trip typed between two odometer readings is counted once', async () => {
    assert.deepStrictEqual(distances(await load(vehicles, mixed)), [200, 200, null]);
});

test('opening the app again changes neither the results nor what was typed', async () => {
    const once = await load(vehicles, mixed);
    assert.deepStrictEqual(await load(vehicles, once), once);
    const typed = ({ id, km, tripEntered, odometer }) => ({ id, km, tripEntered, odometer });
    assert.deepStrictEqual(once.map(typed), mixed.map(typed));
});

test('plain odometer and plain trip histories are linked as before', async () => {
    assert.deepStrictEqual(distances(await load(vehicles, [5000, 5132, 5300].map((km, i) => fill(i + 1, 'Activa', 'Petrol', km, true)))), [132, 168, null]);
    assert.deepStrictEqual(distances(await load(vehicles, [0, 140, 130].map((km, i) => fill(i + 1, 'Car', 'CNG', km)))), [140, 130, null]);
});

test('rows an earlier version already filled in keep the results they had', async () => {
    assert.deepStrictEqual(distances(await load(vehicles, [mixed[0], { ...mixed[1], odometer: 5000 }, mixed[2]])), [0, 400, null]);
});
