// Check for the history page's monthly aggregation: node --test test-monthly-summary.js
const test = require('node:test');
const assert = require('node:assert');

test('monthly summary', async () => {
const { buildMonthlySummary } = await import('./fuel-cycles.js');

const entries = [
    // Car / CNG: two measured tanks in Sep, one pending in Oct
    { date: '2026-09-02', vehicleType: 'Car', fuelType: 'CNG', spent: 800, qty: 10, status: 'completed', distanceDriven: 200 },
    { date: '2026-09-20', vehicleType: 'Car', fuelType: 'CNG', spent: 400, qty: 5,  status: 'completed', distanceDriven: 100 },
    { date: '2026-10-01', vehicleType: 'Car', fuelType: 'CNG', spent: 500, qty: 6,  status: 'pending' },
    // Scooty / Petrol: first fill in Sep, still running
    { date: '2026-09-04', vehicleType: 'Scooty', fuelType: 'Petrol', spent: 519, qty: 5.088, status: 'pending' },
    // undated rows are ignored rather than bucketed under a bogus month
    { date: '', vehicleType: 'Bike', fuelType: 'Petrol', spent: 999, qty: 9, status: 'pending' },
];

const months = buildMonthlySummary(entries);

// Newest month first
assert.deepStrictEqual(months.map(m => m.key), ['2026-10', '2026-09']);

const sep = months[1];
assert.strictEqual(sep.entries, 3);
assert.strictEqual(sep.pending, 1);
assert.strictEqual(sep.spent, 1719);          // includes the pending scooty tank
assert.strictEqual(sep.spentCompleted, 1200); // only measured tanks
assert.strictEqual(sep.km, 300);
assert.strictEqual(sep.spentCompleted / sep.km, 4); // ₹4/km

const carCng = sep.groups.get('Car|CNG');
assert.strictEqual(carCng.km, 300);
assert.strictEqual(carCng.qtyCompleted, 15);
assert.strictEqual(carCng.km / carCng.qtyCompleted, 20); // 20 km/kg

// A pending-only group reports spend and fuel but no distance or mileage
const scooty = sep.groups.get('Scooty|Petrol');
assert.strictEqual(scooty.spent, 519);
assert.strictEqual(scooty.km, 0);
assert.strictEqual(scooty.qtyCompleted, 0);

// Pending tanks carry spend into their own month with zero distance
assert.strictEqual(months[0].spent, 500);
assert.strictEqual(months[0].km, 0);

// Money and fuel sitting in an unmeasured tank are tracked separately, so the
// month can say "you also drove on this" instead of pretending it never happened
assert.strictEqual(sep.spentPending, 519);
assert.strictEqual(sep.qtyPending, 5.088);
assert.strictEqual(scooty.spentPending, 519);
assert.strictEqual(scooty.qtyPending, 5.088);
assert.strictEqual(carCng.spentPending, 0);
assert.strictEqual(months[0].spentPending, 500);

// Car petrol is backup/startup fuel: it counts as spend but never as a cycle,
// so it cannot drag the month's mileage or cost-per-km around
const withPetrol = buildMonthlySummary(entries.concat([
    { date: '2026-09-11', vehicleType: 'Car', fuelType: 'Petrol', spent: 300, qty: 2.94, status: 'support' },
]));
const sepP = withPetrol.find(m => m.key === '2026-09');
assert.strictEqual(sepP.spentSupport, 300);
assert.strictEqual(sepP.spent, 2019);            // 1719 + 300
assert.strictEqual(sepP.spentCompleted, 1200);   // unchanged
assert.strictEqual(sepP.km, 300);                // unchanged
assert.strictEqual(sepP.pending, 1);             // petrol is not a pending cycle
assert.strictEqual(sepP.groups.get('Car|Petrol').support, true);
assert.strictEqual(sepP.groups.get('Car|CNG').support, false);

// Fuel burnt over an unknown distance is spend only: not measured, not in the tank
const withUnknown = buildMonthlySummary(entries.concat([
    { date: '2026-09-25', vehicleType: 'Car', fuelType: 'CNG', spent: 450, qty: 5, status: 'unmeasured', distanceDriven: null },
])).find(m => m.key === '2026-09');
assert.strictEqual(withUnknown.spentUnmeasured, 450);
assert.strictEqual(withUnknown.spentCompleted, 1200);
assert.strictEqual(withUnknown.spentPending, 519);
assert.strictEqual(withUnknown.groups.get('Car|CNG').qtyCompleted, 15);

// A tank that looks wrong stays in the totals and leaves the averages
const [, sepD] = buildMonthlySummary(entries, e => e.vehicleType, e => e.date !== '2026-09-20');
assert.deepStrictEqual([sepD.spent, sepD.km, sepD.spentCompleted, sepD.doubtful], [1719, 300, 1200, 1]);
assert.deepStrictEqual(sepD.rated, { km: 200, spent: 800, qty: 10 });
assert.deepStrictEqual(sep.rated, { km: 300, spent: 1200, qty: 15 });
});
