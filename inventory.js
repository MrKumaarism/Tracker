import { initializeApp } from "./vendor/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "./vendor/firebase-auth.js";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager } from "./vendor/firebase-firestore.js";
import { createStore, createSync, nextStamp } from "./sync-core.js";
import { cloudList } from "./cloud-list.js";
import { balance, dial, takeaway, initTips } from "./charts.js";
import { initSyncBadge, wasSignedIn, rememberSignIn, isLoggedOut, noteLogOut, keepStorage } from "./sync-badge.js";

// ponytail: config duplicated from app.js on purpose — fuel tracker stays untouched.
const firebaseConfig = {
  apiKey: "AIzaSyDDI6XzGK9BMwpD6U9e1SMk8QiH9INyo6w",
  authDomain: "fuel-tracker-d77f5.firebaseapp.com",
  projectId: "fuel-tracker-d77f5",
  storageBucket: "fuel-tracker-d77f5.firebasestorage.app",
  messagingSenderId: "225380767873",
  appId: "1:225380767873:web:0d5cd443123e16fffa9580",
  measurementId: "G-811Z91PTSW"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
// Offline storage. enableIndexedDbPersistence() was the old API and it fails
// with "failed-precondition" the moment a second tab is open, leaving that tab
// with no offline cache at all — silently, because the rejection was only
// warned about. persistentLocalCache with the multi-tab manager is the
// supported replacement and shares one IndexedDB cache across every open tab.
const dbFirestore = initializeFirestore(app, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});

