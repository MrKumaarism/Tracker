/* ═══════════════════════════════════════════════════════
   The small pill that says where your data is. Shared by both pages.

   "Saved" always means saved on this device. This pill only appears when the
   cloud copy is behind, and says so without blocking anything.
   ═══════════════════════════════════════════════════════ */

// A normal upload takes a second or two; only mention it when it drags on.
const SLOW_SYNC_MS = 10000;

/** Wording for the Data page, where the state is always shown. */
export function describeSync({ state, waiting, isChecking, isAccountCopy, isOffline }) {
    const usesAccount = state !== 'local' || isChecking;
    if (isOffline && usesAccount && state !== 'undecided') return waiting ? `Offline, ${waiting} waiting to sync` : 'Offline, will sync later';
    return {
        local: isChecking ? 'Connecting to your account' : isAccountCopy ? 'Session ended, account copy not syncing' : 'This device only',
        undecided: 'Waiting for your choice',
        failed: 'Sync problem',
        pending: `${waiting} waiting to sync`,
        connecting: 'Connecting to your account',
        synced: 'Synced with Google',
    }[state];
}

/** Where the data is kept, for the Data page. settingsSync: do vehicles and cities reach the account? */
export function describePrivacy({ signedIn, email, isAccountCopy, hasHidden, settingsSync }) {
    if (!signedIn && isAccountCopy) return 'Your Google session ended. This is the account\'s copy on this device: new entries are added to it and sync when you sign in again.';
    if (!signedIn) return 'Your data is saved on this device only, and everything works without an account. Clearing the browser\'s data deletes it, so save a Full Backup now and then. Signing in is optional and keeps a copy in your Google account.' + (hasHidden ? ' The account that logged out here is hidden until it signs in again.' : '');
    const who = email ? `Signed in as ${email}. ` : '';
    if (settingsSync) return who + 'Your fuel entries, items, vehicles and fuel cities are saved on this device and copied to your account, stored with Google Firebase.';
    const synced = who + 'Your fuel entries and items are saved on this device and copied to your account, stored with Google Firebase.';
    return settingsSync === false ? `${synced} Vehicles and fuel cities are saved on this device only; a backup includes them.` : synced;
}

// Who is signed in is only known a moment after the page opens. Until then the
// buttons show what was true last time, so they do not change under a finger.
const SIGNED_IN_KEY = 'tracker_signed_in';
export const wasSignedIn = () => localStorage.getItem(SIGNED_IN_KEY) === '1';

export function rememberSignIn(isSignedIn) {
    try {
        localStorage.setItem(SIGNED_IN_KEY, isSignedIn ? '1' : '0');
    } catch (err) {
        console.error('Sign-in state not remembered:', err);
    }
}

// Set when the person logs out, not when a session ends by itself: only then
// is the account's copy put out of sight, on both pages.
const LOGGED_OUT_KEY = 'tracker_logged_out';
export const loggedOutAccount = () => localStorage.getItem(LOGGED_OUT_KEY);
export const isLoggedOut = (uid) => Boolean(uid) && localStorage.getItem(LOGGED_OUT_KEY) === uid;
export function noteLogOut(uid) {
    if (uid) localStorage.setItem(LOGGED_OUT_KEY, uid);
    else localStorage.removeItem(LOGGED_OUT_KEY);
}

/** Asks the browser not to clear this device's only copy when space runs low. */
export function keepStorage() {
    navigator.storage?.persist?.().catch(err => console.warn('Storage may be cleared by the browser:', err));
}

export function initSyncBadge({ getStatus, onRetry }) {
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'offline-badge';
    badge.innerHTML = '<span class="icon" aria-hidden="true"></span><span></span>';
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
        for (const el of document.querySelectorAll('[data-storage-state]')) el.textContent = describeSync(getStatus());
        if (state !== 'pending') {
            clearTimeout(slowTimer);
            slowTimer = null;
            slow = false;
        } else if (!slowTimer) {
            slowTimer = setTimeout(() => { slow = true; paint(); }, SLOW_SYNC_MS);
        }
        const shown = message();
        badge.classList.toggle('is-visible', Boolean(shown));
        if (shown) [icon.dataset.icon, text.textContent] = shown;
    }

    window.addEventListener('online', paint);
    window.addEventListener('offline', paint);
    paint();
    return paint;
}
