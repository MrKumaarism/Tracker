/* ═══════════════════════════════════════════════════════
   Side views of the vehicles, drawn for this app: 160 × 84, facing right.

   The paint is `currentColor`, so a vehicle wears the colour it has in the
   charts. Everything else is fixed: dark tyres, light glass.
   ═══════════════════════════════════════════════════════ */

const DARK = '#1E293B';
const GLASS = '#DCE7F5';
const METAL = '#94A3B8';
const LIGHT = '#FDE68A';
const REAR = '#EF4444';

const wheel = (x, y, r) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${DARK}"/><circle cx="${x}" cy="${y}" r="${r * 0.55}" fill="#CBD5E1"/><circle cx="${x}" cy="${y}" r="${r * 0.18}" fill="${DARK}"/>`;
const spoked = (x, y, r) => `<circle cx="${x}" cy="${y}" r="${r - 2.5}" fill="none" stroke="${DARK}" stroke-width="5"/><path d="M${x - r + 5} ${y}h${2 * r - 10}M${x} ${y - r + 5}v${2 * r - 10}M${x - r * 0.52} ${y - r * 0.52}l${r * 1.04} ${r * 1.04}M${x + r * 0.52} ${y - r * 0.52}l${-r * 1.04} ${r * 1.04}" stroke="${METAL}" stroke-width="1.2"/><circle cx="${x}" cy="${y}" r="3.500" fill="${DARK}"/>`;
const shine = (d) => `<path d="${d}" fill="none" stroke="#fff" stroke-opacity=".45" stroke-width="2" stroke-linecap="round"/>`;

const ART = {
    Car: `<path fill="currentColor" d="M9 60V44c0-5 3-8 8-9l18-3 17-15c3-2.500 6-3.500 10-3.500h34c5 0 9 1.500 13 4.500l18 14 17 4c6 1.500 9 5 9 11v9c0 2.500-1.500 4-4 4h-8a14.500 14.500 0 0 0-29 0H52a14.500 14.500 0 0 0-29 0H13c-2.500 0-4-1.500-4-4z"/>
        <path fill="${GLASS}" d="M45 32l12-10.500c1.500-1.300 3.500-2 5.500-2H77V32zM82 19.500h13c4 0 7 1 10 3.200L117 32H82z"/>
        <path stroke="${DARK}" stroke-opacity=".35" stroke-width="1.500" fill="none" d="M79.500 34v24M88 39h7"/>${shine('M22 40h48M86 44h50')}
        <path fill="${LIGHT}" d="M143 40l8 2.500c.8 1.500 1 3 1 4.500h-7c-2 0-3-3-2-7z"/><path fill="${REAR}" d="M9 42h6v6H9z"/>${wheel(37.5, 62, 11.5)}${wheel(123.5, 62, 11.5)}`,
    Other: `<path fill="currentColor" d="M9 60V20c0-5 3-8 8-8h92c6 0 10 2 13 7l12 17 11 3c5 1.500 7 4.500 7 9v12c0 2.500-1.500 4-4 4h-9a14.500 14.500 0 0 0-29 0H52a14.500 14.500 0 0 0-29 0H13c-2.500 0-4-1.500-4-4z"/>
        <path fill="${GLASS}" d="M17 20h24v15H17zM46 20h28v15H46zM79 20h16v15H79zM100 20h9c3 0 5 1 6.500 3.500L123 35h-23z"/>
        <path stroke="${DARK}" stroke-opacity=".35" stroke-width="1.500" fill="none" d="M76.500 18v44M97.500 18v44M88 42h6"/>${shine('M18 43h52M102 43h34')}
        <path fill="${LIGHT}" d="M143 44h9v7h-6c-2.500 0-3.500-3-3-7z"/><path fill="${REAR}" d="M9 40h4v10H9z"/>${wheel(37.5, 64, 11.5)}${wheel(123.5, 64, 11.5)}`,
    Scooty: `${wheel(38, 66, 12)}${wheel(124, 66, 12)}
        <path fill="none" stroke="${METAL}" stroke-width="4" stroke-linecap="round" d="M124 64l-9-26"/>
        <path fill="currentColor" d="M18 58c0-15 9-24 24-24h30c6 0 8 3 8.500 8l1 11h18c4 0 6-2 6.500-6l2.500-25c.3-3 2-5 5-5h2c3 0 5 1.500 5.500 5l5 28c.8 5-2 8.500-7 9.500l-20 3c-3 .5-6 .5-9 .5H58a20 20 0 0 0-39-3z"/>
        <path fill="${DARK}" d="M31 28c0-3 2-4.500 5-4.500 13 0 24 1 34 3.500 4 1 5 3 4 7H38c-5 0-7-2-7-6z"/>
        <path fill="currentColor" d="M108 58c2-9 8-13 17-12 7 1 12 5 14 12-9-4-21-4-31 0z"/>
        <path fill="none" stroke="${DARK}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" d="M113 19l-2-8-11-2"/><path stroke="${METAL}" stroke-width="2" stroke-linecap="round" d="M104 8l-4-6"/><circle cx="102" cy="3" r="3.500" fill="${METAL}"/>
        <path fill="${LIGHT}" d="M117 16h5c3 0 4.500 2.500 4.500 5s-1.500 4.500-4.500 4.500h-3z"/><path fill="${REAR}" d="M19 46h8l-1 6h-8z"/>${shine('M44 41h26M115 28l4 24')}`,
    Bike: `${spoked(34, 60, 19)}${spoked(127, 60, 19)}
        <path fill="none" stroke="${METAL}" stroke-width="4.500" stroke-linecap="round" stroke-linejoin="round" d="M34 60l38-3M127 60l-17-38M60 66H28"/>
        <path fill="${DARK}" d="M64 42h32l-4 22H72c-4 0-6-2-6.500-6z"/><path stroke="${METAL}" stroke-width="1.800" d="M69 47h22M69.500 51.500h21M70 56h20"/>
        <path fill="${DARK}" d="M24 28c0-3 3-4 6-3 11 3.500 22 5 36 5l3 7H50c-13 0-23-3-26-9z"/>
        <path fill="currentColor" d="M64 36c1-11 9-17 22-17h15c6 0 8 3 6 8l-4 11c-1 3-3 4-6 4H72c-5 0-8.500-1.500-8-6zM22 30l24 8-6 8c-9-2-15-7-18-16zM106 45c5-7 13-9 22-7l12 5c-9-1-19 0-29 6z"/>
        <path fill="none" stroke="${DARK}" stroke-width="4" stroke-linecap="round" d="M110 23l-4-9-10-1"/><circle cx="118" cy="24" r="6.500" fill="${DARK}"/><path fill="${LIGHT}" d="M119 18a6.500 6.500 0 0 1 0 12z"/><path fill="${REAR}" d="M19 26h5v5h-5z"/>${shine('M74 27c4-3 9-4 15-4')}`,
};

/** Decoration beside a name, so it stays silent for screen readers. */
export const vehicleArt = (type) => `<svg class="vehicle-art" viewBox="0 0 160 84" aria-hidden="true">${ART[type] || ART.Car}</svg>`;
