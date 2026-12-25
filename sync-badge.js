/* ═══════════════════════════════════════════════════════
   The small pill that says where your data is. Shared by both pages.

   "Saved" always means saved on this device. This pill only appears when the
   cloud copy is behind, and says so without blocking anything.
   ═══════════════════════════════════════════════════════ */

// A normal upload takes a second or two; only mention it when it drags on.
const SLOW_SYNC_MS = 10000;

/** Wording for the Data page, where the state is always shown. */
export function describeSync({ state, waiting }) {
    return {
        local: 'This device',
        undecided: 'Waiting for your choice',
        failed: 'Sync problem',
        pending: `${waiting} waiting to sync`,
        connecting: 'This device + Google',
        synced: 'Synced with Google',
    }[state];
}

export function initSyncBadge({ getStatus, onRetry }) {
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'offline-badge';
    badge.innerHTML = '<span class="material-symbols-outlined text-[16px]" aria-hidden="true"></span><span></span>';
    const [icon, text] = badge.children;
    document.body.appendChild(badge);
    badge.addEventListener('click', onRetry);

    let slowTimer = null;
    let slow = false;

    function message() {
        const { state, waiting } = getStatus();
        if (state === 'failed') return ['sync_problem', 'Saved here, not synced. Tap to retry'];
        if (state === 'undecided') return ['help', 'Choose where saved entries go'];
        if (!navigator.onLine) {
            return ['cloud_off', state === 'local' ? 'Offline — saved here' : 'Offline — saved here, will sync'];
        }
        if (state === 'pending' && slow) return ['cloud_upload', `${waiting} waiting to sync`];
        return null;
    }

    function paint() {
        const { state } = getStatus();
        if (state !== 'pending') {
            clearTimeout(slowTimer);
            slowTimer = null;
            slow = false;
        } else if (!slowTimer) {
            slowTimer = setTimeout(() => { slow = true; paint(); }, SLOW_SYNC_MS);
        }
        const shown = message();
        badge.classList.toggle('is-visible', Boolean(shown));
        if (shown) [icon.textContent, text.textContent] = shown;
    }

    window.addEventListener('online', paint);
    window.addEventListener('offline', paint);
    paint();
    return paint;
}
