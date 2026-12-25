// Checks how fills are linked into distances: node test-distance.js
// Pulls the functions out of app.js, like test-monthly-summary.js, so it
// always runs the shipped code.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\r\n/g, '\n');
function cut(from, to) {
    const start = src.indexOf(from);
    const end = src.indexOf(to, start);
    assert.ok(start !== -1 && end > start, `not found in app.js: ${from}`);
    return src.slice(start, end);
}

const load = new Function('vehicles', 'rows', `
    let entries = structuredClone(rows), inferredOdometer = new Map();
    const generateId = () => 'x';
    ${cut('function isSupportFuel', '/* ═')}
    ${cut('    function getVehicle(', '    function renderVehiclesUI')}
    ${cut('    function migrateEntries()', '    // ═')}
    ${cut('    /** The reading typed', '    // ═')}
    migrateEntries();
    return entries;
`);

const vehicles = [
    { name: 'Activa', type: 'Scooty', initialOdometer: 5000 },
    { name: 'Car', type: 'Car', initialOdometer: 0 },
];
const fill = (n, vehicleType, fuelType, km, isOdometer) => ({
    id: `e${n}`, vehicleType, fuelType, km, tripEntered: km, ...(isOdometer && { odometer: km }),
    price: 100, spent: 500, qty: 5, date: `2026-09-0${n}`, createdAt: n, updatedAt: n,
});
const distances = (rows) => rows.map(r => r.distanceDriven);

// A trip typed between two odometer readings: 200 + 200 = the 400 km on the clock.
const mixed = [fill(1, 'Activa', 'Petrol', 5000, true), fill(2, 'Activa', 'Petrol', 200), fill(3, 'Activa', 'Petrol', 5400, true)];
const once = load(vehicles, mixed);
assert.deepStrictEqual(distances(once), [200, 200, null]);

// Opening the app again changes neither the results nor what was typed.
assert.deepStrictEqual(load(vehicles, once), once);
const typed = ({ id, km, tripEntered, odometer }) => ({ id, km, tripEntered, odometer });
assert.deepStrictEqual(once.map(typed), mixed.map(typed));

// Plain odometer and plain trip histories are linked as before.
assert.deepStrictEqual(distances(load(vehicles, [5000, 5132, 5300].map((km, i) => fill(i + 1, 'Activa', 'Petrol', km, true)))), [132, 168, null]);
assert.deepStrictEqual(distances(load(vehicles, [0, 140, 130].map((km, i) => fill(i + 1, 'Car', 'CNG', km)))), [140, 130, null]);

// Rows the previous version already filled in keep the results they had.
const stored = [mixed[0], { ...mixed[1], odometer: 5000 }, mixed[2]];
assert.deepStrictEqual(distances(load(vehicles, stored)), [0, 400, null]);

console.log('distance: all assertions passed');
