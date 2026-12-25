// Checks that a price is only accepted from the city page that was asked for:
// node --test test-fuel-prices.js   (no network, never touches fuel-prices.json)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The script writes to ../fuel-prices.json beside itself. Run a copy from a
// temporary folder, so whatever it does, the real price file is out of reach.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'fuel-prices-test-'));
fs.mkdirSync(path.join(sandbox, 'scripts'));
const script = path.join(sandbox, 'scripts', 'fetch-fuel-prices.js');
fs.copyFileSync(path.join(__dirname, 'scripts', 'fetch-fuel-prices.js'), script);
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const answer = (url, rate = '91.50') => {
    global.fetch = async () => ({ ok: true, url, text: async () => `<b id="fp-price">&#8377;${rate}</b>` });
};
answer('https://www.goodreturns.in/');
const { fetchRate, CITY_SLUGS } = require(script);

test('loading the script does not start an update', async () => {
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(fs.existsSync(path.join(sandbox, 'fuel-prices.json')), false);
});

test('accepts the requested city page', async () => {
    answer('https://www.goodreturns.in/cng-price-in-new-delhi.html', '86.98');
    assert.equal(await fetchRate('new-delhi', 'cng'), 86.98);
});

test('rejects a redirect to the national page', async () => {
    answer('https://www.goodreturns.in/cng-price.html');
    assert.equal(await fetchRate('delhi', 'cng'), null);
});

test('rejects a redirect to another city', async () => {
    answer('https://www.goodreturns.in/cng-price-in-mumbai.html');
    assert.equal(await fetchRate('pune', 'cng'), null);
});

test('Delhi uses the address the site really serves', () => {
    assert.equal(CITY_SLUGS.delhi.slug, 'new-delhi');
});
