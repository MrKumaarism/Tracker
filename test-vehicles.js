// Checks vehicle identity and setup: node --test test-vehicles.js
const test = require('node:test');
const assert = require('node:assert');
const load = async () => ({ ...await import('./fuel-cycles.js'), ...await import('./vehicles.js') });

const input = (extra) => ({ name: '', type: 'Car', condition: 'new', initialOdometer: 0, primaryFuel: 'CNG', additionalFuel: null, distanceMode: null, ...extra });
const oldRow = (vehicleType, fuelType = 'Petrol', extra) => ({ id: vehicleType + fuelType, vehicleType, fuelType, km: 0, spent: 1, price: 1, date: '2026-09-01', createdAt: 1, ...extra });

test('someone new starts with no vehicles', async () => {
    const { vehicleList } = await load();
    assert.deepStrictEqual(vehicleList([], []), []);
});

test('someone upgrading keeps the vehicles they had, saved or not', async () => {
    const { vehicleList, readSaved } = await load();
    assert.deepStrictEqual(vehicleList([], [oldRow('Car')]).map(v => v.id), ['Car', 'Bike', 'Scooty']);
    assert.deepStrictEqual(vehicleList([], [oldRow('Activa')]).map(v => v.id), ['Car', 'Bike', 'Scooty', 'Activa']);
    const saved = readSaved([{ id: 'Activa', name: 'Activa', type: 'Scooty', initialOdometer: 5 }]);
    assert.deepStrictEqual(vehicleList(saved, [oldRow('Bike')]), saved);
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
    const pick = ({ primary, additional }) => [primary, additional];
    assert.deepStrictEqual(pick(fuelSetup(car, [])), [null, null]);
    assert.deepStrictEqual(pick(fuelSetup(car, [{ fuelType: 'CNG', status: 'pending' }, { fuelType: 'Petrol', status: 'support' }])), ['CNG', 'Petrol']);
    assert.deepStrictEqual(pick(fuelSetup(car, [{ fuelType: 'CNG', status: 'pending' }, { fuelType: 'Petrol', status: 'pending' }])), [null, null]);
    assert.deepStrictEqual(pick(fuelSetup({ id: 'B', fuelTypes: ['Petrol'] }, [])), ['Petrol', null]);
    assert.deepStrictEqual(pick(fuelSetup({ ...car, primaryFuel: 'Diesel', additionalFuel: null }, [])), ['Diesel', null]);
});

test('a vehicle set up on another device is rebuilt from its fills', async () => {
    const { createVehicle, logFor, vehicleList } = await load();
    const van = createVehicle(input({ name: 'Van', additionalFuel: 'Petrol', distanceMode: 'odometer' }), [], [], 'v1');
    const row = (n, log) => ({ id: `r${n}`, date: `2026-10-0${n}`, createdAt: n, spent: 1, price: 1, ...logFor(van, log) });
    const rows = [row(1, { fuelType: 'CNG', role: 'primary', mode: 'odometer', reading: 10 }), row(2, { fuelType: 'Petrol', role: 'additional', mode: 'unknown', reading: null })];
    const [built, ...rest] = vehicleList([], rows);
    assert.strictEqual(rest.length, 0);
    for (const key of ['id', 'recordName', 'name', 'type', 'primaryFuel', 'additionalFuel', 'distanceMode']) assert.strictEqual(built[key], van[key], key);
    assert.strictEqual(built.initialOdometer, undefined, 'a starting reading is not made up');
    assert.deepStrictEqual(vehicleList([], rows, ['v1']), []);
});
