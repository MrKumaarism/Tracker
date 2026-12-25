// Writes the fingerprint of every app file, and of the whole release, into
// service-worker.js. Run after changing any of them: node scripts/update-shell.js
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const WORKER = path.join(ROOT, 'service-worker.js');
const FILE_LINE = /^( {4}'(\.\/[^']+)': ')([0-9a-f]*)(',)/gm;
const RELEASE_LINE = /^(const RELEASE = ')[0-9a-f]*(';)/m;

const shortHash = (data, length) => createHash('sha256').update(data).digest('hex').slice(0, length);

/** Same rule as fingerprint() in service-worker.js: SHA-256 without CR bytes. */
function fingerprint(file) {
    return shortHash(fs.readFileSync(path.join(ROOT, file)).filter((byte) => byte !== 13), 16);
}

const listed = (source) => [...source.matchAll(FILE_LINE)].map(([, , file, hash]) => ({ file, hash }));

/** The worker's source with every fingerprint brought up to date. */
function updated(source, fingerprintOf = fingerprint) {
    const files = source.replace(FILE_LINE, (_, start, file, hash, end) => start + fingerprintOf(file, hash) + end);
    const release = shortHash(JSON.stringify(listed(files)), 8);
    return files.replace(RELEASE_LINE, (_, start, end) => start + release + end);
}

if (require.main === module) fs.writeFileSync(WORKER, updated(fs.readFileSync(WORKER, 'utf8')));

module.exports = { listed, updated };
