// Checks that the design stays complete, readable and offline: node --test test-design.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { build, OUTPUT } = require('./scripts/build-css.js');
const icons = require('./scripts/icons.js');

const read = (file) => fs.readFileSync(`${__dirname}/${file}`, 'utf8').replace(/\r\n/g, '\n');
const PAGES = ['index.html', 'inventory.html', 'privacy.html', 'terms.html'];
const SCRIPTS = ['app.js', 'inventory.js', 'sync-badge.js', 'vehicle-profile.js', 'charts.js'];
const all = [...PAGES, ...SCRIPTS].map(read).join('\n');

test('the generated classes are current (if not: node scripts/build-css.js)', async () => {
    assert.strictEqual(await build(), fs.readFileSync(OUTPUT, 'utf8').replace(/\r\n/g, '\n'));
});

test('every icon in use has a drawing, and none is written as text', () => {
    const named = [
        ...[...all.matchAll(/data-icon="([a-z_0-9]+)"/g)].map(m => m[1]),
        ...[...all.matchAll(/dataset\.icon = '([a-z_0-9]+)'/g)].map(m => m[1]),
        ...[...read('sync-badge.js').matchAll(/return \['([a-z_]+)'/g)].map(m => m[1]),
        ...[...read('vehicle-profile.js').matchAll(/^ {4}\w+: \['([a-z_0-9]+)'/gm)].map(m => m[1]),
        ...[...all.matchAll(/(?:VEHICLE_ICONS|TONES) = \{([^}]+)\}/g)].flatMap(m => [...m[1].matchAll(/(?:: |\[)'([a-z_]+)'/g)].map(n => n[1])),
        'login', 'logout', 'arrow_up', 'arrow_down',
    ];
    assert.ok(named.length > 40);
    assert.deepStrictEqual([...new Set(named)].filter(name => !icons[name]), []);
    assert.doesNotMatch(all + read('style.css'), /material-symbols/i);
    assert.doesNotMatch(all, /<[^>]+data-icon="[^"]*"[^>]*>[^<\s]/, 'an icon element holds no text');
});

test('fonts and styles come from this app, not from the network', () => {
    const css = read('vendor/fonts.css');
    const files = [...css.matchAll(/url\('([^']+)'\)/g)].map(m => m[1]);
    assert.strictEqual(files.length, 4);
    for (const file of files) assert.ok(fs.existsSync(`${__dirname}/vendor/${file}`), file);
    for (const page of PAGES) assert.doesNotMatch(read(page), /<(?:link|script)[^>]+(?:href|src)="https?:/);
    for (const name of ['Barlow', 'Barlow Condensed', 'Rupee']) assert.ok(css.includes(`'${name}'`), name);
});

test('the homepage says what the app does and links to its privacy policy and terms', () => {
    const footer = read('index.html').match(/<footer class="about">[\s\S]*?<\/footer>/)[0];
    assert.match(footer, /sign in with Google/);
    for (const page of ['privacy.html', 'terms.html']) {
        assert.ok(footer.includes(`href="${page}"`), page);
        assert.ok(read('service-worker.js').includes(`'./${page}'`), `${page} opens offline`);
    }
});

test('no text is smaller than 14px', () => {
    const small = [...(all + read('style.css')).matchAll(/(?:text-\[|font-size: ?)(\d+)px/g)].map(m => Number(m[1])).filter(px => px < 14);
    assert.deepStrictEqual(small, []);
});

test('text can be read on the colours it is used on', () => {
    const tokens = Object.fromEntries([...read('style.css').matchAll(/--c-([\w-]+): (\d+ \d+ \d+);/g)].map(m => [m[1], m[2].split(' ').map(Number)]));
    const light = (rgb) => rgb.map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const pairs = [
        ['on-primary', 'primary'], ['on-secondary', 'secondary'], ['on-error', 'error'],
        ['on-primary-container', 'primary-container'], ['on-secondary-container', 'secondary-container'],
        ['tertiary-text', 'warning-container'], ['error-text', 'error-container'],
        ['on-tertiary', 'tertiary'], ['on-neutral', 'neutral'], ['success-text', 'secondary-container'], ['primary-text', 'primary-container'],
        ...['on-surface', 'on-surface-variant', 'primary-text', 'success-text', 'tertiary-text', 'error-text', 'money-text']
            .flatMap(t => [[t, 'background'], [t, 'surface-container-lowest'], [t, 'surface-container']]),
    ];
    const failing = pairs.filter(([text, on]) => contrast(tokens[text], tokens[on]) < 4.5).map(p => p.join(' on '));
    assert.deepStrictEqual(failing, []);
});

test('signs keep their meaning: vehicles in charts never look like good, warning or bad', () => {
    const css = read('style.css');
    const series = [...css.matchAll(/--series-\w+: (#[0-9A-F]{6});/g)].map(m => m[1]);
    assert.strictEqual(series.length, 5);
    for (const [name, rgb] of [['primary', '37 99 235'], ['secondary', '22 163 74'], ['tertiary', '217 119 6'], ['error', '220 38 38'], ['neutral', '100 116 139']]) {
        assert.ok(css.includes(`--c-${name}: ${rgb};`), name);
        const hex = `#${rgb.split(' ').map(v => Number(v).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
        if (['secondary', 'tertiary', 'error'].includes(name)) assert.ok(!series.includes(hex), name);
    }
});
