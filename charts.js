/* ═══════════════════════════════════════════════════════
   Charts as markup: dials, shares, months, mileage and changes.

   Only turns figures into HTML. Every name goes through `esc`. Positions are
   percentages, so a chart fits any width without being measured or redrawn.
   Anything with `data-tip` shows that text when pointed at, tapped or focused.

   Vehicles use --series-1 … 4 and keep their colour whatever is filtered.
   Green, amber and red are left to what is good or bad.
   ═══════════════════════════════════════════════════════ */

const esc = (text) => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const tip = (text) => `data-tip="${esc(text)}" tabindex="0" role="img" aria-label="${esc(text)}"`;
const key = (color) => `<span class="key" style="background:${color}" aria-hidden="true"></span>`;
const share = (n) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`;

const LEGEND = (parts) => `<ul class="legend">${parts.map(p => `<li>${key(p.color)}<span>${esc(p.name)}${p.note ? `<small>${esc(p.note)}</small>` : ''}</span><b>${esc(p.text)}</b></li>`).join('')}</ul>`;

const DIAL = { radius: 84, open: 90 };   // degrees left open at the foot
const onDial = (degrees, radius) => {
    const a = (degrees + 90 + DIAL.open / 2) * Math.PI / 180;
    return `${(110 + radius * Math.cos(a)).toFixed(2)} ${(110 + radius * Math.sin(a)).toFixed(2)}`;
};

/** An instrument: one amount around its edge, split into `parts` { name, color, value, text, note }. */
export function dial(parts, { value, caption }) {
    const total = parts.reduce((sum, p) => sum + p.value, 0);
    const shown = parts.filter(p => p.value > 0);
    const sweep = 360 - DIAL.open;
    const gap = shown.length > 1 ? 2.4 : 0;
    let at = 0;
    const arcs = shown.map((p) => {
        const size = p.value / total * sweep;
        const [from, to] = [at + gap / 2, Math.max(at + size - gap / 2, at + gap / 2 + 0.8)];
        at += size;
        return `<path class="dial-arc" d="M${onDial(from, DIAL.radius)}A${DIAL.radius} ${DIAL.radius} 0 ${to - from > 180 ? 1 : 0} 1 ${onDial(to, DIAL.radius)}" stroke="${p.color}" ${tip(`${p.name}: ${p.text}, ${share(p.value / total)}`)}/>`;
    }).join('');
    const ticks = Array.from({ length: 28 }, (_, i) => `M${onDial(i * 10, 100)}L${onDial(i * 10, i % 9 ? 104 : 108)}`).join('');
    return `<div class="dial"><svg viewBox="0 0 220 196"><path class="dial-ticks" d="${ticks}"/>
            <path class="dial-track" d="M${onDial(0, DIAL.radius)}A${DIAL.radius} ${DIAL.radius} 0 1 1 ${onDial(sweep, DIAL.radius)}"/>${arcs}</svg>
        <p><b>${esc(value)}</b><span>${esc(caption)}</span></p></div>${LEGEND(shown)}`;
}

/** A trend without an axis, beside a figure that has one name and one number. */
export function spark(values) {
    const known = values.filter(v => v !== null);
    if (known.length < 3) return '';
    const [low, high] = [Math.min(...known), Math.max(...known)];
    const at = values.map((v, i) => (v === null ? null : [i / (values.length - 1) * 100, 28 - (high > low ? (v - low) / (high - low) : 0.5) * 24])).filter(Boolean);
    const [x, y] = at.at(-1);
    return `<span class="spark" aria-hidden="true"><svg viewBox="0 0 100 32" preserveAspectRatio="none"><polyline points="${at.map(p => p.map(n => n.toFixed(1)).join()).join(' ')}"/></svg><i style="left:${x}%;top:${(y / 32 * 100).toFixed(1)}%"></i></span>`;
}

/** Amounts to both sides of a middle line. `rows`: { name, value, text, tone, detail } */
export function balance(rows) {
    const most = Math.max(...rows.map(r => Math.abs(r.value)), 1e-9);
    return `<ul class="movers">${rows.map(r => `<li ${tip(r.detail)}><span class="mover-name">${esc(r.name)}</span>
            <span class="mover-plot"><i class="${r.value > 0 ? 'to-right' : 'to-left'} is-${r.tone}" style="width:${(Math.abs(r.value) / most * 50).toFixed(1)}%"></i></span>
            <b class="is-${r.tone}">${r.icon ? `<span class="icon" data-icon="${r.icon}" aria-hidden="true"></span>` : ''}${esc(r.text)}</b></li>`).join('')}</ul>`;
}

const TONES = {
    good: ['check', 'Improvement'], bad: ['trending_down', 'Negative trend'],
    watch: ['warning', 'Check the data'], info: ['info', 'Good to know'],
};

/** A conclusion in words: { tone, title, text, why, label?, icon? }. `extra` is markup, everything else plain text. */
export const takeaway = ({ tone, title, text, why, icon = TONES[tone][0], label = TONES[tone][1] }, extra = '') => `<li class="takeaway is-${tone}">
        <span class="takeaway-icon"><span class="icon" data-icon="${icon}" aria-hidden="true"></span></span>
        <div><span class="takeaway-tone">${esc(label)}</span><h3>${esc(title)}</h3><p>${esc(text)}</p>${extra}
        <details class="why"><summary>Why am I seeing this?</summary><p>${esc(why)}</p></details></div>
    </li>`;

/** How complete something is. */
export const meter = (part, tone) => `<span class="meter is-${tone}" aria-hidden="true"><i style="width:${(part * 100).toFixed(1)}%"></i></span>`;

const RADIUS = 42;
const AROUND = 2 * Math.PI * RADIUS;
const GAP = 1.6;

/** `parts`: { name, color, share, text }, largest first. */
export function donut(parts, { total, caption }) {
    let turned = 0;
    const arcs = parts.map((p) => {
        const length = Math.max(p.share * AROUND - (parts.length > 1 ? GAP : 0), 0.6);
        const arc = `<circle class="arc" cx="60" cy="60" r="${RADIUS}" stroke="${p.color}" stroke-dasharray="${length.toFixed(2)} ${(AROUND - length).toFixed(2)}" stroke-dashoffset="${(-turned * AROUND).toFixed(2)}" ${tip(`${p.name}: ${p.text}, ${share(p.share)}`)}/>`;
        turned += p.share;
        return arc;
    }).join('');
    return `<div class="donut">
        <div class="donut-ring"><svg viewBox="0 0 120 120" aria-hidden="false">${arcs}</svg>
            <p><b>${esc(total)}</b><span>${esc(caption)}</span></p></div>
        ${LEGEND(parts.map(p => ({ ...p, note: share(p.share) })))}
    </div>`;
}

/** A round number at or above `max` that splits in half cleanly. */
export function niceTop(max) {
    if (!(max > 0)) return 1;
    const unit = 10 ** Math.floor(Math.log10(max));
    return [1, 2, 4, 5, 6, 8, 10].map(n => n * unit).find(n => n >= max);
}

/** Stacked columns. `months`: { label, title, total, text, parts: [{ name, color, value, text }] } */
export function columns(months, { format }) {
    const top = niceTop(Math.max(...months.map(m => m.total)));
    const largest = Math.max(...months.map(m => m.total));
    const height = (v) => `${(v / top * 100).toFixed(2)}%`;
    const bar = (m, i) => {
        const isNamed = m.total > 0 && (i === months.length - 1 || m.total === largest);
        const detail = `${m.title}: ${m.text}${m.parts.length > 1 ? ` (${m.parts.map(p => `${p.name} ${p.text}`).join(', ')})` : ''}`;
        return `<div class="column" ${tip(detail)}>
            <div class="column-plot"><div class="column-bar" style="height:${height(m.total)}">${isNamed ? `<b>${esc(format(m.total))}</b>` : ''}
                ${[...m.parts].reverse().map(p => `<i style="flex-grow:${p.value};background:${p.color}"></i>`).join('')}</div></div>
            <span>${esc(m.label)}</span></div>`;
    };
    return `<div class="columns">
        <div class="axis" aria-hidden="true">${[top, top / 2, 0].map(v => `<span>${esc(format(v))}</span>`).join('')}</div>
        <div class="columns-area">${months.map(bar).join('')}</div>
    </div>`;
}

const LEVELS = { high: 'Better than usual', usual: 'Usual', low: 'Lower than usual', odd: 'Looks wrong' };

/** One vehicle and fuel over time. `points`: { mileage, level, title }, oldest first. */
export function mileageLine(points, { average, unit, first, last }) {
    const values = [...points.map(p => p.mileage), average];
    const [low, high] = [Math.min(...values), Math.max(...values)];
    const room = Math.max((high - low) * 0.18, high * 0.04);
    const y = (v) => 100 - (v - low + room) / (high - low + 2 * room) * 100;
    const x = (i) => (points.length === 1 ? 50 : i / (points.length - 1) * 100);
    const at = points.map((p, i) => `${x(i).toFixed(2)},${y(p.mileage).toFixed(2)}`).join(' ');
    return `<div class="line-chart">
        <div class="line-plot">
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <line x1="0" x2="100" y1="${y(average).toFixed(2)}" y2="${y(average).toFixed(2)}" class="average"/>
                <polyline points="${at}"/>
            </svg>
            ${points.map((p, i) => `<span class="point is-${p.level}" style="left:${x(i).toFixed(2)}%;top:${y(p.mileage).toFixed(2)}%" ${tip(`${p.title}: ${p.mileage.toFixed(1)} ${unit}. ${LEVELS[p.level]}`)}></span>`).join('')}
        </div>
        <div class="line-dates"><span>${esc(first)}</span><span>average ${average.toFixed(1)}</span><span>${esc(last)}</span></div>
    </div>`;
}

export const levelLegend = (shown) => `<ul class="legend legend-inline">${Object.entries(LEVELS).filter(([level]) => shown.has(level)).map(([level, name]) => `<li><span class="point is-${level}" aria-hidden="true"></span>${name}</li>`).join('')}</ul>`;

/** One small box that follows whatever has `data-tip`. */
export function initTips() {
    const box = document.createElement('div');
    box.className = 'tip';
    box.setAttribute('aria-hidden', 'true');
    document.body.appendChild(box);
    const show = (mark) => {
        if (!mark) { box.classList.remove('is-visible'); return; }
        box.textContent = mark.dataset.tip;
        const [r, own] = [mark.getBoundingClientRect(), box.getBoundingClientRect()];
        const left = Math.min(Math.max(r.left + r.width / 2 - own.width / 2, 8), innerWidth - own.width - 8);
        box.style.transform = `translate(${left}px, ${r.top - own.height - 8 > 70 ? r.top - own.height - 8 : r.bottom + 8}px)`;
        box.classList.add('is-visible');
    };
    const markOf = (e) => e.target.closest?.('[data-tip]');
    document.addEventListener('pointerover', e => show(markOf(e)));
    document.addEventListener('focusin', e => show(markOf(e)));
    document.addEventListener('focusout', () => show(null));
    document.addEventListener('scroll', () => show(null), { passive: true, capture: true });
}
