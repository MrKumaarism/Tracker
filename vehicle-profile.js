/* ═══════════════════════════════════════════════════════
   What a vehicle's profile shows below its settings: figures per tracking
   period, the fuel-cycle history, and what can be done with the vehicle.

   Only turns data into markup. Everything that comes from a person or a file
   goes through `esc`; saving and deleting stay in app.js.
   ═══════════════════════════════════════════════════════ */

import { fuelUnit } from './fuel-cycles.js';

const CYCLES_SHOWN = 12;
const LABEL = 'label';
const HINT = 'hint';
const MODE_NAMES = { trip: 'Trip meter', odometer: 'Odometer' };

const figure = (label, value, tone = 'text-on-surface') => `<div class="flex flex-col gap-[2px]">
        <span class="${LABEL}">${label}</span><span class="text-lg font-bold ${tone}">${value}</span>
    </div>`;

function cycleRow(e, { esc, number, date }) {
    const unit = fuelUnit(e.fuelType);
    const result = {
        completed: () => `<b>${number(e.distanceDriven)} km</b>${e.costPerKm ? ` · ₹${e.costPerKm.toFixed(2)}/km` : ''}${e.mileage ? ` · ${e.mileage.toFixed(1)} km/${unit}` : ''}`,
        unmeasured: () => 'Distance unknown',
        pending: () => '<span class="text-tertiary">Waiting for the next fill</span>',
    }[e.status];
    return `<li class="flex items-baseline justify-between gap-md py-xs border-t border-outline-variant/40 text-xs text-on-surface-variant">
        <span class="whitespace-nowrap">${esc(date(e.date))}</span>
        <span class="text-right">₹${number(e.spent)} ${esc(e.fuelType)} · ${result ? result() : ''}</span>
    </li>`;
}

export function periodHtml(p, format) {
    const { esc, number, date } = format;
    const range = p.start ? `${esc(date(p.start))}${p.isCurrent ? ' to now' : p.end ? ` to ${esc(date(p.end))}` : ''}` : 'No fills yet';
    const facts = [MODE_NAMES[p.mode], p.baseline !== null && `Starting odometer ${number(p.baseline)} km`, `${p.count} ${p.count === 1 ? 'fill' : 'fills'}`].filter(Boolean);
    const fuels = p.fuels.map(f => `<li class="flex items-baseline justify-between gap-md text-sm"><span class="text-on-surface font-semibold">${esc(f.fuel)}</span>
        <span class="text-on-surface-variant text-right">₹${number(f.spent)} · ${number(f.qty)} ${fuelUnit(f.fuel)}${f.mileage ? ` · <b class="whitespace-nowrap">est. ${f.mileage.toFixed(1)} km/${fuelUnit(f.fuel)}</b>` : ''}</span></li>`).join('');
    const notes = [
        p.doubtful > 0 && `${p.doubtful} ${p.doubtful === 1 ? 'tank looks' : 'tanks look'} wrong and ${p.doubtful === 1 ? 'is' : 'are'} left out of cost per km and mileage. Insights shows which.`,
        p.driven > 0 && `The odometer shows ${number(p.driven)} km since tracking began. Cost and km per unit use only the distance measured between fills.`,
        p.cost?.extraSpent > 0 && `With the additional fuel: about ₹${p.cost.combinedPerKm.toFixed(2)}/km (estimate).`,
        p.activeSpent > 0 && `₹${number(p.activeSpent)} is waiting for the next fill and not measured yet.`,
        p.unmeasuredSpent > 0 && `₹${number(p.unmeasuredSpent)} was driven over an unknown distance and is left out of ₹/km.`,
    ].filter(Boolean).map(n => `<p class="${HINT}">${n}</p>`).join('');
    const cycles = p.cycles.slice(0, CYCLES_SHOWN).map(e => cycleRow(e, format)).join('');
    const more = p.cycles.length > CYCLES_SHOWN ? `<p class="${HINT} pt-xs">${p.cycles.length - CYCLES_SHOWN} older ones are in Insights.</p>` : '';

    return `<div class="panel flex flex-col gap-md">
        <div class="flex flex-col">
            <span class="text-sm font-bold text-on-surface">${range}</span>
            <span class="${HINT}">${facts.map(esc).join(' · ')}</span>
        </div>
        ${p.count ? `<div class="flex flex-wrap gap-x-xl gap-y-md">
            ${figure('Spent', `₹${number(p.spent)}`, 'text-money')}
            ${figure('Measured', p.km > 0 ? `${number(p.km)} km` : '—')}
            ${figure('Cost per km', p.cost ? `₹${p.cost.perKm.toFixed(2)}` : '—')}
        </div>
        <ul class="flex flex-col gap-xs">${fuels}</ul>${notes}` : ''}
        ${cycles ? `<details class="fold"><summary>Fuel cycles (${p.cycles.length})</summary><ul>${cycles}</ul>${more}</details>` : ''}
    </div>`;
}

export function trackingHtml(summaries, format) {
    const [current, ...past] = summaries;
    const history = past.length ? `<details class="fold"><summary>Earlier periods (${past.length})</summary>
        <div class="flex flex-col gap-md">${past.map(p => periodHtml(p, format)).join('')}</div></details>` : '';
    return periodHtml(current, format) + history;
}

const ACTIONS = {
    fresh: ['restart_alt', 'Start Fresh', 'Begin a new tracking period. Everything logged so far stays.'],
    undoFresh: ['undo', 'Undo Start Fresh', 'Nothing is logged in this period yet, so you can go back to the previous one.'],
    archive: ['inventory_2', 'Archive', 'For a vehicle you sold or no longer use. It leaves the fuel form and keeps its history.'],
    restore: ['unarchive', 'Restore', 'Put this vehicle back on the fuel form, with its history.'],
    reset: ['delete_sweep', 'Reset Data', 'Delete fills of this vehicle and keep its profile.'],
    remove: ['delete_forever', 'Delete Permanently', 'Delete this vehicle and all of its fills, here and in your account.'],
};

export function actionsHtml(names, isDangerous) {
    const tone = isDangerous ? 'row-danger' : '';
    return names.map((name) => {
        const [icon, title, about] = ACTIONS[name];
        return `<button type="button" data-lifecycle="${name}" class="row ${tone}">
            <span class="icon text-[22px] shrink-0" data-icon="${icon}" aria-hidden="true"></span>
            <span class="flex flex-col"><span class="text-sm font-bold">${title}</span><span class="${HINT}">${about}</span></span>
        </button>`;
    }).join('');
}