/* ═══════════════════════════════════════════════════════
   Personal Inventory — price history, not expense tracking.
   Collection: users/{uid}/purchases
   ═══════════════════════════════════════════════════════ */

    // ─── Constants ───
    const LS_KEY = 'inventory_purchases';
    // Seeds for the suggestion lists. Both fields are free text — anything you
    // type becomes a suggestion for next time.
    const SEED_CATEGORIES = ['Produce', 'Dairy', 'Grains', 'Meat', 'Pantry', 'Frozen',
                             'Beverages', 'Household', 'Personal Care', 'Other'];
    const SEED_UNITS = ['piece', 'pack', '100g', '250g', '500g', 'kg', '250ml', '500ml', 'L', 'dozen'];
    // Warn (never block) when a price is wildly off the last one — usually a wrong unit.
    const PRICE_SANITY_FACTOR = 2;
    // How long the button holds its ✓ Saved state before going back to Save.
    const SAVED_MS = 1400;
    const LOOKUP_ROWS = 3;
    // Most suggestions shown at once. Longer than this and the list covers the
    // form on a phone instead of helping.
    const SUGGEST_MAX = 8;
    const SEARCH_DEBOUNCE_MS = 150;

    // Typing-effect placeholder
    const PLACEHOLDER_EXAMPLES = ['Milk', 'Rice', 'Dhaniya', 'Toor Dal', 'Amul Butter', 'Onion'];
    const TYPE_MS = 90, DELETE_MS = 45, HOLD_MS = 1400;

    // ─── State ───
    let purchases = [];
    let currentUser = null;
    let unsubscribeSnapshot = null;
    let editingId = null;
    let activeCategory = 'All';
    let searchTerm = '';
    let sortKey = 'purchased';
    let sortDir = 'desc';
    let searchTimer = null;

    // ─── Storage & sync ───
    // Same rules as the fuel page: this device first, then the cloud.
    const store = createStore({
        storage: localStorage,
        key: LS_KEY,
        derive: (rows) => rows.map(p => (p.id ? p : { ...p, id: generateId() })),
    });
    const cloud = cloudList(dbFirestore, 'purchases', () => currentUser.uid);
    const sync = createSync({
        store,
        write: cloud.write,
        remove: cloud.remove,
        markers: true,
        onEvent: handleSyncEvent,
        askToAdopt: (count, reply) => showConfirm(
            `This device has ${count} ${count === 1 ? 'purchase' : 'purchases'} not in ${currentUser.email || 'this Google account'}. Add ${count === 1 ? 'it' : 'them'} to this account? Kept separate, ${count === 1 ? 'it stays' : 'they stay'} on this device, ${count === 1 ? 'shows' : 'show'} again when you log out, and can be added later in the Settings of Fuel.`,
            () => reply(true),
            { yes: 'Add', no: 'Keep separate', onCancel: () => reply(false), destructive: false },
        ),
    });
    let paintSyncBadge = () => {};
    let renderedRows = null;

    // ─── DOM Helpers ───
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => document.querySelectorAll(s);

    // ─── DOM Refs ───
    const form          = $('#invForm');
    const editIdInput   = $('#invEditId');
    const storeInput    = $('#invStore');
    const itemRows      = $('#itemRows');
    const rowTemplate   = $('#itemRowTemplate');
    const addItemBtn    = $('#addItemBtn');
    const submitText    = $('#invSubmitText');
    const submitBtn     = $('#invSubmitBtn');
    const cancelEditBtn = $('#invCancelEdit');
    const itemCount     = $('#invItemCount');
    const searchInput   = $('#invSearch');
    const filterBar     = $('#invFilters');
    const sortMobile    = $('#invSortMobile');
    const tableBody     = $('#dashTableBody');
    const dashCards     = $('#dashCards');
    const dashEmpty     = $('#dashEmpty');
    const dashCount     = $('#dashCount');
    const statProducts  = $('#stat-products');
    const statEntries   = $('#stat-entries');
    const statCategories = $('#stat-categories');
    const sidebarLoginBtn = $('#sidebarLoginBtn');
    const mobileLoginBtn  = $('#mobileLoginBtn');

    // ═══════════════════════════════════════════════════════
    //  PURE LOGIC
    // ═══════════════════════════════════════════════════════

    /** Normalise a typed name so spelling/case variants group together. */
    function slug(name) {
        return String(name).toLowerCase().trim()
            .replace(/[^a-z0-9\s]/g, '')
            .replace(/\s+/g, '-');
    }

    /** Title-case a typed label so "dairy" and "Dairy" stay one bucket. */
    function normaliseLabel(value) {
        return String(value).trim().replace(/\s+/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase());
    }

    /**
     * Purchase timestamp in epoch ms.
     * Rows written before auto-timestamping carry an ISO date string instead;
     * noon avoids the UTC-midnight rollover that shifts the day east of GMT.
     */
    function stampOf(entry) {
        if (typeof entry.purchasedAt === 'number') return entry.purchasedAt;
        const parsed = Date.parse(String(entry.purchaseDate) + 'T12:00:00');
        return Number.isNaN(parsed) ? (entry.createdAt ?? 0) : parsed;
    }

    /** Price in rupees. `unitPrice` is the pre-rename field name. */
    function priceOf(entry) {
        return typeof entry.price === 'number' ? entry.price : (entry.unitPrice ?? 0);
    }

    /**
     * Attach each entry's previous purchase of the same product.
     * One pass per product, so the whole table is annotated in O(n log n).
     */
    function annotate(entries) {
        const byProduct = new Map();
        for (const entry of entries) {
            const bucket = byProduct.get(entry.productKey) ?? [];
            byProduct.set(entry.productKey, [...bucket, entry]);
        }

        const previousOf = new Map();
        for (const [, rows] of byProduct) {
            const oldestFirst = [...rows].sort((a, b) => stampOf(a) - stampOf(b));
            oldestFirst.forEach((entry, i) => {
                if (i > 0) previousOf.set(entry.id, oldestFirst[i - 1]);
            });
        }

        return entries.map((entry) => {
            const previous = previousOf.get(entry.id) ?? null;
            const price = priceOf(entry);
            const was = previous ? priceOf(previous) : null;
            return {
                ...entry,
                price,
                stamp: stampOf(entry),
                previous,
                previousPrice: was,
                previousStamp: previous ? stampOf(previous) : null,
                deltaPct: was ? ((price - was) / was) * 100 : null,
            };
        });
    }

    /** Every purchase of one product, newest first, plus summary stats. */
    function historyFor(productKey) {
        if (!productKey) return null;

        const rows = purchases.filter(p => p.productKey === productKey);
        if (!rows.length) return null;

        const newestFirst = [...rows].sort((a, b) => stampOf(b) - stampOf(a));
        const prices = newestFirst.map(priceOf);
        const recent = prices.slice(0, 3);
        const cheapest = newestFirst.reduce((best, r) =>
            priceOf(r) < priceOf(best) ? r : best);

        return {
            rows: newestFirst,
            latest: newestFirst[0],
            count: newestFirst.length,
            min: Math.min(...prices),
            max: Math.max(...prices),
            avg3: recent.reduce((sum, p) => sum + p, 0) / recent.length,
            cheapestStore: cheapest.store,
            sparkline: prices.slice(0, 12).reverse(),
        };
    }

    /** Search across product, category, and store. */
    function matchesSearch(entry, term) {
        if (!term) return true;
        return [entry.productName, entry.category, entry.store, entry.notes]
            .some(v => String(v ?? '').toLowerCase().includes(term));
    }

    function sortEntries(entries, key, dir) {
        const factor = dir === 'asc' ? 1 : -1;
        const value = {
            product: e => e.productName.toLowerCase(),
            category: e => String(e.category ?? '').toLowerCase(),
            unit: e => String(e.unit ?? '').toLowerCase(),
            price: e => e.price,
            purchased: e => e.stamp,
        }[key] ?? (e => e.stamp);

        return [...entries].sort((a, b) => {
            const x = value(a), y = value(b);
            if (x < y) return -1 * factor;
            if (x > y) return 1 * factor;
            return stampOf(b) - stampOf(a); // stable-ish tiebreak: newest first
        });
    }

    /** Seed values plus everything already used, deduped and sorted. */
    function suggestionsFor(field, seeds = []) {
        const used = purchases.map(p => p[field]).filter(Boolean);
        return [...new Set([...seeds, ...used])].sort((a, b) => a.localeCompare(b));
    }

    // ═══════════════════════════════════════════════════════
    //  INIT
    // ═══════════════════════════════════════════════════════
    function init() {
        initSyncStatus();
        readStateFromUrl();
        attachSuggest(storeInput, SUGGEST.store);
        addItemRow();
        bindEvents();
        initNavigation();
        if (location.hash === '#log') navigate('log');
        initTips();
        initAuth();
        $('main').classList.remove('is-loading');
        if (new URLSearchParams(location.search).has('selfcheck')) selfCheck();
    }

    /** Search, filter, and sort live in the URL so a view survives reload. */
    function readStateFromUrl() {
        const params = new URLSearchParams(location.search);
        searchTerm = (params.get('q') || '').toLowerCase().trim();
        activeCategory = params.get('cat') || 'All';

        const [key, dir] = (params.get('sort') || 'purchased:desc').split(':');
        sortKey = key || 'purchased';
        sortDir = dir === 'asc' ? 'asc' : 'desc';

        searchInput.value = params.get('q') || '';
        sortMobile.value = `${sortKey}:${sortDir}`;
    }

    function writeStateToUrl() {
        const params = new URLSearchParams();
        if (searchTerm) params.set('q', searchTerm);
        if (activeCategory !== 'All') params.set('cat', activeCategory);
        if (sortKey !== 'purchased' || sortDir !== 'desc') params.set('sort', `${sortKey}:${sortDir}`);

        const query = params.toString();
        history.replaceState(null, '', query ? `?${query}` : location.pathname);
    }

    // ═══════════════════════════════════════════════════════
    //  TYPING-EFFECT PLACEHOLDER
    // ═══════════════════════════════════════════════════════

    /**
     * Cycles an example product through the placeholder, one character at a
     * time. Returns a stop function.
     * setTimeout rather than rAF: this is a ~90ms cadence, and timers throttle
     * in a hidden tab for free.
     */
    function typingPlaceholder(input, examples) {
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            input.placeholder = `Type '${examples[0]}'...`;
            return () => {};
        }

        let timer = null, word = 0, chars = 0, deleting = false;

        const tick = () => {
            const example = examples[word % examples.length];
            chars += deleting ? -1 : 1;
            input.placeholder = `Type '${example.slice(0, chars)}'...`;

            let delay = deleting ? DELETE_MS : TYPE_MS;
            if (!deleting && chars === example.length) {
                deleting = true;
                delay = HOLD_MS;
            } else if (deleting && chars === 0) {
                deleting = false;
                word++;
                delay = TYPE_MS * 2;
            }
            timer = setTimeout(tick, delay);
        };

        tick();
        return () => { clearTimeout(timer); timer = null; };
    }

    /**
     * Animate exactly one product field — the first empty one. Several fields
     * typing at once is noise, and a moving placeholder under a live cursor
     * reads as broken.
     */
    function refreshPlaceholderAnimation() {
        const rows = [...itemRows.children];

        for (const row of rows) {
            const input = row.querySelector('.row-product');
            const isTarget = row === rows.find(r => !r.querySelector('.row-product').value)
                && document.activeElement !== input;

            if (isTarget && !input._stopTyping) {
                input._stopTyping = typingPlaceholder(input, PLACEHOLDER_EXAMPLES);
            } else if (!isTarget && input._stopTyping) {
                input._stopTyping();
                input._stopTyping = null;
                input.placeholder = '';
            }
        }
    }

    // ═══════════════════════════════════════════════════════
    //  ITEM ROWS
    // ═══════════════════════════════════════════════════════
    function addItemRow(values = null) {
        const row = rowTemplate.content.firstElementChild.cloneNode(true);
        const product = row.querySelector('.row-product');

        if (values) {
            product.value = values.productName || '';
            row.querySelector('.row-category').value = values.category || '';
            row.querySelector('.row-unit').value = values.unit || '';
            row.querySelector('.row-price').value = priceOf(values) || '';
            row.querySelector('.row-notes').value = values.notes || '';
        }

        attachSuggest(product, SUGGEST.product);
        attachSuggest(row.querySelector('.row-category'), SUGGEST.category);
        attachSuggest(row.querySelector('.row-unit'), SUGGEST.unit);

        product.addEventListener('input', () => {
            stopTypingOn(product);
            smartLookup(row);
        });
        product.addEventListener('change', () => smartLookup(row));
        product.addEventListener('focus', () => stopTypingOn(product));
        product.addEventListener('blur', refreshPlaceholderAnimation);
        row.querySelector('.row-price').addEventListener('input', updateItemCount);
        row.querySelector('.row-remove').addEventListener('click', () => removeItemRow(row));

        itemRows.appendChild(row);
        refreshRowChrome();
        refreshPlaceholderAnimation();
        return row;
    }

    function stopTypingOn(input) {
        if (!input._stopTyping) return;
        input._stopTyping();
        input._stopTyping = null;
        input.placeholder = '';
    }

    function removeItemRow(row) {
        // Never leave the form with nothing to fill in.
        if (itemRows.children.length === 1) {
            row.querySelectorAll('input').forEach(i => { i.value = ''; });
            row.querySelector('.row-lookup').classList.add('hidden');
        } else {
            row.remove();
        }
        refreshRowChrome();
        refreshPlaceholderAnimation();
        updateItemCount();
    }

    /** Renumber rows, hide the remove button when only one row is left. */
    function refreshRowChrome() {
        const rows = [...itemRows.children];
        rows.forEach((row, i) => {
            row.querySelector('.row-label').textContent = `Item ${i + 1}`;
            row.querySelector('.row-remove').classList.toggle('invisible', rows.length === 1);
        });
        submitText.textContent = editingId ? 'Update'
            : rows.length > 1 ? `Save all (${rows.length})`
            : 'Save';
    }

    function readRow(row) {
        return {
            productName: row.querySelector('.row-product').value.trim(),
            category: row.querySelector('.row-category').value.trim(),
            unit: row.querySelector('.row-unit').value.trim(),
            price: row.querySelector('.row-price').value.trim(),
            notes: row.querySelector('.row-notes').value.trim(),
            el: row,
        };
    }

    function updateItemCount() {
        const filled = [...itemRows.children]
            .map(readRow)
            .filter(r => parseFloat(r.price) > 0).length;
        itemCount.textContent = filled ? `${filled} item${filled > 1 ? 's' : ''} ready` : '';
    }

    // ═══════════════════════════════════════════════════════
    //  SUGGESTIONS
    // ═══════════════════════════════════════════════════════
    // Read live off `purchases`, so a product typed a moment ago is offered on
    // the next row without a re-render.
    const SUGGEST = {
        product:  () => [...new Map(purchases.map(p => [p.productKey, p.productName])).values()]
                            .filter(Boolean).sort((a, b) => a.localeCompare(b)),
        category: () => suggestionsFor('category', SEED_CATEGORIES),
        unit:     () => suggestionsFor('unit', SEED_UNITS),
        store:    () => suggestionsFor('store'),
    };

    /**
     * Turn a text input into a combo box: every past value on focus, filtered
     * as you type, tap or arrow-key to fill.
     * The input's parent is the <label>, which becomes the positioning context.
     */
    function attachSuggest(input, getValues) {
        const holder = input.parentElement;
        holder.style.position = 'relative';

        const list = document.createElement('ul');
        list.className = 'suggest-list hidden';
        list.setAttribute('role', 'listbox');
        holder.appendChild(list);

        let items = [];
        let active = -1;

        function close() {
            list.classList.add('hidden');
            list.innerHTML = '';
            items = [];
            active = -1;
        }

        function paint() {
            list.innerHTML = items.map((v, i) =>
                `<li role="option" aria-selected="${i === active}" data-i="${i}" class="suggest-item${i === active ? ' active' : ''}">${escapeHtml(v)}</li>`
            ).join('');
        }

        function open() {
            const term = input.value.trim().toLowerCase();
            const all = getValues();
            const hits = term ? all.filter(v => v.toLowerCase().includes(term)) : all;

            // Nothing to offer when the field already holds the only match.
            if (hits.length === 1 && hits[0].toLowerCase() === term) return close();
            if (!hits.length) return close();

            items = hits.slice(0, SUGGEST_MAX);
            active = -1;
            paint();
            list.classList.remove('hidden');
        }

        function choose(i) {
            if (!items[i]) return;
            input.value = items[i];
            close();
            // Let the row's own listeners (smart lookup, item count) react.
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
        }

        input.addEventListener('focus', open);
        input.addEventListener('input', open);
        // A tap on the list blurs the input first, so closing has to wait.
        input.addEventListener('blur', () => setTimeout(close, 150));

        input.addEventListener('keydown', (e) => {
            if (list.classList.contains('hidden')) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const step = e.key === 'ArrowDown' ? 1 : -1;
                active = active < 0
                    ? (step === 1 ? 0 : items.length - 1)
                    : (active + step + items.length) % items.length;
                paint();
                list.children[active]?.scrollIntoView({ block: 'nearest' });
            } else if (e.key === 'Enter' && active >= 0) {
                e.preventDefault();
                choose(active);
            } else if (e.key === 'Escape') {
                close();
            }
        });

        // pointerdown beats blur, so the choice is not lost on touch.
        list.addEventListener('pointerdown', (e) => {
            const li = e.target.closest('[data-i]');
            if (!li) return;
            e.preventDefault();
            choose(Number(li.dataset.i));
        });
    }

    // ═══════════════════════════════════════════════════════
    //  SMART LOOKUP
    // ═══════════════════════════════════════════════════════
    function smartLookup(row) {
        const panel = row.querySelector('.row-lookup');
        const history = historyFor(slug(row.querySelector('.row-product').value));

        if (!history) {
            panel.classList.add('hidden');
            panel.innerHTML = '';
            return;
        }

        // Prefill blanks only — never clobber something already typed.
        const categoryEl = row.querySelector('.row-category');
        const unitEl = row.querySelector('.row-unit');
        if (!categoryEl.value) categoryEl.value = history.latest.category || '';
        if (!unitEl.value) unitEl.value = history.latest.unit || '';

        const lines = history.rows.slice(0, LOOKUP_ROWS).map((entry, i) => `
            <div class="flex items-baseline justify-between gap-sm text-xs whitespace-nowrap">
                <span class="font-bold text-on-surface-variant w-14 shrink-0">${i === 0 ? 'Last' : 'Before'}</span>
                <span class="font-bold text-on-surface">₹${fmt(priceOf(entry))}${entry.unit ? ` <span class="font-normal text-on-surface-variant">/ ${escapeHtml(entry.unit)}</span>` : ''}</span>
                <span class="text-on-surface-variant ml-auto">${formatStamp(stampOf(entry))}</span>
                ${entry.store ? `<span class="text-on-surface-variant truncate max-w-[8rem]">${escapeHtml(entry.store)}</span>` : ''}
            </div>`).join('');

        panel.innerHTML = `
            <div class="flex items-center justify-between gap-sm">
                <span class="text-xs font-bold text-on-surface">
                    ${escapeHtml(history.latest.productName)} · bought ${history.count} ${history.count === 1 ? 'time' : 'times'}
                </span>
                <span class="text-on-surface-variant">${sparkline(history.sparkline)}</span>
            </div>
            <div class="flex flex-col gap-1">${lines}</div>
            <div class="flex flex-wrap gap-x-md gap-y-1 label">
                <span>Low ₹${fmt(history.min)}</span>
                <span>High ₹${fmt(history.max)}</span>
                <span>Avg3 ₹${fmt(history.avg3)}</span>
                ${history.cheapestStore ? `<span>Cheapest ${escapeHtml(history.cheapestStore)}</span>` : ''}
            </div>`;
        panel.classList.remove('hidden');
    }

    // ═══════════════════════════════════════════════════════
    //  AUTH + DATA
    // ═══════════════════════════════════════════════════════
    /** Whatever was being asked, typed or searched was about the account before. */
    function closeAccountWork() {
        $('#confirmOverlay').classList.add('hidden');
        $('#confirmYes').onclick = $('#confirmNo').onclick = null;
        $('#toast').classList.remove('toast-show');
        clearTimeout(searchTimer);
        searchTerm = searchInput.value = '';
        activeCategory = 'All';
        writeStateToUrl();
        resetForm();
    }

    let accountKnown = false;    // has Google said who is signed in yet?
    function initAuth() {
        // What is on this device shows at once; the account catches up after.
        updateAuthUI(wasSignedIn());
        if (isLoggedOut(store.owner())) store.signedOut({ hide: true });
        showLocalData();
        onAuthStateChanged(auth, (user) => {
            rememberSignIn(Boolean(user));
            const isSwitch = accountKnown ? user?.uid !== currentUser?.uid
                : Boolean(user && store.owner() && !store.unclaimed() && store.owner() !== user.uid);
            accountKnown = true;
            if (isSwitch) closeAccountWork();
            if (unsubscribeSnapshot) unsubscribeSnapshot();
            unsubscribeSnapshot = null;
            sync.stop();
            currentUser = user;
            updateAuthUI();
            try {
                store.resolveOwner(user ? user.uid : null);
                if (user) { noteLogOut(null); sync.start(user.uid); }
                else store.signedOut({ hide: isLoggedOut(store.owner()) });
            } catch (err) {
                console.error('Could not prepare local data:', err);
                sync.stop();
                showToast('Could not open this account here: storage full?');
                return;
            }
            showLocalData();
            if (user) loadFirestoreData();
            // Signed out means this is the last synced copy on this device,
            // not the account. Say so — silence here looks like lost data.
            else if (purchases.length && store.hasAccount()) showToast('Your Google session ended. Showing this device\'s copy: sign in to sync');
        });
    }

    function showLocalData() {
        if (editingId) resetForm();
        purchases = store.rows();
        render();
        paintSyncBadge();
    }

    function handleSyncEvent(event) {
        if (event.type === 'owner') showLocalData();
        if (event.type === 'rows') {
            purchases = store.rows();
            // Snapshots also arrive when only the connection state changed.
            const now = JSON.stringify(purchases);
            if (now !== renderedRows) render();
            renderedRows = now;
            if (event.adopted) showToast(`Syncing ${event.adopted} ${event.adopted === 1 ? 'entry' : 'entries'} saved on this device`);
            else if (event.replaced) showToast(`${event.replaced} ${event.replaced === 1 ? 'entry has' : 'entries have'} a newer version from another device`);
        }
        paintSyncBadge();
    }

    function updateAuthUI(isSignedIn = Boolean(currentUser)) {
        const icon = isSignedIn ? 'logout' : 'login';
        if ($('#sidebarLoginText')) $('#sidebarLoginText').textContent = isSignedIn ? 'Logout' : 'Sign in with Google';
        if ($('#mobileLoginText')) $('#mobileLoginText').textContent = isSignedIn ? 'Logout' : 'Login';
        if ($('#sidebarLoginIcon')) $('#sidebarLoginIcon').dataset.icon = icon;
        if ($('#mobileLoginIcon')) $('#mobileLoginIcon').dataset.icon = icon;
    }

    async function handleLoginClick() {
        if (currentUser) {
            await logOut();
        } else {
            try {
                await signInWithPopup(auth, new GoogleAuthProvider());
                showToast('Logged in successfully');
            } catch (err) {
                showToast('Login failed: ' + err.message);
            }
        }
    }

    async function logOut() {
        const waiting = sync.status().state === 'undecided' ? 0 : sync.status().waiting;
        try {
            noteLogOut(currentUser.uid);
            await signOut(auth);
            showToast(waiting ? `Logged out. ${waiting} not uploaded yet: kept here until you sign in again` : 'Logged out. This account is hidden here until you sign in again');
        } catch (err) {
            noteLogOut(null);
            showToast('Logout failed: ' + err.message);
        }
    }

    function loadFirestoreData() {
        if (!currentUser) return;
        if (unsubscribeSnapshot) unsubscribeSnapshot();
        unsubscribeSnapshot = cloud.listen(sync);
    }

    /** Ask the server again: after a reconnect, a failure, or a tap on the badge. */
    function reconnect() {
        if (!currentUser) return;
        sync.retry();
        // Still waiting for an answer: the listener that asked is still open.
        if (sync.status().state === 'undecided' && unsubscribeSnapshot) return;
        loadFirestoreData();
    }

    /** Throws if this device cannot store the rows; the caller reports it. */
    function persistAll(entries) {
        purchases = sync.commit({ set: entries });
        render();
    }

    function removeEntry(id) {
        purchases = sync.commit({ del: [id] });
        render();
    }

    // ═══════════════════════════════════════════════════════
    //  NAVIGATION
    // ═══════════════════════════════════════════════════════
    function initNavigation() {
        $$('.nav-link').forEach(link =>
            link.addEventListener('click', () => navigate(link.dataset.page)));
        $$('.bottom-nav-link').forEach(link =>
            link.addEventListener('click', () => navigate(link.dataset.page)));
    }

    function navigate(page) {
        if (!page) return;
        const target = $(`#page-${page}`);
        if (!target) return;

        $$('.page-section').forEach(s => s.classList.add('hidden'));
        target.classList.remove('hidden');
        target.style.animation = 'none';
        target.offsetHeight; // reflow
        target.style.animation = '';

        $$('.nav-link').forEach(l => l.classList.toggle('active', l.dataset.page === page));
        $$('.bottom-nav-link').forEach(l => l.classList.toggle('active', l.dataset.page === page));

        window.scrollTo(0, 0);
    }

    // ═══════════════════════════════════════════════════════
    //  EVENTS
    // ═══════════════════════════════════════════════════════
    function bindEvents() {
        form.addEventListener('submit', handleSubmit);
        cancelEditBtn.addEventListener('click', resetForm);
        addItemBtn.addEventListener('click', () => {
            const row = addItemRow();
            row.querySelector('.row-product').focus();
            row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });

        searchInput.addEventListener('input', (e) => {
            clearTimeout(searchTimer);
            const value = e.target.value.toLowerCase().trim();
            searchTimer = setTimeout(() => {
                searchTerm = value;
                writeStateToUrl();
                renderDashboard();
            }, SEARCH_DEBOUNCE_MS);
        });

        filterBar.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-cat]');
            if (!btn) return;
            activeCategory = btn.dataset.cat;
            writeStateToUrl();
            renderFilters();
            renderDashboard();
        });

        $$('.sort-btn').forEach(btn => btn.addEventListener('click', () => {
            const key = btn.dataset.sort;
            // Same column toggles direction; a new column starts descending.
            if (sortKey === key) {
                sortDir = sortDir === 'asc' ? 'desc' : 'asc';
            } else {
                sortKey = key;
                sortDir = key === 'product' || key === 'category' || key === 'unit' ? 'asc' : 'desc';
            }
            sortMobile.value = `${sortKey}:${sortDir}`;
            writeStateToUrl();
            renderDashboard();
        }));

        sortMobile.addEventListener('change', (e) => {
            [sortKey, sortDir] = e.target.value.split(':');
            writeStateToUrl();
            renderDashboard();
        });

        if (sidebarLoginBtn) sidebarLoginBtn.addEventListener('click', handleLoginClick);
        if (mobileLoginBtn) mobileLoginBtn.addEventListener('click', handleLoginClick);
    }

    // ═══════════════════════════════════════════════════════
    //  SAVE
    // ═══════════════════════════════════════════════════════
    // True while a save is in flight. Without it, tapping Save three times
    // before Firestore answers wrote three separate rows for one product —
    // buildEntry() mints a fresh id per call, so nothing downstream could
    // recognise them as the same purchase.
    let saving = false;

    function handleSubmit(e) {
        e.preventDefault();
        if (saving) return;

        const rows = [...itemRows.children].map(readRow);
        // A row with nothing in it is not an error — it is just an unused slot.
        const touched = rows.filter(r => r.productName || r.category || r.unit || r.price);

        if (!touched.length) return showToast('Add at least one item');

        // Validate at the boundary: a zero price poisons every average downstream.
        for (const [i, row] of touched.entries()) {
            const label = touched.length > 1 ? `Item ${i + 1}: ` : '';
            if (!row.productName) return failRow(row, `${label}product name required`);
            if (!row.category) return failRow(row, `${label}category required`);
            if (!row.unit) return failRow(row, `${label}unit required`);
            if (!(parseFloat(row.price) > 0)) return failRow(row, `${label}price must be greater than 0`);
        }

        const entries = touched.map(buildEntry);
        const odd = editingId ? [] : entries.map(oddPrice).filter(Boolean);

        if (odd.length) {
            showConfirm(`${odd.join('; ')}. Wrong unit? Save anyway?`, () => commit(entries));
            return;
        }

        commit(entries);
    }

    function failRow(row, message) {
        row.el.querySelector('.row-product').scrollIntoView({ behavior: 'smooth', block: 'center' });
        showToast(message);
    }

    function buildEntry(row) {
        const existing = editingId ? purchases.find(p => p.id === editingId) : null;
        // The timestamp is captured here, at save. There is no date input.
        const now = Date.now();

        return {
            ...existing,
            id: editingId || generateId(),
            purchasedAt: existing ? stampOf(existing) : now,
            createdAt: existing?.createdAt ?? now,
            updatedAt: nextStamp(existing),
            productKey: slug(row.productName),
            productName: row.productName,
            category: normaliseLabel(row.category),
            unit: row.unit,
            price: parseFloat(row.price),
            notes: row.notes,
            store: storeInput.value.trim(),
        };
    }

    /** Message describing a suspicious price, or null when it looks normal. */
    function oddPrice(entry) {
        const history = historyFor(entry.productKey);
        if (!history) return null;
        const last = priceOf(history.latest);
        const tooHigh = entry.price > last * PRICE_SANITY_FACTOR;
        const tooLow = entry.price < last / PRICE_SANITY_FACTOR;
        if (!tooHigh && !tooLow) return null;
        return `${entry.productName} ₹${fmt(entry.price)} vs last ₹${fmt(last)}`;
    }

    async function commit(entries) {
        if (saving) return;

        // Capture the comparison before the new rows land in `purchases`.
        const previous = entries.map(e => historyFor(e.productKey));
        const wasEditing = Boolean(editingId);

        saving = true;
        setSaveState('saving');

        try {
            await persistAll(entries);
        } catch (err) {
            console.error('Save failed:', err);
            setSaveState('idle');
            saving = false;
            showToast(err.code === 'permission-denied'
                ? 'Save blocked by Firestore rules — allow users/{uid}/purchases'
                : 'Save failed: ' + err.message);
            return;
        }

        keepStorage();
        showToast(saveMessage(entries, previous, wasEditing));
        resetForm();

        // Hold the confirmation on the button itself for a moment. The toast
        // alone was too easy to miss on a phone, which is what led to the
        // repeat taps in the first place.
        setSaveState('saved');
        setTimeout(() => {
            setSaveState('idle');
            saving = false;
            itemRows.querySelector('.row-product').focus();
        }, SAVED_MS);
    }

    /** Drives the submit button through idle → saving → saved. */
    function setSaveState(state) {
        submitBtn.disabled = state !== 'idle';
        submitBtn.setAttribute('aria-busy', String(state === 'saving'));
        submitBtn.classList.toggle('opacity-70', state === 'saving');
        submitBtn.classList.toggle('btn-primary', state !== 'saved');
        submitBtn.classList.toggle('btn-secondary', state === 'saved');

        if (state === 'saving') submitText.textContent = 'Saving...';
        else if (state === 'saved') submitText.textContent = 'Saved';
        // refreshRowChrome owns the idle label — it knows about "Save all (n)".
        else refreshRowChrome();
    }

    function saveMessage(entries, previous, wasEditing) {
        if (wasEditing) return 'Entry updated';

        if (entries.length === 1) {
            const [entry] = entries;
            const [history] = previous;
            if (!history) return `${entry.productName} logged — first purchase`;
            const last = priceOf(history.latest);
            const delta = ((entry.price - last) / last) * 100;
            const dir = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat vs';
            return `${entry.productName} ₹${fmt(entry.price)} — ${dir} ${Math.abs(delta).toFixed(1)}% from ₹${fmt(last)}`;
        }

        return `${entries.length} items logged`;
    }

    function startEdit(id) {
        const entry = purchases.find(p => p.id === id);
        if (!entry) return;

        editingId = id;
        editIdInput.value = id;
        storeInput.value = entry.store || '';

        // Editing touches exactly one entry, so collapse to a single row.
        itemRows.innerHTML = '';
        addItemRow(entry);
        addItemBtn.classList.add('hidden');
        cancelEditBtn.classList.remove('hidden');
        refreshRowChrome();
        updateItemCount();

        navigate('log');
        form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    function resetForm() {
        editingId = null;
        editIdInput.value = '';
        storeInput.value = '';
        itemRows.innerHTML = '';
        addItemRow();
        addItemBtn.classList.remove('hidden');
        cancelEditBtn.classList.add('hidden');
        refreshRowChrome();
        updateItemCount();
    }

    // ═══════════════════════════════════════════════════════
    //  RENDER
    // ═══════════════════════════════════════════════════════
    function render() {
        renderFilters();
        renderStats();
        renderMovers();
        renderDashboard();
    }

    function renderFilters() {
        const categories = ['All', ...suggestionsFor('category', SEED_CATEGORIES)];
        // A category can disappear when its last entry is deleted.
        if (!categories.includes(activeCategory)) activeCategory = 'All';

        filterBar.innerHTML = categories.map(c =>
            `<button type="button" data-cat="${escapeHtml(c)}" class="filter-pill ${c === activeCategory ? 'active' : ''}">${escapeHtml(c)}</button>`
        ).join('');
    }

    function renderStats() {
        statProducts.textContent = new Set(purchases.map(p => p.productKey)).size;
        statEntries.textContent = purchases.length;
        statCategories.textContent = new Set(purchases.map(p => p.category).filter(Boolean)).size;
    }

    const MOVERS_SHOWN = 6;

    /** Latest purchase of each product against the one before. A pack and a kilo cannot be compared. */
    function priceChanges(entries) {
        const newestFirst = annotate(entries).filter(e => e.productKey).sort((a, b) => b.stamp - a.stamp);
        const latest = [...new Map(newestFirst.reverse().map(e => [e.productKey, e])).values()];
        return latest.filter(e => e.deltaPct && e.previous.unit === e.unit)
            .sort((a, b) => Math.abs(b.deltaPct) - Math.abs(a.deltaPct));
    }

    /** Products bought at least twice in the same unit, by the direction of the last change. */
    function priceDirections(entries) {
        const latest = [...new Map(annotate(entries).filter(e => e.productKey).sort((a, b) => a.stamp - b.stamp).map(e => [e.productKey, e])).values()];
        const comparable = latest.filter(e => e.deltaPct !== null && e.previous.unit === e.unit);
        const count = (test) => comparable.filter(e => test(e.deltaPct)).length;
        return { dearer: count(d => d > 0), same: count(d => d === 0), cheaper: count(d => d < 0), single: latest.length - comparable.length };
    }

    function renderDial() {
        const { dearer, same, cheaper, single } = priceDirections(purchases);
        const part = (name, color, value, note) => ({ name, color, value, note, text: String(value) });
        $('#priceDial').innerHTML = purchases.length ? dial([
            part('Dearer than last time', '#F87171', dearer), part('Same price', '#94A3B8', same), part('Cheaper than last time', '#4ADE80', cheaper),
            part('Nothing to compare yet', '#475569', single, 'bought once, or in another pack size'),
        ], dearer || !cheaper ? { value: String(dearer), caption: dearer === 1 ? 'price went up' : 'prices went up' } : { value: String(cheaper), caption: cheaper === 1 ? 'price went down' : 'prices went down' })
            : `<p class="text-base">${currentUser ? 'Nothing logged yet.' : 'Nothing on this device. Log what you buy, or sign in to load your saved items.'}</p>`;
    }

    const NOTABLE_CHANGE = 10;

    /** The largest rise and fall, with the best price ever paid in the same unit. */
    function renderTakeaways(changes) {
        const notable = changes.filter(e => Math.abs(e.deltaPct) >= NOTABLE_CHANGE);
        const picks = [notable.find(e => e.deltaPct > 0), notable.find(e => e.deltaPct < 0)].filter(Boolean);
        const list = picks.map((e) => {
            const isUp = e.deltaPct > 0;
            const paid = purchases.filter(p => p.productKey === e.productKey && p.unit === e.unit);
            const best = paid.reduce((a, b) => (priceOf(b) < priceOf(a) ? b : a));
            const bestText = best.id === e.id ? ' That is the lowest you have paid.' : ` The lowest you have paid is ₹${fmt(priceOf(best))}${best.store ? ` at ${best.store}` : ''}.`;
            return takeaway({
                tone: isUp ? 'bad' : 'good', icon: isUp ? 'arrow_up' : 'arrow_down', label: isUp ? 'Dearer' : 'Cheaper',
                title: `${e.productName} is ${Math.abs(e.deltaPct).toFixed(0)}% ${isUp ? 'dearer' : 'cheaper'}`,
                text: `₹${fmt(e.price)} per ${e.unit}, it was ₹${fmt(e.previousPrice)} on ${formatStamp(e.previousStamp, true)}.${bestText}`,
                why: `Compares your last two purchases of it in the same unit. Shown for the largest change of ${NOTABLE_CHANGE}% or more in each direction.`,
            });
        });
        $('#priceTakeaways').classList.toggle('hidden', !list.length);
        $('#priceTakeawaysList').innerHTML = `<ul class="takeaways">${list.join('')}</ul>`;
    }

    function renderMovers() {
        const changes = priceChanges(purchases);
        renderDial();
        renderTakeaways(changes);
        const dearer = changes.filter(e => e.deltaPct > 0).length;
        const box = $('#priceMovers');
        box.classList.toggle('hidden', !changes.length);
        if (!changes.length) return;
        const rows = changes.slice(0, MOVERS_SHOWN).sort((a, b) => b.deltaPct - a.deltaPct).map(e => ({
            name: e.productName, value: e.deltaPct, text: `${Math.abs(e.deltaPct).toFixed(0)}%`,
            tone: e.deltaPct > 0 ? 'bad' : 'good', icon: e.deltaPct > 0 ? 'arrow_up' : 'arrow_down',
            detail: `${e.productName}: ₹${fmt(e.price)} per ${e.unit}, was ₹${fmt(e.previousPrice)}`,
        }));
        box.innerHTML = `<h3>Price changes</h3>
            <p class="hint">Since the purchase before: ${dearer} dearer, ${changes.length - dearer} cheaper</p>${balance(rows)}`;
    }

    function renderDashboard() {
        const visible = sortEntries(
            annotate(purchases).filter(e =>
                (activeCategory === 'All' || e.category === activeCategory) &&
                matchesSearch(e, searchTerm)),
            sortKey, sortDir);

        dashEmpty.classList.toggle('hidden', visible.length > 0);
        dashEmpty.textContent = purchases.length
            ? 'No entries match this search or filter.'
            : (currentUser
                ? 'Nothing logged yet. Tap Log items to add the first one.'
                : 'Nothing on this device. Sign in to load your saved items.');

        dashCount.textContent = visible.length
            ? `${visible.length} ${visible.length === 1 ? 'row' : 'rows'} · ${new Set(visible.map(e => e.productKey)).size} products`
            : '';

        renderSortIndicators();
        tableBody.innerHTML = visible.map(tableRow).join('');
        dashCards.innerHTML = visible.map(card).join('');
        bindRowActions();
    }

    function renderSortIndicators() {
        $$('.sort-btn').forEach(btn => {
            const active = btn.dataset.sort === sortKey;
            const arrow = active ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '';
            btn.textContent = btn.dataset.sort === 'purchased' ? 'Purchased' + arrow
                : btn.dataset.sort.charAt(0).toUpperCase() + btn.dataset.sort.slice(1) + arrow;
            btn.classList.toggle('text-on-surface', active);
        });
    }

    function deltaMarkup(entry) {
        if (entry.deltaPct === null) return '<span class="text-on-surface-variant">first purchase</span>';
        const up = entry.deltaPct > 0;
        const flat = entry.deltaPct === 0;
        const arrow = flat ? '' : `<span class="icon text-[14px]" data-icon="${up ? 'arrow_up' : 'arrow_down'}" aria-hidden="true"></span>`;
        const tone = flat ? 'text-on-surface-variant' : up ? 'text-error' : 'text-success';
        return `<span class="${tone} font-bold">${arrow} ${Math.abs(entry.deltaPct).toFixed(1)}%</span>
                <span class="text-on-surface-variant">· was ₹${fmt(entry.previousPrice)} on ${formatStamp(entry.previousStamp, true)}</span>`;
    }

    function tableRow(entry) {
        return `
        <tr class="border-b border-outline-variant align-top">
            <td class="py-sm pr-md">
                <div class="font-bold text-on-surface">${escapeHtml(entry.productName)}</div>
                <div class="text-xs flex flex-wrap gap-x-1">${deltaMarkup(entry)}</div>
                ${entry.notes ? `<div class="hint italic mt-xs">${escapeHtml(entry.notes)}</div>` : ''}
            </td>
            <td class="py-sm px-md text-on-surface-variant">${escapeHtml(entry.category)}</td>
            <td class="py-sm px-md text-on-surface-variant">${escapeHtml(entry.unit)}</td>
            <td class="py-sm px-md text-right font-bold text-on-surface whitespace-nowrap">₹${fmt(entry.price)}</td>
            <td class="py-sm px-md text-on-surface-variant whitespace-nowrap">
                ${formatStamp(entry.stamp)}
                ${entry.store ? `<div class="text-xs">${escapeHtml(entry.store)}</div>` : ''}
            </td>
            <td class="py-sm pl-md">
                <div class="flex gap-xs justify-end">
                    <button data-edit="${entry.id}" class="icon-btn" aria-label="Edit ${escapeHtml(entry.productName)}">
                        <span class="icon text-[18px]" data-icon="edit" aria-hidden="true"></span>
                    </button>
                    <button data-del="${entry.id}" class="icon-btn icon-btn-danger" aria-label="Delete ${escapeHtml(entry.productName)}">
                        <span class="icon text-[18px]" data-icon="delete" aria-hidden="true"></span>
                    </button>
                </div>
            </td>
        </tr>`;
    }

    function card(entry) {
        return `
        <div class="card flex flex-col gap-xs">
            <div class="flex items-start justify-between gap-sm">
                <span class="text-base font-bold text-on-surface min-w-0 truncate">${escapeHtml(entry.productName)}</span>
                <span class="price">₹${fmt(entry.price)}</span>
            </div>
            <div class="hint">
                ${escapeHtml(entry.category)} · ${escapeHtml(entry.unit)} · ${formatStamp(entry.stamp)}${entry.store ? ' · ' + escapeHtml(entry.store) : ''}
            </div>
            ${entry.notes ? `<div class="hint italic">${escapeHtml(entry.notes)}</div>` : ''}
            <div class="flex items-center justify-between gap-sm">
                <div class="text-xs flex flex-wrap gap-x-1">${deltaMarkup(entry)}</div>
                <div class="flex gap-xs shrink-0">
                    <button data-edit="${entry.id}" class="icon-btn" aria-label="Edit ${escapeHtml(entry.productName)}">
                        <span class="icon text-[18px]" data-icon="edit" aria-hidden="true"></span>
                    </button>
                    <button data-del="${entry.id}" class="icon-btn icon-btn-danger" aria-label="Delete ${escapeHtml(entry.productName)}">
                        <span class="icon text-[18px]" data-icon="delete" aria-hidden="true"></span>
                    </button>
                </div>
            </div>
        </div>`;
    }

    function bindRowActions() {
        $$('[data-edit]').forEach(btn =>
            btn.addEventListener('click', () => startEdit(btn.dataset.edit)));
        $$('[data-del]').forEach(btn =>
            btn.addEventListener('click', () => showConfirm('Delete this entry?', async () => {
                try {
                    await removeEntry(btn.dataset.del);
                    showToast('Entry deleted');
                } catch (err) {
                    console.error('Delete failed:', err);
                    showToast('Delete failed: ' + err.message);
                }
            })));
    }

    function sparkline(values) {
        if (values.length < 2) return '';
        const w = 60, h = 18;
        const min = Math.min(...values);
        const span = (Math.max(...values) - min) || 1;
        const pts = values.map((v, i) => {
            const x = (i / (values.length - 1)) * w;
            const y = h - ((v - min) / span) * h;
            return `${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(' ');
        return `<svg width="${w}" height="${h}" viewBox="-1 -1 ${w + 2} ${h + 2}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    }

    // ═══════════════════════════════════════════════════════
    //  UTILITIES
    // ═══════════════════════════════════════════════════════
    function generateId() {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    /** "28 Aug, 12:45" — or "28 Aug" when only the day matters. */
    function formatStamp(ms, dateOnly = false) {
        if (!ms) return '—';
        const d = new Date(ms);
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                        'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const day = `${d.getDate()} ${months[d.getMonth()]}`;
        if (dateOnly) return day;
        const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        return `${day}, ${time}`;
    }

    function fmt(n) {
        if (!isFinite(n)) return '0';
        return Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
    }

    function escapeHtml(s) {
        return String(s ?? '').replace(/[&<>"']/g, (c) =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    }

    function showToast(msg) {
        const toast = $('#toast');
        toast.textContent = msg;
        toast.classList.add('toast-show');
        clearTimeout(toast._timer);
        toast._timer = setTimeout(() => toast.classList.remove('toast-show'), 3200);
    }

    function showConfirm(message, onConfirm, { yes = 'Confirm', no = 'Cancel', onCancel, destructive = true } = {}) {
        const overlay = $('#confirmOverlay');
        const yesBtn = $('#confirmYes');
        const noBtn = $('#confirmNo');
        $('#confirmMessage').textContent = message;
        yesBtn.textContent = yes;
        noBtn.textContent = no;
        yesBtn.classList.toggle('btn-danger', destructive);
        yesBtn.classList.toggle('btn-primary', !destructive);
        overlay.classList.remove('hidden');
        // Assigned, not added, so nothing is left over from a previous confirm.
        yesBtn.onclick = () => { overlay.classList.add('hidden'); onConfirm(); };
        noBtn.onclick = () => { overlay.classList.add('hidden'); if (onCancel) onCancel(); };
    }

    // ponytail: one self-check, covers the ways the pure logic actually breaks.
    // Run inventory.html?selfcheck=1 and watch the console.
    function selfCheck() {
        const day = (n) => new Date(2026, 7, n, 12).getTime();
        const rows = [
            { id: 'a', productKey: 'milk', productName: 'Milk', category: 'Dairy', unit: '1L',
              price: 30, purchasedAt: day(12), createdAt: 1, store: 'DMart' },
            { id: 'b', productKey: 'milk', productName: 'Milk', category: 'Dairy', unit: '1L',
              price: 32, purchasedAt: day(28), createdAt: 2, store: 'Local' },
            { id: 'c', productKey: 'rice', productName: 'Rice', category: 'Grains', unit: '5kg',
              price: 60, purchasedAt: day(5), createdAt: 3, store: 'DMart' },
            // Pre-rename row: ISO date + unitPrice, no purchasedAt.
            { id: 'd', productKey: 'dal', productName: 'Dal', category: 'Pantry', unit: '1kg',
              unitPrice: 142, purchaseDate: '2026-08-24', createdAt: 4, store: 'DMart' },
        ];

        const annotated = annotate(rows);
        const newMilk = annotated.find(e => e.id === 'b');
        const oldMilk = annotated.find(e => e.id === 'a');
        const rice = annotated.find(e => e.id === 'c');
        const legacy = annotated.find(e => e.id === 'd');

        console.assert(Math.abs(newMilk.deltaPct - 6.667) < 0.01, 'delta% wrong');
        console.assert(newMilk.previousPrice === 30, 'previous price wrong');
        console.assert(oldMilk.deltaPct === null, 'oldest entry has no previous');
        console.assert(rice.deltaPct === null, 'single entry must not divide by zero');
        console.assert(legacy.price === 142, 'legacy unitPrice must be read');
        console.assert(new Date(legacy.stamp).getDate() === 24, 'legacy date must not roll back a day');

        const sorted = sortEntries(annotated, 'price', 'desc');
        console.assert(sorted[0].id === 'd', 'price sort wrong');
        console.assert(sortEntries(annotated, 'purchased', 'desc')[0].id === 'b', 'date sort wrong');
        console.assert(matchesSearch(rows[0], 'dmart'), 'search must cover store');
        console.assert(matchesSearch({ notes: 'Offer pack' }, 'offer'), 'search must cover notes');
        console.assert(!matchesSearch({ productName: 'Milk' }, 'offer'), 'search must not match a missing note');

        // The product suggestion list is keyed on productKey, so two purchases
        // of the same thing must offer one entry, not two.
        purchases = rows;
        console.assert(SUGGEST.product().join() === 'Dal,Milk,Rice', 'product suggestions must dedupe and sort');
        console.assert(SUGGEST.category().includes('Dairy'), 'category suggestions must include used values');
        purchases = [];
        console.assert(priceChanges(rows).map(e => e.id).join() === 'b', 'only a repeated product has a change');
        console.assert(JSON.stringify(priceDirections(rows)) === '{"dearer":1,"same":0,"cheaper":0,"single":2}', 'every product is counted once');
        console.assert(!priceChanges([rows[0], { ...rows[1], unit: '500ml' }]).length, 'different units must not be compared');
        console.assert(slug('  Amul  Milk!! ') === 'amul-milk', 'slug normalisation wrong');
        console.assert(normaliseLabel('  dry   fruits ') === 'Dry Fruits', 'label normalisation wrong');
        console.log('inventory self-check done');
    }

        // ─── Offline indicator ───
    // Writes now succeed offline and sync later, which is only reassuring if
    // you can tell that is what is happening. navigator.onLine is a coarse
    // signal (it means "has a network", not "can reach Firestore"), so this
    // stays a quiet badge rather than anything that blocks saving.
    function initSyncStatus() {
        paintSyncBadge = initSyncBadge({
            getStatus: () => ({ ...sync.status(), isChecking: !accountKnown && wasSignedIn(), isAccountCopy: store.hasAccount(), isOffline: !navigator.onLine }),
            onRetry: reconnect,
        });
        window.addEventListener('offline', () => sync.disconnected());
        window.addEventListener('online', reconnect);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && sync.status().state === 'failed') reconnect();
        });
        // Another tab saved: show its rows instead of a stale list.
        window.addEventListener('storage', (e) => {
            if (e.key !== LS_KEY) return;
            purchases = store.rows();
            render();
        });
    }

    init();
