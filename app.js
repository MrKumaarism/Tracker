import { initializeApp } from "./vendor/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "./vendor/firebase-auth.js";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, doc, setDoc, onSnapshot, runTransaction } from "./vendor/firebase-firestore.js";
import { createStore, createSync, nextStamp } from "./sync-core.js";
import { cloudList } from "./cloud-list.js";
import { buildBackup, readBackup, newerRows, restoreTarget } from "./backup.js";
import { FUELS, fuelUnit, readLog, vehicleKey, linkFills, previewFill, runningCost, buildMonthlySummary, expandOdometer, odometerPrefix } from "./fuel-cycles.js";
import { VEHICLE_TYPES, readSaved, vehicleList, vehicleFromFills, createVehicle, updateVehicle, fuelSetup, logFor, stampChanges, mergeVehicles, restoreVehicles, mergeCities, isSameSettings } from "./vehicles.js";
import { periodFor, periodSummaries, earliestStart, startFresh, withoutPeriod, currentPeriod, baselineOf, trackingStart, withTrackingStart } from "./tracking-periods.js";
import { trackingHtml, actionsHtml } from "./vehicle-profile.js";
import { takeaways, mileageSeries, sharesOf, timeline, keyFigures, oddTanks, isOneSeries, costDrivers, pendingTanks, compareVehicles, periodOfMonths, hasFullPeriodBefore, judgeTank, isConfirmed, describeOdd } from "./insights.js";
import { takeaway, dial, donut, columns, mileageLine, levelLegend, spark, balance, meter, initTips } from "./charts.js";
import { vehicleArt } from "./vehicle-art.js";
import { initSyncBadge, describeSync, describePrivacy, wasSignedIn, rememberSignIn, isLoggedOut, loggedOutAccount, noteLogOut, keepStorage } from "./sync-badge.js";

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
   Fuel Tracker — Application Logic
   Firebase Firestore | CRUD | Export/Import | PWA
   ═══════════════════════════════════════════════════════ */
    // ─── Constants ───
    const DB_NAME = 'FuelTrackerDB';
    const DB_VERSION = 1;
    const STORE_NAME = 'entries';
    const LS_KEY = 'fuel_tracker_entries';
    const LS_VEHICLES_KEY = 'fuel_tracker_vehicles';
    const LS_FUEL_CITIES_KEY = 'fuel_tracker_fuel_cities';
    const LS_INVENTORY_KEY = 'inventory_purchases';
    const CLOUD_READ_TIMEOUT_MS = 6000;

    // Fuels with a daily city rate. The others are priced by hand.
    const LIVE_RATE_FUELS = ['Petrol', 'CNG'];
    const DEFAULT_FUEL_CITIES = {
        Petrol: 'noida',
        CNG: 'delhi'
    };

    const DEFAULT_CITIES_DATA = {
        noida: { name: 'Noida', state: 'Uttar Pradesh', petrol: 102.12, cng: 95.59 },
        delhi: { name: 'Delhi', state: 'Delhi', petrol: 94.72, cng: 86.98 },
        gurgaon: { name: 'Gurugram', state: 'Haryana', petrol: 95.19, cng: 89.62 },
        ghaziabad: { name: 'Ghaziabad', state: 'Uttar Pradesh', petrol: 101.88, cng: 95.59 },
        faridabad: { name: 'Faridabad', state: 'Haryana', petrol: 95.45, cng: 89.62 },
        mumbai: { name: 'Mumbai', state: 'Maharashtra', petrol: 103.44, cng: 75.00 },
        bangalore: { name: 'Bengaluru', state: 'Karnataka', petrol: 102.86, cng: 83.50 },
        hyderabad: { name: 'Hyderabad', state: 'Telangana', petrol: 107.41, cng: 92.00 },
        chennai: { name: 'Chennai', state: 'Tamil Nadu', petrol: 100.75, cng: 86.00 },
        kolkata: { name: 'Kolkata', state: 'West Bengal', petrol: 103.94, cng: 86.00 },
        pune: { name: 'Pune', state: 'Maharashtra', petrol: 103.73, cng: 87.00 },
        jaipur: { name: 'Jaipur', state: 'Rajasthan', petrol: 104.88, cng: 87.50 },
        lucknow: { name: 'Lucknow', state: 'Uttar Pradesh', petrol: 94.65, cng: 91.00 },
        chandigarh: { name: 'Chandigarh', state: 'Punjab / Haryana', petrol: 94.24, cng: 87.70 }
    };

    // ─── State ───
    let db = null;
    let entries = [];
    let vehicles = [];
    let removedVehicles = [];    // archived: off the fuel form, kept with their settings and history
    let deletedVehicles = [];    // deleted for good: only { id, recordName, at }
    let periodOf = new Map();
    let closers = new Map();     // tank -> the fill whose reading measured it
    let doubtful = new Map();    // tanks whose distance looks wrong, see insights.js
    let profileId = null;        // vehicle whose profile is open
    let modeOpen = false;        // is the choice of reading unfolded on the fuel form?
    let fullReading = false;     // typing the whole odometer, not its last three digits
    let vehiclesShown = null;
    let editingVehicleId = null;
    let vehicleFormStart = null; // what the vehicle form said when it was opened
    let userFuelCities = { ...DEFAULT_FUEL_CITIES };
    let liveFuelPrices = null;
    let editingId = null;
    let useIndexedDB = false;
    let currentUser = null;
    let accountKnown = false;    // has Google said who is signed in yet?
    let unsubscribeSnapshot = null;
    let unsubscribeVehiclesSnapshot = null;
    let unsubscribePreferencesSnapshot = null;
    const DEFAULT_MONTHS = 6;
    let filters = { vehicle: null, fuel: null };
    let periodMonths = DEFAULT_MONTHS;   // 0: everything
    let trendMeasure = 'spent';

    // ─── Storage & sync ───
    // Every write goes through `sync.commit`: this device first, then the cloud.
    // Vehicles and cities travel with the entries when the account changes.
    const store = createStore({
        storage: localStorage,
        key: LS_KEY,
        extraKeys: [LS_VEHICLES_KEY, LS_FUEL_CITIES_KEY],
        derive: deriveEntries,
        hasExtras: () => Boolean(savedVehicles()?.length || store.flag('removedVehicles')?.length),
        joinExtras: joinVehicles,
    });
    const cloud = cloudList(dbFirestore, 'entries', () => currentUser.uid);
    const sync = createSync({
        store,
        write: cloud.write,
        remove: cloud.remove,
        markers: true,
        onEvent: handleSyncEvent,
        askToAdopt: (count, reply) => showConfirm(
            `This device has ${countText({ entries: { length: count }, purchases: [], vehicles, archivedVehicles: removedVehicles })} not in ${currentUser.email || 'this Google account'}. Add them to this account? Kept separate, they stay on this device, show again when you log out, and can be added later in Settings.`,
            () => reply(true),
            { yes: 'Add', no: 'Keep separate', onCancel: () => reply(false), destructive: false },
        ),
    });
    let paintSyncBadge = () => {};
    const storageStatus = () => ({ ...sync.status(), isChecking: !accountKnown && wasSignedIn(), isAccountCopy: store.hasAccount(), isOffline: !navigator.onLine });
    let citiesSent = null;
    let citiesInCloud = null;    // edit time of the account's copy; null: not read yet
    let settingsSync = null;     // do vehicles and cities reach the cloud? null: not known yet
    let renderedRows = null;
    // Odometer at each fill, typed or worked out while linking. Kept beside the
    // entries, never written into them: it used to overwrite what was typed.
    let odometerAt = new Map();

    // ─── DOM Helpers ───
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => document.querySelectorAll(s);

    // ─── DOM Refs ───
    const fuelForm       = $('#fuelForm');
    const editIdInput    = $('#editId');
    const kmInput        = $('#kmDriven');
    const kmLabel        = $('#kmDrivenLabel');
    const kmHint         = $('#kmDrivenHint');
    const distanceBlock  = $('#distanceBlock');
    const modeGroup      = $('#modeGroup');
    const modePanel      = $('#modePanel');
    const modeChangeBtn  = $('#modeChangeBtn');
    const modeDefaultBtn = $('#modeDefaultBtn');
    const missedInput    = $('#missedBefore');
    const odoFullBtn     = $('#odoFullBtn');
    const fuelRadioGroup = $('#fuelRadioGroup');
    const fuelSetupPrompt = $('#fuelSetupPrompt');
    const fuelCityPicker = $('#fuelCityPicker');
    const priceInput     = $('#fuelPrice');
    const spentInput     = $('#amountSpent');
    const dateInput      = $('#entryDate');
    const liveMileage    = $('#live-mileage');
    const liveCostPerKm  = $('#live-cost-per-km');
    const priceUnitLabel = $('#fuel-price-unit-label');
    const fuelCitySelect     = $('#fuelCitySelect');
    const fuelPriceLiveHint  = $('#fuelPriceLiveHint');
    const resetFuelPriceBtn  = $('#resetFuelPriceBtn');
    const prefPetrolCity     = $('#prefPetrolCity');
    const prefCngCity        = $('#prefCngCity');
    const prefPetrolRateText = $('#prefPetrolRateText');
    const prefCngRateText    = $('#prefCngRateText');
    const estUnitLabel   = $('#est-unit-label');
    const submitBtn      = $('#submitBtn');
    let submitBtnText    = $('#submitBtnText');
    const cancelEditBtn  = $('#cancelEditBtn');
    const deleteEditBtn  = $('#deleteEditBtn');
    const formHeadingText = $('#formHeadingText');
    const formIconEl     = $('#formIconEl');

    // Vehicle Modal DOM Refs
    const openAddVehicleBtn  = $('#openAddVehicleBtn');
    const vehicleModal       = $('#vehicleModal');
    const closeVehicleModal  = $('#closeVehicleModal');
    const cancelVehicleBtn   = $('#cancelVehicleBtn');
    const vehicleForm        = $('#vehicleForm');
    const newVehicleName     = $('#newVehicleName');
    const newVehicleOdometer = $('#newVehicleOdometer');
    const welcomeCard        = $('#welcomeCard');
    const vehicleRadioGroup  = $('#vehicleRadioGroup');

    // Stats
    const statTotalKm      = $('#stat-total-km');
    const statTotalEntries  = $('#stat-total-entries');
    const statTotalSpent    = $('#stat-total-spent');
    const statOverallAvg    = $('#stat-overall-avg');
    const statMonthSpent    = $('#stat-month-spent');
    const monthPulse        = $('#monthPulse');
    const totalLogsCounter  = $('#total-logs-counter');
    const dataEntryCount    = $('#data-entry-count');
    const dataStorageType   = $('#data-storage-type');

    // Progress bars
    const barKm      = $('#bar-km');
    const barEntries = $('#bar-entries');
    const barMonth   = $('#bar-month');

    // History
    const historyList      = $('#history-list');
    const historyEmpty     = $('#history-empty-state');
    const historySearch    = $('#historySearch');
    const historyFilters   = $('#historyFilters');
    const emptyAddBtn      = $('#emptyAddBtn');
    const cardTemplate     = $('#log-card-template');

    // Data management
    const exportJsonBtn  = $('#exportJsonBtn');
    const exportCsvBtn   = $('#exportCsvBtn');
    const importFile     = $('#importFile');
    const clearBtn       = $('#clearBtn');

    // Toast & Confirm
    const toastEl        = $('#toast');
    const confirmOverlay = $('#confirmOverlay');
    const confirmMessage = $('#confirmMessage');
    const confirmYes     = $('#confirmYes');
    const confirmNo      = $('#confirmNo');
    
    // Auth DOM Refs
    const sidebarLoginBtn = $('#sidebarLoginBtn');
    const sidebarLoginText = $('#sidebarLoginText');
    const mobileLoginBtn = $('#mobileLoginBtn');
    const mobileLoginText = $('#mobileLoginText');

    // ─── Live Fuel Prices & Location Preferences ───
    function loadUserFuelCities() {
        try {
            const raw = localStorage.getItem(LS_FUEL_CITIES_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                    return { ...DEFAULT_FUEL_CITIES, ...parsed };
                }
            }
        } catch (e) {
            console.error('Error loading fuel cities:', e);
        }
        return { ...DEFAULT_FUEL_CITIES };
    }

    function chooseCity(fuel, city) {
        const edits = cityEdits();
        const from = edits[fuel]?.from ?? userFuelCities[fuel];
        userFuelCities = { ...userFuelCities, [fuel]: city };
        localStorage.setItem(LS_FUEL_CITIES_KEY, JSON.stringify(userFuelCities));
        store.setFlag('cityEdits', { ...edits, [fuel]: { from, at: Date.now() } });
        pushFuelCities();
    }

    /** Cities chosen here and not in the account yet. Release 4 only noted when, not which. */
    function cityEdits() {
        const at = store.flag('cities');
        const before = at ? Object.fromEntries(Object.keys(DEFAULT_FUEL_CITIES)
            .filter(fuel => userFuelCities[fuel] !== DEFAULT_FUEL_CITIES[fuel])
            .map(fuel => [fuel, { from: DEFAULT_FUEL_CITIES[fuel], at }])) : {};
        return { ...before, ...store.flag('cityEdits') };
    }

    function pushFuelCities() {
        const edits = cityEdits();
        // Sent only after the account's copy was read, and once per change and copy.
        if (!currentUser || citiesInCloud === null) return;
        const change = JSON.stringify([edits, citiesInCloud]);
        if (citiesSent === change) return;
        const uid = currentUser.uid;
        citiesSent = change;
        const updatedAt = Math.max(1, citiesInCloud + 1, ...Object.values(edits).map(e => e.at));
        setDoc(doc(dbFirestore, 'users', uid, 'settings', 'preferences'), { fuelCities: userFuelCities, updatedAt }, { merge: true })
            .then(() => {
                if (store.owner() === uid && JSON.stringify(cityEdits()) === JSON.stringify(edits)) clearCityEdits({});
            })
            .catch(err => console.error('City sync failed:', err));
    }

    function clearCityEdits(kept) {
        store.setFlag('cities', undefined);
        store.setFlag('cityEdits', kept);
    }

    /** A city picked here and not uploaded yet beats the older one in the cloud. */
    function onPreferences(docSnap) {
        if (docSnap.metadata.fromCache || docSnap.metadata.hasPendingWrites) return;
        settingsSync = true;
        paintPrivacyNote();
        const { fuelCities: saved, updatedAt = 0 } = docSnap.data() || {};
        citiesInCloud = updatedAt;
        if (!saved) {
            if (localStorage.getItem(LS_FUEL_CITIES_KEY)) pushFuelCities();
            return;
        }
        const { cities, edits } = mergeCities(userFuelCities, cityEdits(), { fuelCities: saved, updatedAt });
        userFuelCities = cities;
        localStorage.setItem(LS_FUEL_CITIES_KEY, JSON.stringify(cities));
        clearCityEdits(edits);
        if (Object.keys(edits).length) pushFuelCities();
        syncPreferencesUI();
        updateLivePriceUI();
    }

    function getLiveRate(fuelType, cityKey) {
        const cities = liveFuelPrices?.cities || DEFAULT_CITIES_DATA;
        const c = cities[cityKey] || cities['noida'] || DEFAULT_CITIES_DATA['noida'];
        const prop = (fuelType || 'petrol').toLowerCase();
        if (c && typeof c[prop] === 'number') {
            return c[prop];
        }
        return fuelType === 'CNG' ? 86.98 : 102.12;
    }

    function getCityName(cityKey) {
        const cities = liveFuelPrices?.cities || DEFAULT_CITIES_DATA;
        return cities[cityKey]?.name || cityKey;
    }

    let cityOptions = '';
    function populateCityDropdowns() {
        const cities = liveFuelPrices?.cities || DEFAULT_CITIES_DATA;
        const sortedEntries = Object.entries(cities).sort((a, b) => {
            if (a[0] === 'noida') return -1;
            if (b[0] === 'noida') return 1;
            if (a[0] === 'delhi') return -1;
            if (b[0] === 'delhi') return 1;
            return (a[1].name || '').localeCompare(b[1].name || '');
        });

        const optionsHtml = sortedEntries.map(([key, c]) =>
            `<option value="${esc(key)}">${esc(c.name)}</option>`
        ).join('');
        cityOptions = optionsHtml;

        if (fuelCitySelect) fuelCitySelect.innerHTML = optionsHtml;
        if (prefPetrolCity) prefPetrolCity.innerHTML = optionsHtml;
        if (prefCngCity) prefCngCity.innerHTML = optionsHtml;
    }

    function syncPreferencesUI() {
        if (prefPetrolCity) prefPetrolCity.value = userFuelCities.Petrol || 'noida';
        if (prefCngCity) prefCngCity.value = userFuelCities.CNG || 'delhi';
        
        if (prefPetrolRateText) {
            const rate = getLiveRate('Petrol', userFuelCities.Petrol || 'noida');
            prefPetrolRateText.textContent = `Live rate: ₹${rate.toFixed(2)}/L`;
        }
        if (prefCngRateText) {
            const rate = getLiveRate('CNG', userFuelCities.CNG || 'delhi');
            prefCngRateText.textContent = `Live rate: ₹${rate.toFixed(2)}/kg`;
        }
    }

    const selectedFuel = () => $('input[name="fuelType"]:checked')?.value || null;
    /** A vehicle's own city for a fuel, else the one set for the whole app. */
    const cityFor = (fuelType) => formVehicle()?.cities?.[fuelType] || userFuelCities[fuelType] || DEFAULT_FUEL_CITIES[fuelType];

    /** What to put in the price field: the vehicle's own price, else today's rate, else nothing. */
    function usualPrice(fuelType) {
        const own = formVehicle()?.prices?.[fuelType];
        if (own > 0) return own;
        return LIVE_RATE_FUELS.includes(fuelType) ? getLiveRate(fuelType, cityFor(fuelType)) : null;
    }

    function checkPriceInputDirty() {
        const fuelType = selectedFuel();
        if (!resetFuelPriceBtn) return;
        const currentVal = parseFloat(priceInput.value);
        const usual = usualPrice(fuelType);
        const isDirty = usual !== null && !isNaN(currentVal) && Math.abs(currentVal - usual) >= 0.01;
        resetFuelPriceBtn.classList.toggle('hidden', !isDirty);
    }

    /** A price put in by the app may be refreshed; one that was typed or saved may not. */
    function setSuggestedPrice(value) {
        priceInput.value = value;
        priceInput.dataset.suggested = '1';
    }

    function updateLivePriceUI({ forceInput = false } = {}) {
        const fuelType = selectedFuel();
        const unit = fuelUnit(fuelType);
        const hasLiveRate = LIVE_RATE_FUELS.includes(fuelType);
        const mayReplace = forceInput || priceInput.value === '' || priceInput.dataset.suggested === '1';

        if (priceUnitLabel) priceUnitLabel.textContent = `₹/${unit}`;
        if (fuelCityPicker) fuelCityPicker.classList.toggle('hidden', !hasLiveRate);

        const usual = usualPrice(fuelType);
        const isOwn = formVehicle()?.prices?.[fuelType] > 0;
        if (hasLiveRate) {
            const cityKey = cityFor(fuelType);
            fuelCitySelect.value = cityKey;
            fuelPriceLiveHint.textContent = `Live ref: ₹${getLiveRate(fuelType, cityKey).toFixed(2)}/${unit} (${getCityName(cityKey)})`;
        } else {
            fuelPriceLiveHint.textContent = fuelType && !isOwn ? `No live rate for ${fuelType}. Enter the price you paid.` : '';
        }
        if (isOwn) fuelPriceLiveHint.textContent = `Your usual price. ${fuelPriceLiveHint.textContent}`.trim();
        if (mayReplace) setSuggestedPrice(usual === null ? '' : usual.toFixed(2));
        checkPriceInputDirty();
        calculateLive();
    }

    async function fetchLiveFuelPrices() {
        try {
            const res = await fetch('./fuel-prices.json', { cache: 'no-cache' });
            if (res.ok) {
                const data = await res.json();
                if (data && data.cities && Object.keys(data.cities).length > 0) {
                    liveFuelPrices = data;
                }
            }
        } catch (e) {
            console.warn('Could not fetch ./fuel-prices.json, using fallback rates:', e);
        }
        populateCityDropdowns();
        syncPreferencesUI();
        updateLivePriceUI({ forceInput: false });
    }

    // ─── Vehicle Management ───
    /** Null when nothing was ever saved here. */
    function savedVehicles() {
        try {
            const list = JSON.parse(localStorage.getItem(LS_VEHICLES_KEY));
            return Array.isArray(list) ? readSaved(list) : null;
        } catch (e) {
            console.error('Error loading vehicles:', e);
            return null;
        }
    }

    const knownVehicles = () => [...vehicles, ...removedVehicles];
    const keyOf = (entry) => vehicleKey(entry, knownVehicles());
    const closerOf = (id) => closers.get(id) || null;
    const isTrusted = (entry) => !doubtful.has(entry.id);
    const fillsOf = (id) => entries.filter(e => keyOf(e) === id);
    const findVehicle = (id) => knownVehicles().find(v => v.id === id)
        || (fillsOf(id).length ? vehicleFromFills(id, fillsOf(id)) : null);
    const nameOf = (entry) => knownVehicles().find(v => v.id === keyOf(entry))?.name || readLog(entry)?.vehicleName || entry.vehicleType;
    const VEHICLE_ICONS = { Car: 'car', Bike: 'bike', Scooty: 'scooter', Other: 'van' };
    const vehicleIcon = (type) => `<span class="icon vehicle" data-icon="${VEHICLE_ICONS[type] || 'car'}" aria-hidden="true"></span>`;
    const iconOf = (entry) => {
        const vehicle = knownVehicles().find(v => v.id === keyOf(entry));
        return vehicleIcon(vehicle?.type || readLog(entry)?.kind || entry.vehicleType);
    };

    const stamped = (before, after = before, options) => stampChanges(before, after, nextStamp(before), options);

    /**
     * Every change to the vehicles goes through here: this device first, then
     * the account when it may keep settings. False when it could not be saved.
     */
    function saveVehicles({ list = vehicles, archived = removedVehicles, deleted = deletedVehicles }, { upload = true } = {}) {
        try {
            // A vehicle moving to or from the archive is in both for a moment, never in neither.
            const moving = removedVehicles.filter(v => !archived.some(a => a.id === v.id));
            store.setFlag('removedVehicles', [...archived, ...moving]);
            localStorage.setItem(LS_VEHICLES_KEY, JSON.stringify(list));
            store.setFlag('deletedVehicles', deleted);
            store.setFlag('removedVehicles', archived);
            store.refresh();
        } catch (err) {
            console.error('Vehicles not saved:', err);
            deriveEntries(store.rows());
            showToast('Vehicle not saved: storage is full');
            return false;
        }
        if (upload) pushVehicles();
        return true;
    }

    /** Vehicles made without an account, added to those of the account just opened. */
    function joinVehicles({ extras, meta }) {
        deriveEntries(store.rows());
        const account = { list: savedVehicles() || vehicles, archived: removedVehicles, deleted: deletedVehicles };
        const mine = { list: readSaved(extras[LS_VEHICLES_KEY]), archived: readSaved(meta.flag_removedVehicles), deleted: meta.flag_deletedVehicles || [] };
        if (!saveVehicles(mergeVehicles(account, mine), { upload: false })) throw new Error('Vehicles could not be added');
    }

    const localSettings = () => ({ list: savedVehicles() || [], archived: removedVehicles, deleted: deletedVehicles });

    function settingsIn(docSnap) {
        const data = docSnap.data() || {};
        const listOf = (v) => (Array.isArray(v) ? v : []);
        return { list: readSaved(data.list), archived: readSaved(data.archived), deleted: listOf(data.deleted).filter(d => typeof d?.id === 'string') };
    }

    // The account's copy is read and combined with ours in one step, so two
    // devices saving at the same moment cannot overwrite each other. Nothing is
    // sent until the server has shown it lets this account read its settings.
    let vehiclesLive = false;
    async function pushVehicles() {
        if (!currentUser || !vehiclesLive) return;
        const uid = currentUser.uid;
        const ref = doc(dbFirestore, 'users', uid, 'settings', 'vehicles');
        try {
            await runTransaction(dbFirestore, async (transaction) => {
                const saved = await transaction.get(ref);
                const theirs = settingsIn(saved);
                if (store.owner() !== uid) return;
                const merged = mergeVehicles(localSettings(), theirs);
                if (isSameSettings(merged, theirs)) return;
                // The rules accept only the next revision, so nothing can be written
                // over a copy that was not read first.
                const revision = (saved.data()?.revision || 0) + 1;
                transaction.set(ref, { ...JSON.parse(JSON.stringify(merged)), revision });
            });
        } catch (err) {
            // Tried again with the next change and the next time the app connects.
            console.error('Vehicle sync failed:', err);
        }
    }

    /** Setting by setting, the later choice wins (see mergeVehicles). */
    function onVehicles(docSnap) {
        const { fromCache, hasPendingWrites } = docSnap.metadata;
        vehiclesLive = !fromCache;
        if (fromCache || hasPendingWrites) return;
        const ours = localSettings();
        const theirs = settingsIn(docSnap);
        const merged = mergeVehicles(ours, theirs);
        if (!isSameSettings(merged, ours)) {
            if (!saveVehicles(merged, { upload: false })) return;
            renderVehiclesUI();
            render();
            // Unsaved typing stays; saving it later only touches what was changed here.
            if (profileId && !hasUnsavedVehicle()) openProfile(profileId, { keepPlace: true });
        }
        if (!isSameSettings(merged, theirs)) pushVehicles();
    }

    /** `select`: vehicle to choose. Otherwise the current one stays, else the last one used. */
    function renderVehiclesUI({ select } = {}) {
        vehiclesShown = JSON.stringify(vehicles);
        renderFilters();
        if (vehicles.length === 0) {
            vehicleRadioGroup.innerHTML = `
                <button type="button" id="inlineAddVehicleBtn" class="btn btn-ghost w-full">
                    <span class="icon text-[18px]" data-icon="add_circle" aria-hidden="true"></span> Add your vehicle
                </button>
            `;
            $('#inlineAddVehicleBtn').onclick = () => openVehicleModalDialog();
            renderFuelOptions();
            return;
        }

        const edited = editedEntry();
        const latest = entries.reduce((a, b) => (!a || b.createdAt > a.createdAt ? b : a), null);
        const before = $('input[name="vehicleType"]:checked')?.value;
        const wanted = [select, before, edited ? null : latest && keyOf(latest), edited ? null : vehicles[0].id];
        const chosen = wanted.find(id => id && vehicles.some(v => v.id === id));

        vehicleRadioGroup.innerHTML = vehicles.map(v => `<label class="flex-1 min-w-[95px] cursor-pointer">
                <input type="radio" name="vehicleType" value="${esc(v.id)}" ${v.id === chosen ? 'checked' : ''} class="peer sr-only">
                <div class="choice">
                    ${vehicleIcon(v.type)}
                    <span class="max-w-full break-words">${esc(v.name)}</span>
                </div>
            </label>`).join('');
        // Another vehicle than before brings its own fuel and way of measuring.
        renderFuelOptions({ keepFuel: chosen === before });
    }

    const PERIODS = [[1, 'Month'], [3, '3 mo'], [6, '6 mo'], [12, '1 year'], [0, 'All']];

    function clearFilters() {
        filters = { vehicle: null, fuel: null };
        periodMonths = DEFAULT_MONTHS;
        historySearch.value = '';
    }

    /** One pill per fuel and vehicle that has fills, plus the current vehicles. */
    function renderFilters() {
        const fuels = FUELS.filter(f => entries.some(e => e.fuelType === f) || vehicles.some(v => v.fuelTypes?.includes(f)));
        const inHistory = new Map(entries.map(e => [keyOf(e), `${iconOf(e)} ${esc(nameOf(e))}`]));
        const cars = new Map([...vehicles.map(v => [v.id, `${vehicleIcon(v.type)} ${esc(v.name)}`]), ...inHistory]);
        if (!cars.has(filters.vehicle)) filters = { ...filters, vehicle: null };
        if (!fuels.includes(filters.fuel)) filters = { ...filters, fuel: null };
        const pills = [['All', 'All', !filters.vehicle && !filters.fuel],
            ...[...cars].map(([id, label]) => [`vehicle:${id}`, label, id === filters.vehicle]),
            ...fuels.map(f => [`fuel:${f}`, f, f === filters.fuel])];
        historyFilters.innerHTML = pills.map(([key, label, isOn]) => `<button type="button" class="filter-pill ${isOn ? 'active' : ''}" aria-pressed="${isOn}" data-filter="${esc(key)}">${label}</button>`).join('');
        $('#periodFilter').innerHTML = PERIODS.map(([months, label]) => `<button type="button" class="${months === periodMonths ? 'active' : ''}" aria-pressed="${months === periodMonths}" data-months="${months}">${label}</button>`).join('');
    }

    // ─── Add / edit vehicle ───
    const pick = (name, value) => $$(`input[name="${name}"]`).forEach((radio) => { radio.checked = radio.value === value; });
    const picked = (name) => $(`input[name="${name}"]:checked`)?.value || null;

    const pickAll = (name, values) => $$(`input[name="${name}"]`).forEach((box) => { box.checked = values.includes(box.value); });
    const pickedAll = (name) => [...$$(`input[name="${name}"]:checked`)].filter(box => !box.disabled).map(box => box.value);

    /** The same form adds a vehicle in the dialog and edits one in its profile. */
    function fillVehicleForm(vehicle, slot) {
        slot.append(vehicleForm);
        editingVehicleId = vehicle?.id || null;
        vehicleForm.reset();
        vehicleForm.querySelectorAll('[data-profile-only]').forEach(el => el.classList.toggle('hidden', !vehicle));
        cancelVehicleBtn.classList.toggle('hidden', Boolean(vehicle));
        $('#saveVehicleBtn').textContent = vehicle ? 'Save Changes' : 'Save Vehicle';
        if (vehicle) {
            const setup = fuelSetup(vehicle, fillsOf(vehicle.id));
            newVehicleName.value = vehicle.name;
            $('#newPurchaseDate').value = vehicle.purchaseDate || '';
            pick('newVehicleType', VEHICLE_TYPES[vehicle.type] ? vehicle.type : 'Other');
            pick('newVehicleCondition', vehicle.condition || '');
            pick('newPrimaryFuel', setup.primary);
            pickAll('newAdditionalFuel', setup.additionals);
            pick('newDistanceMode', vehicle.distanceMode || '');
        }
        const tracking = vehicle ? trackingStart(vehicle, fillsOf(vehicle.id)) : { start: localToday(), baseline: null, isFixed: false };
        newVehicleOdometer.value = tracking.baseline ?? '';
        $('#newTrackingStart').value = tracking.start || '';
        $('#newTrackingStart').disabled = tracking.isFixed;
        $('#newTrackingStart').max = localToday();
        $('#newTrackingStartHint').textContent = tracking.isFixed
            ? 'Set when you used Start Fresh. The odometer above is for this tracking period.'
            : 'Fills you log for earlier dates still count.';
        paintVehicleForm();
        paintFuelPrices(vehicle || {});
        vehicleFormStart = readVehicleForm();
        paintUnsaved();
    }

    function readVehicleForm() {
        const typedStart = parseFloat(newVehicleOdometer.value);
        return {
            name: newVehicleName.value.trim(),
            type: picked('newVehicleType'),
            condition: picked('newVehicleCondition') || undefined,
            // Not knowing it is fine; making one up is not.
            initialOdometer: isNaN(typedStart) ? null : typedStart,
            trackingStart: $('#newTrackingStart').value || null,
            purchaseDate: $('#newPurchaseDate').value || null,
            primaryFuel: picked('newPrimaryFuel'),
            additionalFuels: pickedAll('newAdditionalFuel'),
            distanceMode: picked('newDistanceMode') || null,
            ...readFuelPrices(),
        };
    }

    /** Only what was changed in the profile since it was opened. */
    function vehicleChanges() {
        if (!profileId || editingVehicleId !== profileId || !vehicleFormStart) return {};
        const now = readVehicleForm();
        const isChanged = (key) => JSON.stringify(now[key]) !== JSON.stringify(vehicleFormStart[key]);
        const changes = Object.fromEntries(Object.keys(now).filter(isChanged).map(key => [key, now[key]]));
        // The two fuel choices only make sense together.
        return 'primaryFuel' in changes || 'additionalFuels' in changes
            ? { ...changes, primaryFuel: now.primaryFuel, additionalFuels: now.additionalFuels } : changes;
    }

    const hasUnsavedVehicle = () => Object.keys(vehicleChanges()).length > 0;

    /** Save is far below the first choices, so it also follows along once there is something to save. */
    function paintUnsaved() {
        $('#unsavedBar').classList.toggle('hidden', !hasUnsavedVehicle());
    }

    /** Runs `leave` once unsaved changes are saved or given up. */
    function leaveVehicleForm(leave) {
        if (!hasUnsavedVehicle()) { leave(); return; }
        const name = findVehicle(profileId)?.name;
        showConfirm(`Save your changes to ${name}?`, () => { if (saveVehicleChanges()) leave(); }, {
            yes: 'Save', no: 'Discard', destructive: false,
            onCancel: () => { discardVehicleChanges(); leave(); },
        });
    }

    function discardVehicleChanges() {
        const vehicle = vehicles.find(v => v.id === profileId);
        if (vehicle) fillVehicleForm(vehicle, $('#profileFormSlot'));
    }

    function saveVehicleChanges() {
        const vehicle = vehicles.find(v => v.id === profileId);
        if (!vehicle) { showToast('This vehicle is no longer on your list'); return false; }
        const changes = vehicleChanges();
        if (!Object.keys(changes).length) { showToast('Nothing to save'); return true; }
        if ('primaryFuel' in changes && !changes.primaryFuel) { showToast('Choose the main fuel'); return false; }
        const wrongStart = trackingProblem(changes, vehicle);
        if (wrongStart) { showToast(wrongStart); return false; }
        deriveEntries(store.rows());
        const latest = vehicles.find(v => v.id === profileId);
        if (!latest) { showToast('This vehicle is no longer on your list'); return false; }
        const { initialOdometer: baseline, trackingStart: start, ...settings } = changes;
        const tracking = { ...('initialOdometer' in changes && { baseline }), ...('trackingStart' in changes && { start }) };
        if (!changeVehicle(latest.id, withTrackingStart(updateVehicle(latest, settings), fillsOf(latest.id), tracking))) return false;
        showVehicleChange(currentUser && !vehiclesLive ? `Saved ${changes.name || vehicle.name} on this device` : `Saved ${changes.name || vehicle.name}`);
        openProfile(vehicle.id, { keepPlace: true });
        return true;
    }

    /** What is wrong with where tracking starts, or null. */
    function trackingProblem({ initialOdometer, trackingStart: start }, vehicle) {
        if (initialOdometer < 0) return 'The odometer cannot be below 0';
        if (!start) return null;
        if (start > localToday()) return 'Tracking cannot start in the future';
        const first = vehicle && fillsOf(vehicle.id).map(f => f.date).sort()[0];
        return first && start > first ? `Tracking cannot start after your first fill on ${formatDatePretty(first)}` : null;
    }

    function openVehicleModalDialog() {
        fillVehicleForm(null, $('#vehicleModalSlot'));
        vehicleModal.classList.remove('hidden');
        setTimeout(() => newVehicleName.focus(), 50);
    }

    function closeVehicleModalDialog() {
        vehicleModal.classList.add('hidden');
    }

    function paintVehicleForm() {
        // A vehicle cannot have its main fuel as an additional one too.
        const primary = picked('newPrimaryFuel');
        $$('input[name="newAdditionalFuel"]').forEach((box) => {
            box.disabled = box.value === primary;
            if (box.disabled) box.checked = false;
        });
    }

    /** One row per fuel of the vehicle: its city, where there is a daily rate, and a price of its own. */
    function paintFuelPrices({ cities = {}, prices = {} }) {
        const fuels = [picked('newPrimaryFuel'), ...pickedAll('newAdditionalFuel')].filter(Boolean);
        $('#vehicleFuelPrices').innerHTML = fuels.map((fuel) => {
            const city = LIVE_RATE_FUELS.includes(fuel)
                ? `<select data-city-for="${esc(fuel)}" aria-label="${esc(fuel)} city" class="field field-small flex-1">
                        <option value="">App default (${esc(getCityName(userFuelCities[fuel]))})</option>${cityOptions}</select>`
                : '<span class="flex-1 hint">No daily rate</span>';
            return `<div class="flex items-center gap-sm">
                    <span class="w-14 text-sm font-bold text-on-surface">${esc(fuel)}</span>${city}
                    <input data-price-for="${esc(fuel)}" type="number" inputmode="decimal" min="0" step="0.01" placeholder="₹/${fuelUnit(fuel)}" aria-label="Your ${esc(fuel)} price" class="field field-small !w-24 shrink-0">
                </div>`;
        }).join('');
        $$('[data-city-for]').forEach((el) => { el.value = cities[el.dataset.cityFor] || ''; });
        $$('[data-price-for]').forEach((el) => { el.value = prices[el.dataset.priceFor] || ''; });
    }

    function readFuelPrices() {
        const read = (attribute, valueOf) => Object.fromEntries([...$$(`[data-${attribute}-for]`)]
            .map(el => [el.dataset[`${attribute}For`], valueOf(el.value)]).filter(([, value]) => value));
        return { cities: read('city', v => v), prices: read('price', v => (parseFloat(v) > 0 ? parseFloat(v) : null)) };
    }

    function onFuelChoice() {
        const typed = readFuelPrices();
        paintVehicleForm();
        paintFuelPrices(typed);
    }

    function handleSaveVehicle(e) {
        e.preventDefault();
        if (editingVehicleId) { saveVehicleChanges(); return; }
        const input = readVehicleForm();
        if (!input.primaryFuel) { showToast('Choose the main fuel'); return; }
        const wrongStart = trackingProblem(input);
        if (wrongStart) { showToast(wrongStart); return; }

        const vehicle = stamped({}, createVehicle(input, knownVehicles(), entries, `v-${generateId()}`, deletedVehicles));
        if (!saveVehicles({ list: [...vehicles, vehicle] })) return;

        if (!editingId) clearReading();
        renderVehiclesUI({ select: editingId ? undefined : vehicle.id });
        if (!editingId) renderFuelOptions();
        render();
        closeVehicleModalDialog();
        showToast(`Added ${vehicle.name}`);
    }

    const MODE_NAMES = { trip: 'Trip meter', odometer: 'Odometer', unknown: 'Not sure' };

    // ─── Vehicle list (Data page) ───
    function vehicleDetails(v) {
        const fills = fillsOf(v.id);
        const { primary, additionals } = fuelSetup(v, fills);
        return [
            v.type || 'Vehicle',
            primary && [primary, ...additionals].join(' + '),
            MODE_NAMES[v.distanceMode],
            `${fills.length} ${fills.length === 1 ? 'fill' : 'fills'}`,
        ].filter(Boolean).map(esc).join(' · ');
    }

    /** Archived vehicles, and any known only from fills in the history. */
    function vehiclesNotInUse() {
        const ids = new Set([...removedVehicles.map(v => v.id), ...entries.map(keyOf)]);
        return [...ids].filter(id => !vehicles.some(v => v.id === id)).map(findVehicle).filter(Boolean);
    }

    function renderManageVehiclesUI() {
        const row = (v) => `<button type="button" data-vehicle="${esc(v.id)}" class="row">
                <span class="badge">${vehicleIcon(v.type)}</span>
                <span class="flex flex-col min-w-0 flex-1">
                    <span class="text-sm font-bold text-on-surface truncate">${esc(v.name)}</span>
                    <span class="hint">${vehicleDetails(v)}</span>
                </span>
                <span class="icon text-[20px] text-on-surface-variant shrink-0" data-icon="chevron_right" aria-hidden="true"></span>
            </button>`;
        const past = vehiclesNotInUse();
        $('#manageVehiclesList').innerHTML = (vehicles.map(row).join('')
            || '<p class="text-sm text-on-surface-variant italic py-xs">No vehicles in use.</p>')
            + (past.length ? `<h3 class="label pt-sm">Archived</h3>${past.map(row).join('')}` : '');
    }

    // ═══════════════════════════════════════════════════════
    //  VEHICLE PROFILE
    // ═══════════════════════════════════════════════════════
    const textFormat = { esc, number: formatNumber, date: formatDatePretty };

    function openProfile(id, { keepPlace = false } = {}) {
        const vehicle = findVehicle(id);
        if (!vehicle) return;
        profileId = id;
        const isInUse = vehicles.some(v => v.id === id);
        $('#profileSettings').classList.toggle('hidden', !isInUse);
        $('#profileArchivedNote').classList.toggle('hidden', isInUse);
        if (isInUse) fillVehicleForm(vehicle, $('#profileFormSlot'));
        paintProfile();
        if (!keepPlace) navigate('vehicle');
    }

    /** Everything on the profile except the form, which may hold unsaved typing. */
    function paintProfile() {
        if (!profileId) return;
        const vehicle = findVehicle(profileId);
        if (!vehicle) { profileId = null; return; }
        const fills = fillsOf(vehicle.id);
        const isInUse = vehicles.some(v => v.id === vehicle.id);
        $('#profileIcon').innerHTML = vehicleArt(vehicle.type);
        $('#profileIcon').style.setProperty('--paint', seriesOf(vehicle.id).color);
        $('#profileName').textContent = vehicle.name;
        $('#profileId').textContent = `Vehicle ID: ${vehicle.id}`;
        $('#profileTracking').innerHTML = trackingHtml(periodSummaries(vehicle, fills, periodOf, isTrusted), textFormat);

        const now = currentPeriod(vehicle, fills);
        const canUndo = isInUse && now.id && vehicle.periods?.some(p => p.id === now.id) && !fills.some(f => periodOf.get(f.id) === now.id);
        const usual = isInUse ? [canUndo ? 'undoFresh' : 'fresh', 'archive'] : ['restore'];
        $('#profileActions').innerHTML = actionsHtml(usual, false);
        $('#profileDanger').innerHTML = actionsHtml(fills.length ? ['reset', 'remove'] : ['remove'], true);
    }

    function onLifecycle(e) {
        const action = e.target.closest('button[data-lifecycle]')?.dataset.lifecycle;
        const vehicle = action && findVehicle(profileId);
        if (!vehicle) return;
        if (hasUnsavedVehicle()) { showToast('Save or discard your changes first'); return; }
        ({ fresh: askStartFresh, undoFresh: undoStartFresh, archive: archiveVehicle, restore: restoreVehicle, reset: askReset, remove: askRemove })[action](vehicle);
    }

    /** After a change to which vehicles exist or how they are tracked. */
    function showVehicleChange(message) {
        if (!editingId) clearReading();
        renderVehiclesUI();
        if (!editingId) renderFuelOptions();
        render();
        showToast(message);
    }

    // ─── Archive ───
    function archiveVehicle(vehicle) {
        const count = fillsOf(vehicle.id).length;
        showConfirm(`Archive ${vehicle.name}? It leaves the fuel form. ${count ? `Its ${count} ${count === 1 ? 'fill stays' : 'fills stay'} in your history and totals.` : ''} You can restore it from Settings.`, () => {
            // It may have been changed elsewhere while this was open.
            vehicle = findVehicle(vehicle.id) || vehicle;
            const saved = saveVehicles({ list: vehicles.filter(v => v.id !== vehicle.id), archived: [...removedVehicles, stamped(vehicle, vehicle, { state: true })] });
            if (!saved) return;
            showVehicleChange(`${vehicle.name} archived`);
            openProfile(vehicle.id, { keepPlace: true });
        }, { yes: 'Archive', destructive: false });
    }

    /** Also brings back a vehicle known only from its fills. */
    function restoreVehicle(vehicle) {
        const saved = saveVehicles({
            list: [...vehicles, stamped(vehicle, { ...vehicle, restoredAt: Date.now() }, { state: true })],
            archived: removedVehicles.filter(v => v.id !== vehicle.id),
            deleted: deletedVehicles.filter(v => v.id !== vehicle.id),
        });
        if (!saved) return;
        showVehicleChange(`${vehicle.name} is back on the fuel form`);
        openProfile(vehicle.id, { keepPlace: true });
    }

    // ─── Dialogs with something to fill in ───
    let onDialogSubmit = null;
    function openDialog(title, html, submitText, { destructive = false, onSubmit }) {
        $('#lifecycleTitle').textContent = title;
        $('#lifecycleBody').innerHTML = html;
        const submit = $('#lifecycleSubmit');
        submit.textContent = submitText;
        submit.disabled = false;
        submit.classList.toggle('btn-danger', destructive);
        submit.classList.toggle('btn-primary', !destructive);
        onDialogSubmit = onSubmit;
        $('#lifecycleModal').classList.remove('hidden');
    }

    function closeDialog() {
        $('#lifecycleModal').classList.add('hidden');
        onDialogSubmit = null;
    }

    const FIELD_LABEL = 'label';
    const FIELD = 'field';
    const choice = (type, name, value, label, checked) => `<label class="flex-1 cursor-pointer">
            <input type="${type}" name="${name}" value="${esc(value)}" ${checked ? 'checked' : ''} class="peer sr-only">
            <span class="choice">${esc(label)}</span>
        </label>`;

    // ─── Start Fresh ───
    function askStartFresh(vehicle) {
        const fills = fillsOf(vehicle.id);
        const setup = fuelSetup(vehicle, fills);
        const earliest = earliestStart(fills);
        const today = localToday();
        const start = earliest > today ? earliest : today;
        openDialog(`Start fresh with ${vehicle.name}`, `
            <p class="text-sm text-on-surface-variant">A new tracking period begins. Everything logged so far stays in your history. The last fill keeps its cost, without a distance.</p>
            <label class="flex flex-col gap-xs"><span class="${FIELD_LABEL}">Start date</span>
                <input id="freshDate" type="date" class="${FIELD}" value="${start}" min="${earliest}" max="${start}" required></label>
            <div class="flex flex-col gap-xs"><span class="${FIELD_LABEL}">Read distance from</span>
                <div class="flex gap-xs">${['trip', 'odometer'].map(m => choice('radio', 'freshMode', m, MODE_NAMES[m], vehicle.distanceMode === m)).join('')}</div></div>
            <label class="flex flex-col gap-xs" id="freshBaselineRow"><span class="${FIELD_LABEL}">Odometer now (km)</span>
                <input id="freshBaseline" type="number" inputmode="decimal" min="0" step="any" class="${FIELD}" placeholder="Not known"></label>
            <p class="hint" id="freshHint"></p>
            <div class="flex flex-col gap-xs"><span class="${FIELD_LABEL}">Main fuel</span>
                <div class="grid grid-cols-4 gap-xs">${FUELS.map(f => choice('radio', 'freshPrimary', f, f, f === setup.primary)).join('')}</div></div>
            <div class="flex flex-col gap-xs"><span class="${FIELD_LABEL}">Additional fuels</span>
                <div class="grid grid-cols-4 gap-xs">${FUELS.map(f => choice('checkbox', 'freshExtra', f, f, setup.additionals.includes(f))).join('')}</div></div>`,
        'Start Fresh', { onSubmit: () => beginPeriod(vehicle, earliest, start) });
        paintFreshForm();
    }

    function paintFreshForm() {
        const mode = picked('freshMode');
        const baselineRow = $('#freshBaselineRow');
        if (!baselineRow) return;
        baselineRow.classList.toggle('hidden', mode !== 'odometer');
        $('#freshHint').textContent = {
            trip: 'Reset the trip meter to 0 at your first fill in this period. Measuring starts there.',
            odometer: 'Measuring starts at your first fill in this period. This reading is kept as its starting point.',
        }[mode] || '';
        const primary = picked('freshPrimary');
        $$('input[name="freshExtra"]').forEach((box) => { box.disabled = box.value === primary; if (box.disabled) box.checked = false; });
    }

    function beginPeriod(vehicle, earliest, latest) {
        const start = $('#freshDate').value;
        const mode = picked('freshMode');
        const primaryFuel = picked('freshPrimary');
        if (!start || start < earliest || start > latest) { showToast(`Choose a date from ${formatDatePretty(earliest || latest)} to ${formatDatePretty(latest)}`); return; }
        if (!mode) { showToast('Choose trip meter or odometer'); return; }
        if (!primaryFuel) { showToast('Choose the main fuel'); return; }
        // It may have been changed elsewhere while this was open.
        vehicle = findVehicle(vehicle.id) || vehicle;
        const next = stamped(vehicle, startFresh(vehicle, {
            start, mode, primaryFuel, baseline: parseFloat($('#freshBaseline').value), additionalFuels: pickedAll('freshExtra'),
        }, generateId()));
        if (!saveVehicles({ list: vehicles.map(v => (v.id === vehicle.id ? next : v)) })) return;
        closeDialog();
        showVehicleChange(`New tracking period for ${vehicle.name}`);
        openProfile(vehicle.id, { keepPlace: true });
    }

    function undoStartFresh(vehicle) {
        const id = currentPeriod(vehicle, fillsOf(vehicle.id)).id;
        if (!saveVehicles({ list: vehicles.map(v => (v.id === vehicle.id ? stamped(vehicle, withoutPeriod(vehicle, id)) : v)) })) return;
        showVehicleChange('Back to the previous tracking period');
        openProfile(vehicle.id, { keepPlace: true });
    }

    // ─── Reset and permanent delete ───
    /**
     * Fills are only deleted for good when all of them are here and the account
     * will remember the deletion. Otherwise ones logged on another device would
     * stay behind, or an old device could bring deleted ones back.
     */
    function deletionBlocked() {
        // Signed out, with nobody known to own these fills: they are this device's.
        if (!store.owner() || (store.unclaimed() && !currentUser)) return null;
        if (!currentUser) return 'Sign in first: these fills belong to a Google account';
        return sync.canDeleteForGood() ? null : 'Go online and wait until everything is synced, then try again';
    }

    const fillsText = (list) => {
        const dates = list.map(f => f.date).sort();
        const spent = list.reduce((total, f) => total + f.spent, 0);
        return `${list.length} ${list.length === 1 ? 'fill' : 'fills'} from ${formatDatePretty(dates[0])} to ${formatDatePretty(dates.at(-1))}, ₹${formatNumber(spent)} in total`;
    };

    /** Backup first, or say it is not needed; only then can the button be pressed. */
    const safeguardHtml = () => `<div class="panel flex flex-col gap-sm">
            <button type="button" id="dialogBackup" class="btn btn-ghost w-full">Save a backup first</button>
            <label class="flex items-start gap-sm text-sm text-on-surface-variant cursor-pointer"><input type="checkbox" id="dialogSure" class="mt-[3px] w-4 h-4 shrink-0"> <span>I have a backup, or do not need one. I understand this cannot be undone.</span></label>
        </div>`;

    function paintDialogSafety() {
        const sure = $('#dialogSure');
        if (!sure) return;
        const name = $('#dialogName');
        $('#lifecycleSubmit').disabled = !sure.checked || Boolean(name && name.value.trim() !== name.dataset.expected);
    }

    function askReset(vehicle) {
        const blocked = deletionBlocked();
        if (blocked) { showToast(blocked); return; }
        const periods = periodSummaries(vehicle, fillsOf(vehicle.id), periodOf).filter(p => p.count);
        const scopes = [{ label: 'All fills', ids: fillsOf(vehicle.id).map(f => f.id) },
            ...(periods.length > 1 ? periods.map(p => ({
                label: `${p.isCurrent ? 'Current period' : 'Earlier period'}, from ${formatDatePretty(p.start)}`,
                ids: fillsOf(vehicle.id).filter(f => periodOf.get(f.id) === p.id).map(f => f.id),
            })) : [])];
        openDialog(`Reset ${vehicle.name}`, `
            <fieldset class="flex flex-col gap-sm"><legend class="${FIELD_LABEL} mb-xs">What to delete</legend>
                ${scopes.map((s, i) => `<label class="flex items-start gap-sm text-sm text-on-surface cursor-pointer"><input type="radio" name="resetScope" value="${i}" class="mt-[3px] shrink-0"> <span><b>${esc(s.label)}</b><br><span class="text-on-surface-variant">${esc(fillsText(entries.filter(f => s.ids.includes(f.id))))}</span></span></label>`).join('')}
            </fieldset>
            <p class="text-sm text-on-surface-variant">The profile stays: name, fuels, starting odometer and tracking method. Other vehicles and your items are not touched.${currentUser ? ' The fills are also deleted from your account and your other devices.' : ''}</p>
            ${safeguardHtml()}`,
        'Delete Fills', { destructive: true, onSubmit: () => {
            const scope = scopes[picked('resetScope')];
            if (!scope) { showToast('Choose what to delete'); return; }
            const isAll = scope === scopes[0];
            if (!deleteFills(vehicle.id, scope.ids)) return;
            if (isAll && vehicle.periods?.length && vehicles.some(v => v.id === vehicle.id)) {
                saveVehicles({ list: vehicles.map(v => (v.id === vehicle.id ? stamped(vehicle, { ...vehicle, periods: [] }) : v)) });
            }
            closeDialog();
            showVehicleChange(`${scope.ids.length} ${scope.ids.length === 1 ? 'fill' : 'fills'} of ${vehicle.name} deleted`);
            if (findVehicle(vehicle.id)) openProfile(vehicle.id, { keepPlace: true });
            else leaveProfile();
        } });
        paintDialogSafety();
    }

    function askRemove(vehicle) {
        const blocked = deletionBlocked();
        if (blocked) { showToast(blocked); return; }
        const fills = fillsOf(vehicle.id);
        openDialog(`Delete ${vehicle.name} permanently`, `
            <p class="text-sm text-on-surface-variant">This deletes the vehicle and ${fills.length ? `<b class="text-on-surface">${esc(fillsText(fills))}</b>` : 'its settings. It has no fills'}.${currentUser && fills.length ? ' They are also deleted from your account and your other devices.' : ''} Other vehicles and your items are not touched. If you only stopped using it, archive it instead.</p>
            ${safeguardHtml()}
            <label class="flex flex-col gap-xs"><span class="text-sm text-on-surface-variant">Type <b class="text-on-surface">${esc(vehicle.name)}</b> to confirm</span>
                <input id="dialogName" type="text" autocomplete="off" autocapitalize="off" data-expected="${esc(vehicle.name.trim())}" class="${FIELD}"></label>`,
        'Delete Permanently', { destructive: true, onSubmit: () => {
            if (!deleteFills(vehicle.id, fills.map(f => f.id), fills.length)) return;
            const others = (list) => list.filter(v => v.id !== vehicle.id);
            const gone = { id: vehicle.id, recordName: vehicle.recordName || null, at: nextStamp(vehicle) };
            // The fills go first: if this step fails, the vehicle is still there to delete again.
            if (!saveVehicles({ list: others(vehicles), archived: others(removedVehicles), deleted: [...others(deletedVehicles), gone] })) return;
            closeDialog();
            showVehicleChange(`${vehicle.name} deleted`);
            leaveProfile();
        } });
        paintDialogSafety();
    }

    /** Checked again here: the connection may have gone while the dialog was open. */
    function deleteFills(vehicleId, ids, total) {
        const blocked = deletionBlocked();
        if (blocked) { showToast(blocked); return false; }
        if (editingId && ids.includes(editingId)) resetForm();
        // Another device may have changed them while the dialog was open.
        const own = new Set(fillsOf(vehicleId).map(f => f.id));
        if (ids.some(id => !own.has(id)) || (total !== undefined && own.size !== total)) {
            closeDialog();
            showToast('The fills changed meanwhile. Please check again');
            return false;
        }
        try {
            sync.commit({ del: ids });
            return true;
        } catch (err) {
            console.error('Fills not deleted:', err);
            deriveEntries(store.rows());
            render();
            showToast('Nothing was deleted: storage is full');
            return false;
        }
    }

    function leaveProfile() {
        navigate('data');
    }

    // ═══════════════════════════════════════════════════════
    //  INIT
    // ═══════════════════════════════════════════════════════
    async function init() {
        if (isLoggedOut(store.owner())) store.signedOut({ hide: true });
        userFuelCities = loadUserFuelCities();
        store.refresh();
        populateCityDropdowns();
        syncPreferencesUI();
        setDefaultDate();
        renderVehiclesUI();
        initSyncStatus();
        bindEvents();
        initNavigation();
        if (location.hash === '#log') navigate('log');
        initTips();
        render();
        $('main').classList.remove('is-loading');

        // Fetch live fuel rates in background
        fetchLiveFuelPrices();

        // Initialize Firebase Auth which will load data
        initAuth();
    }

    function localToday() {
        const today = new Date();
        const mm = String(today.getMonth() + 1).padStart(2, '0');
        const dd = String(today.getDate()).padStart(2, '0');
        return `${today.getFullYear()}-${mm}-${dd}`;
    }

    function setDefaultDate() {
        dateInput.value = localToday();
    }

    /** Everything worked out from the stored rows: whose they are and how far they went. */
    function deriveEntries(rows) {
        const complete = rows.map(r => (r.id ? r : { ...r, id: generateId() }));
        removedVehicles = store.flag('removedVehicles') || [];
        deletedVehicles = store.flag('deletedVehicles') || [];
        vehicles = vehicleList(savedVehicles(), complete, [...removedVehicles, ...deletedVehicles].map(v => v.id));
        const linked = linkFills(complete, knownVehicles());
        entries = linked.entries;
        odometerAt = linked.odometer;
        periodOf = linked.periodOf;
        const byId = new Map(entries.map(e => [e.id, e]));
        closers = new Map([...linked.previous].map(([closer, tank]) => [tank, byId.get(closer)]));
        doubtful = oddTanks(entries, keyOf, closerOf);
        return entries;
    }

    // ═══════════════════════════════════════════════════════
    // ═══════════════════════════════════════════════════════
    //  FIREBASE FIRESTORE & AUTH
    // ═══════════════════════════════════════════════════════
    
    function initAuth() {
        updateAuthUI(wasSignedIn());
        onAuthStateChanged(auth, (user) => {
            const shownFor = accountKnown ? currentUser?.uid : store.owner();
            const isSwitch = accountKnown ? shownFor !== user?.uid : Boolean(user && shownFor && !store.unclaimed() && shownFor !== user.uid);
            accountKnown = true;
            if (isSwitch) closeAccountWork();
            rememberSignIn(Boolean(user));
            stopListening();
            sync.stop();
            currentUser = user;
            updateAuthUI();
            try {
                store.resolveOwner(user ? user.uid : null);
                if (user) {
                    noteLogOut(null);
                    sync.start(user.uid);
                } else {
                    store.signedOut({ hide: isLoggedOut(store.owner()) });
                }
            } catch (err) {
                console.error('Could not prepare local data:', err);
                sync.stop();
                showToast('Could not open this account here: storage full?');
                return;
            }
            showLocalData();
            if (isSwitch) resetForm();
            if (user) loadFirestoreData();
            else if (store.hasAccount()) showToast('Your Google session ended. Showing this device\'s copy: sign in to sync');
        });
    }

    /** Whatever was being asked, typed, searched or edited was about the account before. */
    function closeAccountWork() {
        confirmOverlay.classList.add('hidden');
        confirmYes.onclick = confirmNo.onclick = null;
        closeDialog();
        $('#lifecycleBody').innerHTML = '';
        closeVehicleModalDialog();
        vehicleForm.reset();
        toastEl.classList.remove('toast-show');
        historySearch.value = '';
        clearFilters();
        if (profileId) {
            vehicleFormStart = null;
            leaveProfile();
        }
        for (const id of ['#profileName', '#profileId', '#profileIcon', '#profileTracking', '#profileActions', '#profileDanger']) $(id).textContent = '';
    }

    /** Re-read everything this device holds for the current account. */
    function showLocalData() {
        if (editingId) resetForm();
        userFuelCities = loadUserFuelCities();
        store.refresh();
        populateCityDropdowns();
        syncPreferencesUI();
        renderVehiclesUI();
        render();
        paintSyncBadge();
    }

    function handleSyncEvent(event) {
        if (event.type === 'owner') {
            showLocalData();
            listenToSettings();
        } else if (event.type === 'rows') {
            // Snapshots also arrive when only the connection state changed.
            const now = JSON.stringify(entries);
            if (JSON.stringify(vehicles) !== vehiclesShown) renderVehiclesUI();
            if (now !== renderedRows) render();
            renderedRows = now;
            if (event.adopted) showToast(`Syncing ${event.adopted} ${event.adopted === 1 ? 'entry' : 'entries'} saved on this device`);
            else if (event.replaced) showToast(`${event.replaced} ${event.replaced === 1 ? 'entry has' : 'entries have'} a newer version from another device`);
        }
        paintSyncBadge();
        paintWelcome();
        if (dataStorageType) dataStorageType.textContent = describeSync(storageStatus());
    }

    function updateAuthUI(isSignedIn = Boolean(currentUser)) {
        const icon = isSignedIn ? 'logout' : 'login';
        sidebarLoginText.textContent = isSignedIn ? 'Logout' : 'Sign in with Google';
        mobileLoginText.textContent = isSignedIn ? 'Logout' : 'Login';
        $('#sidebarLoginIcon').dataset.icon = icon;
        $('#mobileLoginIcon').dataset.icon = icon;
    }

    async function handleLoginClick() {
        if (currentUser) {
            await logOut();
        } else {
            const provider = new GoogleAuthProvider();
            try {
                await signInWithPopup(auth, provider);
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

    function stopListening() {
        for (const unsubscribe of [unsubscribeSnapshot, unsubscribeVehiclesSnapshot, unsubscribePreferencesSnapshot]) {
            if (unsubscribe) unsubscribe();
        }
        unsubscribeSnapshot = unsubscribeVehiclesSnapshot = unsubscribePreferencesSnapshot = null;
        vehiclesLive = false;
        citiesSent = citiesInCloud = settingsSync = null;
    }

    function listenToSettings() {
        if (!currentUser || unsubscribeVehiclesSnapshot) return;

        // Listen for preferences
        const prefRef = doc(dbFirestore, 'users', currentUser.uid, 'settings', 'preferences');
        unsubscribePreferencesSnapshot = onSnapshot(prefRef, { includeMetadataChanges: true }, onPreferences, (err) => {
            settingsSync = false;
            paintPrivacyNote();
            console.warn("Preferences listener offline/fallback:", err);
        });

        // Listen for vehicles
        const vehRef = doc(dbFirestore, 'users', currentUser.uid, 'settings', 'vehicles');
        unsubscribeVehiclesSnapshot = onSnapshot(vehRef, { includeMetadataChanges: true }, onVehicles, (err) => {
            vehiclesLive = false;
            console.warn("Vehicles listener offline/fallback:", err);
        });
    }

    function loadFirestoreData() {
        if (!currentUser) return;
        stopListening();

        // Nothing from this account may touch the rows on this device until it
        // is settled whose they are; handleSyncEvent('owner') carries on.
        if (sync.status().state !== 'undecided') listenToSettings();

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

    /** The odometer reading to show for a fill. A trip-meter fill has none to show. */
    function odometerOf(entry) {
        const log = readLog(entry);
        return log && log.mode !== 'odometer' ? 0 : odometerAt.get(entry.id) || 0;
    }

    // ═══════════════════════════════════════════════════════
    //  NAVIGATION
    // ═══════════════════════════════════════════════════════
    function initNavigation() {
        // Sidebar links
        $$('.nav-link').forEach(link => {
            link.addEventListener('click', () => navigate(link.dataset.page));
        });
        // Bottom nav links
        $$('.bottom-nav-link').forEach(link => {
            link.addEventListener('click', () => navigate(link.dataset.page));
        });
    }

    function navigate(page) {
        if (page !== 'vehicle' && hasUnsavedVehicle()) { leaveVehicleForm(() => navigate(page)); return; }
        // Hide all pages
        $$('.page-section').forEach(s => s.classList.add('hidden'));
        // Show target page
        const target = $(`#page-${page}`);
        if (target) {
            target.classList.remove('hidden');
        }

        if (page !== 'vehicle') { profileId = null; paintUnsaved(); }
        const section = page === 'vehicle' ? 'data' : page;

        // Update sidebar active
        $$('.nav-link').forEach(l => l.classList.toggle('active', l.dataset.page === section));
        // Update bottom nav active
        $$('.bottom-nav-link').forEach(l => l.classList.toggle('active', l.dataset.page === section));

        // Scroll to top
        window.scrollTo(0, 0);
    }

    // ═══════════════════════════════════════════════════════
    //  EVENTS
    // ═══════════════════════════════════════════════════════
    function bindEvents() {
        fuelForm.addEventListener('submit', handleSubmit);
        cancelEditBtn.addEventListener('click', cancelEdit);
        deleteEditBtn.addEventListener('click', () => {
            if (editingId) deleteEntry(editingId);
        });

        if (sidebarLoginBtn) sidebarLoginBtn.addEventListener('click', handleLoginClick);
        if (mobileLoginBtn) mobileLoginBtn.addEventListener('click', handleLoginClick);

        // Live calculation
        kmInput.addEventListener('input', () => {
            calculateLive();
        });
        priceInput.addEventListener('input', () => {
            priceInput.dataset.suggested = '';
            checkPriceInputDirty();
            calculateLive();
        });
        spentInput.addEventListener('input', calculateLive);
        dateInput.addEventListener('change', calculateLive);
        modeChangeBtn.addEventListener('click', () => { modeOpen = true; calculateLive(); });
        modeDefaultBtn.addEventListener('click', makeModeDefault);
        missedInput.addEventListener('change', calculateLive);
        odoFullBtn.addEventListener('click', () => { fullReading = !fullReading; kmInput.value = ''; calculateLive(); kmInput.focus(); });

        if (resetFuelPriceBtn) {
            resetFuelPriceBtn.addEventListener('click', () => {
                updateLivePriceUI({ forceInput: true });
                const fuelType = selectedFuel();
                showToast(`Price reset to ₹${usualPrice(fuelType).toFixed(2)}`);
            });
        }

        if (fuelCitySelect) {
            fuelCitySelect.addEventListener('change', (e) => {
                const newCity = e.target.value;
                const fuelType = selectedFuel();
                const vehicle = formVehicle();
                if (vehicle?.cities?.[fuelType]) {
                    changeVehicle(vehicle.id, { cities: { ...vehicle.cities, [fuelType]: newCity } });
                } else {
                    chooseCity(fuelType, newCity);
                    syncPreferencesUI();
                }
                updateLivePriceUI({ forceInput: true });
                const cityName = getCityName(newCity);
                const liveRate = getLiveRate(fuelType, newCity);
                showToast(`${fuelType} city set to ${cityName} (₹${liveRate.toFixed(2)})`);
            });
        }

        if (prefPetrolCity) {
            prefPetrolCity.addEventListener('change', (e) => {
                chooseCity('Petrol', e.target.value);
                syncPreferencesUI();
                const isPetrol = $('input[name="fuelType"]:checked')?.value === 'Petrol';
                updateLivePriceUI({ forceInput: isPetrol });
                showToast(`Default Petrol city set to ${getCityName(e.target.value)}`);
            });
        }

        if (prefCngCity) {
            prefCngCity.addEventListener('change', (e) => {
                chooseCity('CNG', e.target.value);
                syncPreferencesUI();
                const isCng = $('input[name="fuelType"]:checked')?.value === 'CNG';
                updateLivePriceUI({ forceInput: isCng });
                showToast(`Default CNG city set to ${getCityName(e.target.value)}`);
            });
        }

        fuelRadioGroup.addEventListener('change', () => updateLivePriceUI({ forceInput: true }));
        vehicleRadioGroup.addEventListener('change', () => {
            if (!editingId) clearReading();
            renderFuelOptions();
        });
        modeGroup.addEventListener('change', () => {
            if (!editingId) { kmInput.value = ''; fullReading = false; }
            calculateLive();
        });
        fuelSetupPrompt.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-fuel]');
            if (btn) chooseMainFuel(btn.dataset.fuel);
        });

        // History filters
        historyFilters.addEventListener('click', (e) => {
            const pill = e.target.closest('.filter-pill');
            if (!pill) return;
            const [kind, id] = [pill.dataset.filter.split(':')[0], pill.dataset.filter.slice(pill.dataset.filter.indexOf(':') + 1)];
            // A vehicle and a fuel can be chosen together; choosing one again lets go of it.
            filters = kind === 'All' ? { vehicle: null, fuel: null } : { ...filters, [kind]: filters[kind] === id ? null : id };
            renderFilters();
            renderHistory();
        });

        $('#periodFilter').addEventListener('click', (e) => {
            const months = e.target.closest('[data-months]')?.dataset.months;
            if (months === undefined) return;
            periodMonths = Number(months);
            renderFilters();
            renderHistory();
        });
        $('#insights').addEventListener('click', onInsightClick);
        historyList.addEventListener('click', (e) => {
            const undo = e.target.closest('[data-unconfirm]');
            if (undo) setConfirmed(undo.dataset.unconfirm);
            else onInsightClick(e);
        });
        $('#logScope').addEventListener('click', (e) => { if (e.target.closest('button')) emptyAddBtn.click(); });
        $('#topInsightsList').addEventListener('click', onInsightClick);
        $('#allInsightsBtn').addEventListener('click', () => navigate('history'));
        $('#garageList').addEventListener('click', (e) => {
            const log = e.target.closest('[data-log-for]');
            const open = e.target.closest('[data-open-vehicle]');
            if (log) startFill(log.dataset.logFor);
            else if (open) openProfile(open.dataset.openVehicle);
        });

        // History search
        historySearch.addEventListener('input', renderHistory);

        // Empty state → go to dashboard
        emptyAddBtn.addEventListener('click', () => {
            if (!entries.length) { navigate('log'); return; }
            clearFilters();
            periodMonths = 0;
            renderFilters();
            renderHistory();
        });

        // Data actions
        exportJsonBtn.addEventListener('click', exportBackup);
        exportCsvBtn.addEventListener('click', () => exportCSV(entries, 'all'));
        $('#exportFilteredBtn').addEventListener('click', () => exportCSV(shownFills(), 'filtered'));
        $('#openFiltersBtn').addEventListener('click', () => navigate('history'));
        importFile.addEventListener('change', handleImport);
        clearBtn.addEventListener('click', handleClear);
        $('#addLocalBtn').addEventListener('click', askAddLocal);
        $('#hideAccountBtn').addEventListener('click', hideAccount);

        // Confirm dialog
        confirmNo.addEventListener('click', () => confirmOverlay.classList.add('hidden'));

        // Vehicle Modal events
        openAddVehicleBtn.addEventListener('click', () => openVehicleModalDialog());
        closeVehicleModal.addEventListener('click', closeVehicleModalDialog);
        cancelVehicleBtn.addEventListener('click', closeVehicleModalDialog);
        vehicleForm.addEventListener('submit', handleSaveVehicle);
        $$('input[name="newPrimaryFuel"], input[name="newAdditionalFuel"]').forEach(r => r.addEventListener('change', onFuelChoice));
        $('#manageVehiclesList').addEventListener('click', (e) => {
            const row = e.target.closest('button[data-vehicle]');
            if (row) openProfile(row.dataset.vehicle);
        });

        // Vehicle profile
        $('#profileBack').addEventListener('click', leaveProfile);
        vehicleForm.addEventListener('input', paintUnsaved);
        vehicleForm.addEventListener('change', paintUnsaved);
        $('#unsavedSave').addEventListener('click', saveVehicleChanges);
        $('#unsavedDiscard').addEventListener('click', discardVehicleChanges);
        $$('a[href="inventory.html"]').forEach(link => link.addEventListener('click', (e) => {
            if (!hasUnsavedVehicle()) return;
            e.preventDefault();
            leaveVehicleForm(() => { window.location.href = link.href; });
        }));
        window.addEventListener('beforeunload', (e) => { if (hasUnsavedVehicle()) e.preventDefault(); });
        $('#page-vehicle').addEventListener('click', onLifecycle);
        $('#lifecycleCancel').addEventListener('click', closeDialog);
        $('#lifecycleForm').addEventListener('submit', (e) => { e.preventDefault(); onDialogSubmit?.(); });
        $('#lifecycleForm').addEventListener('input', () => { paintFreshForm(); paintDialogSafety(); });
        $('#lifecycleForm').addEventListener('click', (e) => { if (e.target.id === 'dialogBackup') exportBackup(); });
        $('#welcomeAddBtn').addEventListener('click', () => openVehicleModalDialog());
        $('#welcomeSignInBtn').addEventListener('click', handleLoginClick);
    }

    /** The entry open in the form, or undefined when logging a new one. */
    function editedEntry() {
        return editingId ? entries.find(en => en.id === editingId) : undefined;
    }

    function clearReading() {
        kmInput.value = '';
        missedInput.checked = false;
        fullReading = false;
    }

    /** Selected vehicle; an edited fill keeps its own when that vehicle was deleted. */
    function formVehicle() {
        const edited = editedEntry();
        const id = $('input[name="vehicleType"]:checked')?.value || (edited && keyOf(edited));
        return id ? findVehicle(id) : null;
    }

    /** Offer the fuels this vehicle runs on, and its usual way of measuring distance. */
    function renderFuelOptions({ keepFuel = false } = {}) {
        const vehicle = formVehicle();
        const edited = editedEntry();
        const setup = vehicle ? fuelSetup(vehicle, fillsOf(vehicle.id)) : { primary: null, additionals: [], options: [] };
        const known = setup.primary ? [setup.primary, ...setup.additionals] : setup.options;
        const isOwn = edited && vehicle && keyOf(edited) === vehicle.id;
        const fuels = [...new Set([...known, isOwn && edited.fuelType].filter(Boolean))];
        const current = selectedFuel();
        const chosen = (keepFuel && fuels.includes(current) && current) || (isOwn && edited.fuelType) || setup.primary || fuels[0];
        const caption = (fuel) => {
            if (fuels.length < 2 || !setup.primary) return '';
            return `<span class="block text-xs font-semibold opacity-80">${fuel === setup.primary ? 'Main' : 'Additional'}</span>`;
        };

        fuelRadioGroup.innerHTML = fuels.map(f => `<label class="flex-1 cursor-pointer">
                <input type="radio" name="fuelType" value="${esc(f)}" ${f === chosen ? 'checked' : ''} class="peer sr-only">
                <div class="choice">${esc(f)}${caption(f)}</div>
            </label>`).join('') || '<p class="hint py-sm">Add a vehicle to choose its fuel.</p>';

        const mustAsk = Boolean(vehicle) && !setup.primary;
        fuelSetupPrompt.classList.toggle('hidden', !mustAsk);
        if (mustAsk) {
            fuelSetupPrompt.innerHTML = `<p class="text-sm text-on-surface">Which fuel does <b>${esc(vehicle.name)}</b> mainly run on? Distance is measured between fills of this fuel.</p>
                <div class="flex flex-wrap gap-sm">${(setup.options.length ? setup.options : FUELS).map(f => `<button type="button" data-fuel="${esc(f)}" class="btn btn-ghost">${esc(f)}</button>`).join('')}</div>`;
        }

        if (!keepFuel) {
            const log = isOwn ? readLog(edited) : null;
            const usual = edited ? null : vehicle?.distanceMode;
            pick('distanceMode', log?.role === 'primary' ? log.mode : usual);
            modeOpen = false;
        }
        updateLivePriceUI({ forceInput: !edited && chosen !== current });
    }

    function changeVehicle(id, change) {
        // Another tab may have saved since this list was read.
        deriveEntries(store.rows());
        return saveVehicles({ list: vehicles.map(v => (v.id === id ? stamped(v, { ...v, ...change }) : v)) });
    }

    function makeModeDefault() {
        const vehicle = formVehicle();
        const mode = picked('distanceMode');
        if (!vehicle || !changeVehicle(vehicle.id, { distanceMode: mode })) return;
        modeOpen = false;
        render();
        showToast(`${MODE_NAMES[mode]} is now the default for ${vehicle.name}`);
    }

    function chooseMainFuel(fuel) {
        const vehicle = formVehicle();
        if (!vehicle) return;
        const { options } = fuelSetup(vehicle, fillsOf(vehicle.id));
        const others = options.filter(f => f !== fuel);
        if (!changeVehicle(vehicle.id, { primaryFuel: fuel, additionalFuels: others, additionalFuel: others[0] || null })) return;
        renderFuelOptions({ keepFuel: true });
        render();
        showToast(`${vehicle.name} runs mainly on ${fuel}`);
    }

    /** With some room to spare: a trip this vehicle has made before may be made again. */
    function longestCycle(vehicle) {
        const ROOM = 1.2;
        return vehicle ? ROOM * Math.max(0, ...fillsOf(vehicle.id).map(f => f.distanceDriven || 0)) : 0;
    }

    /**
     * What the form says right now. `keepsOld`: a fill from an older version
     * whose reading was not touched, so it stays exactly what it was.
     */
    function readForm() {
        const vehicle = formVehicle();
        const fuelType = selectedFuel();
        const edited = editedEntry();
        const log = edited ? readLog(edited) : null;
        const isSame = Boolean(edited && vehicle) && keyOf(edited) === vehicle.id && edited.fuelType === fuelType;
        const setup = vehicle ? fuelSetup(vehicle, fillsOf(vehicle.id)) : null;

        let role = null;
        if (isSame) role = log ? log.role : (edited.status === 'support' ? 'additional' : 'primary');
        else if (setup?.primary) role = fuelType === setup.primary ? 'primary' : 'additional';

        const mode = picked('distanceMode');
        const text = kmInput.value.trim();
        const asTyped = expandOdometer(text).reading;
        const isOld = isSame && !log;
        const keepsOld = isOld && (role === 'additional' || (!mode && asTyped === edited.km));
        const price = parseFloat(priceInput.value);
        const spent = parseFloat(spentInput.value);

        const missedBefore = role === 'primary' && missedInput.checked;

        const draftWith = (reading) => {
            const safePrice = price > 0 ? price : 1;
            const safeSpent = spent > 0 ? spent : 0;
            const { period: _, missedBefore: __, ...rest } = edited || {};
            const date = dateInput.value;
            // A fill stays in the period it was logged in, unless it moves to another date or vehicle.
            const period = isSame && edited.date === date ? edited.period : periodFor(vehicle, fillsOf(vehicle.id), date);
            const plain = {
                ...rest,
                ...(period && { period }),
                ...(missedBefore && { missedBefore }),
                id: editingId || 'draft',
                price: safePrice, spent: safeSpent, qty: +(safeSpent / safePrice).toFixed(3),
                unit: `km/${fuelUnit(fuelType)}`,
                date,
                createdAt: edited?.createdAt || Date.now(),
                updatedAt: nextStamp(edited),
            };
            return keepsOld ? plain : { ...plain, ...logFor(vehicle, { fuelType, role, mode: mode || 'unknown', reading }) };
        };

        let preview = null;
        if (vehicle && fuelType && role === 'primary') preview = previewFill(entries, draftWith(null), knownVehicles());
        const hasPrevious = Boolean(preview?.closed);
        // The first fill in trip mode has nothing to measure yet.
        const needsReading = role === 'primary' && (mode === 'odometer'
            || (mode === 'trip' && !missedBefore && (hasPrevious || log?.reading > 0))
            || (isOld && !mode));

        // Only the last three digits, when there is an earlier reading to complete them with.
        const prefix = mode === 'odometer' && !editingId ? odometerPrefix(preview?.before) : '';
        const { reading: typed, status: readAs } = expandOdometer(text, prefix && !fullReading ? preview.before : undefined, longestCycle(vehicle));
        const reading = needsReading && mode ? typed : null;
        const draft = vehicle && fuelType && role ? draftWith(reading) : null;
        if (preview && reading !== null) preview = previewFill(entries, draft, knownVehicles());
        return { vehicle, fuelType, role, mode, typed, readAs, prefix, missedBefore, isOld, keepsOld, price, spent, needsReading, reading, hasPrevious, preview, draft };
    }

    // ═══════════════════════════════════════════════════════
    //  LIVE CALCULATION
    // ═══════════════════════════════════════════════════════
    function distanceTexts({ role, mode, fuelType, isOld, hasPrevious, preview, vehicle, missedBefore, draft }) {
        if (role === 'additional') {
            return ['Distance', `No distance needed: ${fuelType} is the additional fuel, so only its cost is recorded. Do not reset the trip meter for this fill.`];
        }
        if (isOld && !mode) {
            return ['Distance as Saved', 'Saved by an older version. Leave it as it is, or choose above what this number shows to correct it.'];
        }
        const first = draft?.period && fillsOf(vehicle.id).length ? 'First fill of this tracking period' : 'First fill for this vehicle';
        if (mode === 'trip' && missedBefore) {
            return ['Trip Meter', 'The last fill keeps its cost, but its distance stays unknown. Reset the trip meter to 0 now.'];
        }
        if (mode === 'trip') {
            return hasPrevious
                ? ['Trip Meter (km)', `What the trip meter shows since the last ${preview.closed.fuelType} fill.`]
                : ['Trip Meter', `${first}. Reset the trip meter to 0 after refuelling. Your next fill records the distance.`];
        }
        if (mode === 'odometer') {
            const label = 'Odometer Reading (km)';
            if (!hasPrevious) {
                const start = baselineOf(vehicle, draft?.period);
                return [label, `${first}: enter what the odometer shows now.${start !== null ? ` It started at ${formatNumber(start)} km.` : ''}`];
            }
            if (missedBefore) return [label, 'The last fill keeps its cost, but its distance stays unknown. Counting starts again from this reading.'];
            return [label, preview.before === undefined
                ? 'The last fill has no odometer reading, so its distance stays unknown. Counting starts from this one.'
                : `Last reading: ${formatNumber(preview.before)} km.`];
        }
        if (mode === 'unknown') {
            return ['Distance', hasPrevious
                ? 'The last fill keeps its cost, but its distance stays unknown. If you use the trip meter, reset it to 0 now.'
                : 'That is fine. Your next fill can record the distance.'];
        }
        return ['Distance', vehicle ? 'Choose what you read the distance from.' : ''];
    }

    /** The choice of reading, folded away while the vehicle's usual one applies. */
    function paintReading({ vehicle, role, mode, prefix, typed, needsReading, hasPrevious }) {
        const isShown = Boolean(vehicle) && role !== 'additional';
        const usual = vehicle?.distanceMode;
        const isOpen = isShown && (modeOpen || !mode || missedInput.checked || (usual && mode !== usual));
        modePanel.classList.toggle('hidden', !isOpen);
        modeChangeBtn.classList.toggle('hidden', !isShown || isOpen);
        $('#modeNote').classList.toggle('hidden', !(usual && mode && mode !== usual));
        modeDefaultBtn.classList.toggle('hidden', mode === 'unknown' || !vehicles.some(v => v.id === vehicle?.id));
        $('#missedRow').classList.toggle('hidden', !hasPrevious || mode === 'unknown');

        const isShort = Boolean(prefix) && !fullReading;
        const prefixEl = $('#odoPrefix');
        prefixEl.classList.toggle('hidden', !isShort);
        prefixEl.textContent = prefix;
        kmInput.placeholder = isShort ? '_ _ _' : '0.0';
        kmInput.setAttribute('aria-label', isShort ? `Last three digits after ${prefix}` : '');
        odoFullBtn.classList.toggle('hidden', !prefix || !needsReading);
        odoFullBtn.textContent = fullReading ? 'Last 3 digits' : 'Full reading';
        const result = $('#odoResult');
        result.classList.toggle('hidden', !isShort || typed === null);
        result.textContent = typed === null ? '' : `Full reading: ${formatNumber(typed)} km`;
    }

    function calculateLive() {
        const form = readForm();
        const { role, fuelType, price, spent, needsReading, preview } = form;
        const unit = fuelUnit(fuelType);

        const [label, hint] = distanceTexts(form);
        kmLabel.textContent = label;
        kmHint.textContent = hint;
        kmHint.classList.toggle('hidden', !hint);
        $('#kmField').classList.toggle('hidden', !needsReading);
        kmInput.disabled = !needsReading;
        paintReading(form);
        distanceBlock.classList.toggle('hidden', !form.vehicle);

        $('#new-cycle-qty').textContent = price > 0 && spent > 0 ? `${(spent / price).toFixed(3)} ${unit}` : '--';
        $('#new-cycle-note').textContent = role === 'additional' ? 'Not measured for this fuel' : 'Pending next fueling';

        const closed = preview?.closed;
        const prevBox = $('#preview-previous-cycle');
        prevBox.classList.toggle('hidden', !closed);
        prevBox.classList.toggle('flex', Boolean(closed));
        $('#new-cycle-title').textContent = role === 'additional' ? 'Additional Fuel' : (closed ? 'New Fuel Cycle' : 'Starting Fuel Cycle');
        if (!closed) return;

        const distance = form.reading !== null || form.keepsOld ? closed.distanceDriven : null;
        const from = $('#prev-cycle-from');
        from.textContent = form.mode === 'odometer' && distance !== null ? `${formatNumber(form.reading)} − ${formatNumber(preview.before)}` : '';
        from.classList.toggle('hidden', !from.textContent);
        $('#prev-cycle-amount').textContent = '₹' + closed.spent.toFixed(2);
        $('#prev-cycle-qty').textContent = `${closed.qty} ${fuelUnit(closed.fuelType)}`;
        $('#prev-cycle-distance').textContent = distance === null ? '? km' : `${formatNumber(distance)} km`;
        $('#prev-cycle-mileage').textContent = distance && closed.mileage ? `${closed.mileage.toFixed(2)} km/${fuelUnit(closed.fuelType)}` : '--';
        $('#prev-cycle-cost').textContent = distance && closed.costPerKm ? `₹${closed.costPerKm.toFixed(2)}/km` : '--';
    }

    // ═══════════════════════════════════════════════════════
    //  FORM SUBMIT (Add / Edit)
    // ═══════════════════════════════════════════════════════
    // True from the moment a save starts until the button returns to normal.
    // pointer-events-none alone did not cover Enter in a text field, and the
    // entry was pushed into `entries` before the button was ever disabled.
    let saving = false;

    /** What stops this form from being saved, or null. */
    function formProblem({ vehicle, fuelType, role, mode, isOld, keepsOld, price, spent, needsReading, typed, readAs }) {
        if (!vehicle || !fuelType) return 'Please select fuel type and vehicle';
        if (!role) return `Choose the main fuel for ${vehicle.name} first`;
        if (role === 'primary' && !mode && !keepsOld) return isOld ? 'Choose what this number shows: trip meter or odometer' : 'Choose trip meter, odometer or not sure';
        if (needsReading && !keepsOld && readAs === 'incomplete') return 'Type all three last digits, for example 005, or use Full reading';
        if (needsReading && !keepsOld && !(typed !== null && typed >= 0)) return mode === 'trip' ? 'Enter the trip meter reading, or choose Not sure' : 'Enter the full odometer reading, or choose Not sure';
        if (!(price > 0) || !(spent > 0) || !dateInput.value) return 'Please fill all fields with valid numbers';
        return null;
    }

    function warningText(code, { reading, preview, vehicle, draft }) {
        const km = (n) => `${formatNumber(n)} km`;
        return {
            lower: () => `${km(reading)} is less than the last reading of ${km(preview.before)}. If the meter was replaced or reset, save it: the last fill then has no known distance and counting starts again from here.`,
            'below-start': () => `${km(reading)} is less than the ${km(baselineOf(vehicle, draft?.period))} where tracking of ${vehicle.name} started.`,
            'above-next': () => `${km(reading)} is more than the reading at a later fill.`,
            crossing: () => `The last three digits are lower than at the last fill, so this is read as ${km(reading)}. If that is wrong, go back and use Full reading.`,
            ambiguous: () => `This is read as ${km(reading)}. If it should be ${km(reading + 1000)}, go back and use Full reading.`,
            zero: () => 'That is 0 km since the last fill.',
            unusual: () => `${describeOdd(unusualTank({ reading, preview, vehicle, draft }), `km/${fuelUnit(preview.closed.fuelType)}`)} If it is right, save it.`,
            large: () => `That is ${km(preview.closed.distanceDriven)} since the last fill.`,
        }[code]();
    }

    /** Would this reading give the tank it closes a figure unlike all the others? */
    function unusualTank({ preview, draft, reading }) {
        const tank = preview?.closed;
        if (!tank || reading === null || isConfirmed(tank, draft)) return null;
        const odd = judgeTank(tank, fillsOf(keyOf(tank)).filter(e => e.fuelType === tank.fuelType), draft.qty);
        return odd && { tank, ...odd };
    }

    function handleSubmit(e) {
        e.preventDefault();
        if (saving) return;
        const form = readForm();
        const problem = formProblem(form);
        if (problem) { showToast(problem); return; }

        const readingWarnings = form.reading !== null && ['crossing', 'ambiguous'].includes(form.readAs) ? [form.readAs] : [];
        const isUnusual = !form.keepsOld && Boolean(unusualTank(form));
        const others = (form.preview?.warnings || []).filter(code => !(isUnusual && code === 'large'));
        const warnings = form.keepsOld ? [] : [...readingWarnings, ...others, ...(isUnusual ? ['unusual'] : [])];
        if (warnings.length === 0) { saveEntry(form); return; }
        showConfirm(`${warnings.map(code => warningText(code, form)).join(' ')} Save it?`, () => {
            // Saving it after this question is the confirmation.
            const draft = isUnusual ? { ...form.draft, confirmedKm: form.preview.closed.distanceDriven } : form.draft;
            if (!saving) saveEntry({ ...form, draft });
        }, { yes: 'Save', no: 'Go back', destructive: false });
    }

    /** The first fill of a vehicle from an older version settles how it is tracked. */
    function rememberSetup({ vehicle, mode, role }) {
        if (!vehicles.some(v => v.id === vehicle.id)) return;
        const { primary, additionals } = fuelSetup(vehicle, fillsOf(vehicle.id));
        const change = {
            ...(!vehicle.primaryFuel && primary && { primaryFuel: primary, additionalFuels: additionals, additionalFuel: additionals[0] || null }),
            ...(!vehicle.distanceMode && role === 'primary' && mode && mode !== 'unknown' && { distanceMode: mode }),
        };
        // The fill is saved either way; at worst the app asks again next time.
        if (Object.keys(change).length) changeVehicle(vehicle.id, change);
    }

    function saveEntry(form) {
        const origHtml = submitBtn.innerHTML;
        const wasEditing = Boolean(editingId);
        try {
            saving = true;
            submitBtn.disabled = true;
            submitBtn.setAttribute('aria-busy', 'true');
            submitBtn.innerHTML = `<span class="icon text-[18px] spin" data-icon="sync" aria-hidden="true"></span><span>Saving...</span>`;
            submitBtn.classList.add('pointer-events-none');

            // On this device before anything else. Uploading carries on by itself.
            sync.commit({ set: [{ ...form.draft, id: editingId || generateId() }] });
            if (!wasEditing) rememberSetup(form);
            keepStorage();

            setTimeout(() => {
                submitBtn.innerHTML = `<span class="icon text-[18px]" data-icon="check" aria-hidden="true"></span><span>Saved!</span>`;
                submitBtn.classList.replace('btn-primary', 'btn-secondary');

                setTimeout(() => {
                    const resetTrip = form.role === 'primary' && form.mode === 'trip';
                    showToast(wasEditing ? 'Entry updated' : `Entry saved${resetTrip ? '. Reset Trip Meter to 0.' : ''}`);
                    resetForm();
                    finishSaving(origHtml);
                    // Back to where the result shows, unless the person has moved on.
                    if (!$('#page-log').classList.contains('hidden')) navigate(wasEditing ? 'history' : 'dashboard');
                    render();
                }, 900);
            }, 200);
        } catch (err) {
            console.error('Save failed:', err);
            finishSaving(origHtml);
            // Read only: storage may be full, and that must not hide the message.
            deriveEntries(store.rows());
            render();
            showToast('Save failed: ' + (err.message || 'unknown error'));
        }
    }

    function finishSaving(html) {
        submitBtn.innerHTML = html;
        submitBtnText = $('#submitBtnText');
        submitBtnText.textContent = editingId ? 'Update Entry' : 'Save Entry';
        submitBtn.classList.replace('btn-secondary', 'btn-primary');
        submitBtn.classList.remove('pointer-events-none');
        submitBtn.disabled = false;
        submitBtn.setAttribute('aria-busy', 'false');
        saving = false;
    }

    // ─── Edit ───
    function startEdit(id) {
        const entry = entries.find(en => en.id === id);
        if (!entry) return;

        editingId = id;

        // A fill of a deleted vehicle leaves every option unselected.
        $$('input[name="vehicleType"]').forEach((radio) => { radio.checked = false; });
        renderVehiclesUI({ select: keyOf(entry) });

        // What was typed, not the odometer worked out from it: showing the
        // latter saved it back as if it had been typed.
        const log = readLog(entry);
        kmInput.value    = (log ? log.reading : entry.km) ?? '';
        missedInput.checked = entry.missedBefore === true;
        fullReading = false;
        priceInput.value = entry.price;
        priceInput.dataset.suggested = '';
        spentInput.value = entry.spent;
        dateInput.value  = entry.date;
        renderFuelOptions();

        formHeadingText.textContent = 'Edit Fill-Up';
        formIconEl.dataset.icon = 'edit';
        submitBtnText.textContent = 'Update Entry';
        cancelEditBtn.classList.remove('hidden');
        deleteEditBtn.classList.remove('hidden');

        calculateLive();
        navigate('log');

    }

    function cancelEdit() {
        resetForm();
    }

    function resetForm() {
        const wasEditing = editingId;
        const vehicleId = $('input[name="vehicleType"]:checked')?.value;
        editingId = null;
        fuelForm.reset();
        clearReading();
        setDefaultDate();

        // Stay with the vehicle just used, on its main fuel at today's price.
        renderVehiclesUI({ select: wasEditing ? undefined : vehicleId });
        renderFuelOptions();
        updateLivePriceUI({ forceInput: true });

        formHeadingText.textContent = 'Log a Fill-Up';
        formIconEl.dataset.icon = 'add_circle';
        submitBtnText.textContent = 'Save Entry';
        cancelEditBtn.classList.add('hidden');
        deleteEditBtn.classList.add('hidden');

        calculateLive();
    }

    // ─── Delete ───
    async function deleteEntry(id) {
        // Name the entry in the prompt. A bare "this fuel entry" reads the same
        // whichever card you tapped, and the delete cannot be undone.
        const target = entries.find(en => en.id === id);
        const what = target
            ? `Delete the ₹${formatNumber(target.spent)} ${target.fuelType} fill for ${nameOf(target)} on ${formatDatePretty(target.date)}? This cannot be undone.`
            : 'Delete this fuel entry? This cannot be undone.';
        showConfirm(what, async () => {
            if (editingId === id) resetForm();
            sync.commit({ del: [id] });
            showToast('Entry deleted');
            render();
        });
    }

    // ═══════════════════════════════════════════════════════
    //  RENDER
    // ═══════════════════════════════════════════════════════
    function render() {
        paintWelcome();
        updateStats();
        renderGarage();
        renderTopInsights();
        renderFilters();
        renderHistory();
        updateDataPage();
        paintProfile();
        // Entries drive the trip-distance lock, so refresh the form preview
        // whenever the data set changes (initial load, sync, delete).
        calculateLive();
    }

    /** Nothing here yet: offer the first step instead of empty figures and a form. */
    function paintWelcome() {
        const isNew = vehicles.length === 0 && entries.length === 0;
        welcomeCard.classList.toggle('hidden', !isNew);
        for (const id of ['#monthPulse', '#statsGrid']) $(id).classList.toggle('hidden', isNew);
        const isWaiting = accountKnown ? Boolean(currentUser) && !sync.isLive() : wasSignedIn();
        $('#welcomeText').textContent = isWaiting
            ? 'Checking your account for saved entries…'
            : `Add the vehicle you want to track. It takes a few taps.${currentUser ? '' : ' Everything stays on this device unless you sign in.'}`;
        $('#welcomeReturning').classList.toggle('hidden', Boolean(currentUser) || isWaiting);
    }

    /** One average per fuel: kilometres per litre and per kilogram cannot be added up. */
    function paintAverages(completed) {
        const averages = FUELS.map((fuel) => {
            const own = completed.filter(e => e.fuelType === fuel && isTrusted(e));
            const sum = (field) => own.reduce((total, e) => total + (e[field] || 0), 0);
            return { fuel, value: sum('qty') > 0 ? sum('distanceDriven') / sum('qty') : 0 };
        }).filter(a => a.value > 0);
        statOverallAvg.innerHTML = averages.map(({ fuel, value }) => `<span class="flex items-baseline gap-xs">
                <span class="reading">${value.toFixed(1)}</span>
                <span class="hint">km/${fuelUnit(fuel)}${averages.length > 1 ? ` · ${fuel}` : ''}</span>
            </span>`).join('') || '<span class="reading">—</span>';
    }

    const DRUMS = 6;
    /** Whole kilometres on drums. They roll when a fill adds distance, not when the app opens. */
    function paintOdometer(km) {
        const digits = String(Math.round(km)).padStart(DRUMS, '0');
        const lead = digits.length - String(Math.round(km)).length;
        statTotalKm.setAttribute('role', 'img');
        statTotalKm.setAttribute('aria-label', `${formatNumber(km)} kilometres`);
        if (statTotalKm.children.length !== digits.length) {
            const strip = [...'0123456789'].map(d => `<i>${d}</i>`).join('');
            statTotalKm.innerHTML = [...digits].map(d => `<span class="drum" aria-hidden="true"><span style="--digit:${d}">${strip}</span></span>`).join('');
        }
        [...statTotalKm.children].forEach((drum, i) => {
            drum.classList.toggle('is-idle', i < lead);
            drum.firstElementChild.style.setProperty('--digit', digits[i]);
        });
    }

    function updateStats() {
        renderMonthPulse();
        const completedEntries = entries.filter(e => e.status === 'completed');
        
        const totalKm    = completedEntries.reduce((s, e) => s + (e.distanceDriven || 0), 0);
        const totalSpent = entries.reduce((s, e) => s + (e.spent || 0), 0);

        // This month
        const now = new Date();
        const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const monthSpent = entries
            .filter(e => e.date && e.date.startsWith(monthStr))
            .reduce((s, e) => s + e.spent, 0);

        paintOdometer(totalKm);
        if (statTotalEntries) statTotalEntries.textContent = entries.length;
        if (statTotalSpent) statTotalSpent.textContent   = formatNumber(totalSpent);
        paintAverages(completedEntries);
        if (statMonthSpent) statMonthSpent.textContent   = formatNumber(monthSpent);
        if (totalLogsCounter) totalLogsCounter.textContent = entries.length;

        // Progress bars (decorative, proportional) - Check if they exist first
        const maxKm = Math.max(totalKm, 1);
        if (barKm) barKm.style.width      = `${Math.min((totalKm / 50000) * 100, 100)}%`;
        if (barEntries) barEntries.style.width  = `${Math.min((entries.length / 100) * 100, 100)}%`;
        if (barMonth) barMonth.style.width    = `${Math.min((monthSpent / 10000) * 100, 100)}%`;
    }


    // ═══════════════════════════════════════════════════════
    //  THIS MONTH (Dashboard)
    // ═══════════════════════════════════════════════════════
    // The lifetime cards answer "what has this cost me ever". They never move
    // enough to be worth a glance. This band answers "how is the month going",
    // reusing the History summary so both pages can never disagree.
    function renderMonthPulse() {
        if (!monthPulse) return;

        const now   = new Date();
        const key   = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const label = monthLabel(key);
        const months = buildMonthlySummary(entries, keyOf, isTrusted);
        const m    = months.find(x => x.key === key);
        // months are newest-first, so the first older key is the previous month
        // that actually has fills — skipping empty months is the honest compare.
        const prev = months.find(x => x.key < key);

        const title = `<h2>${esc(label)}</h2>`;
        if (!m) {
            monthPulse.innerHTML = `${title}<p class="text-base">No fills logged yet this month.${prev ? ` You spent <b>₹${formatNumber(prev.spent)}</b> in ${esc(monthLabel(prev.key))}.` : ''}</p>`;
            return;
        }

        const costKm = monthCostPerKm(m);
        const est    = m.spentPending > 0 ? monthEstKm(m) : null;
        const figure = (value, unit, caption) => `<div><dt>${caption}</dt><dd>${value}${unit ? ` <small>${unit}</small>` : ''}</dd></div>`;
        const byToday = keyFigures(entries.filter(periodOfMonths(1, localToday()).before)).spent;
        const more = m.spent - byToday;

        monthPulse.innerHTML = `${title}<div class="cluster-body">
            <div class="cluster-dial">${dial(moneyParts(m, est), { value: `₹${formatNumber(Math.round(m.spent))}`, caption: 'spent on fuel' })}</div>
            <div class="cluster-side"><dl class="readouts">${figure(formatNumber(Math.round(m.km)), 'km', 'measured')}${figure(costKm !== null ? `₹${costKm.toFixed(2)}` : '—', '', 'per km')}${figure(m.entries, '', m.entries === 1 ? 'fill' : 'fills')}</dl>
            ${m.doubtful ? '<p class="hint">Cost per km leaves out a tank that looks wrong</p>' : ''}
            ${byToday > 0 && Math.abs(more) >= 1 ? `<p class="hint">₹${formatNumber(Math.abs(Math.round(more)))} ${more > 0 ? 'more' : 'less'} than by this day last month</p>` : ''}</div>
        </div>`;
    }

    /** What became of the money. Only the first part has kilometres to show for it. */
    function moneyParts(m, est) {
        const part = (name, color, value, note) => ({ name, value, note, text: `₹${formatNumber(Math.round(value))}`, color });
        return [
            part('Measured', '#3B82F6', m.spentCompleted),
            part('Waiting for the next fill', '#F59E0B', m.spentPending, est !== null ? `about ${formatNumber(Math.round(est))} km expected` : 'not measured yet'),
            part('Additional fuel', '#94A3B8', m.spentSupport, 'cost only'),
            part('Distance unknown', '#F87171', m.spentUnmeasured, 'no reading at the next fill'),
        ];
    }

    // ═══════════════════════════════════════════════════════
    //  MONTHLY SUMMARY (History page)
    // ═══════════════════════════════════════════════════════
    function monthLabel(key) {
        const [y, mo] = key.split('-');
        const d = new Date(Number(y), Number(mo) - 1, 1);
        return d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    }

    function esc(str) {
        return String(str == null ? '' : str).replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        })[c]);
    }

    // A tank's distance only exists once the next fill measures it, so a month
    // that ends mid-tank always looks shorter than it was. These helpers price
    // that gap: how much money is not measured yet, and roughly how far it
    // will carry you at that vehicle's own historical mileage.
    function lifetimeMileage(vehicleId, fuelType) {
        let km = 0, qty = 0;
        entries.forEach(e => {
            if (e.fuelType !== fuelType || keyOf(e) !== vehicleId) return;
            if (e.status !== 'completed' || !isTrusted(e)) return;
            km  += e.distanceDriven || 0;
            qty += e.qty || 0;
        });
        return qty > 0 && km > 0 ? km / qty : null;
    }

    function groupEstKm(g) {
        if (g.qtyPending <= 0) return null;
        const avg = groupMileage(g) || lifetimeMileage(g.key, g.fuelType);
        return avg ? g.qtyPending * avg : null;
    }

    function monthEstKm(m) {
        let est = 0, any = false;
        m.groups.forEach(g => {
            const km = groupEstKm(g);
            if (km !== null) { est += km; any = true; }
        });
        return any ? est : null;
    }

    function summaryRow(g) {
        const unit    = g.fuelType === 'CNG' ? 'kg' : 'L';
        if (g.support) {
            return `<tr class="border-t border-outline-variant/30">
                <td class="py-sm pr-md whitespace-nowrap font-semibold text-on-surface">
                    ${iconOf(g.sample)} ${esc(nameOf(g.sample))}
                    <span class="text-on-surface-variant font-normal">· ${esc(g.fuelType)}</span>
                </td>
                <td class="py-sm px-sm text-right whitespace-nowrap font-semibold text-money">₹${formatNumber(g.spent)}</td>
                <td class="py-sm px-sm text-right whitespace-nowrap">${formatNumber(g.qty)} ${unit}</td>
                <td class="py-sm px-sm text-left text-xs italic text-on-surface-variant" colspan="4">Additional fuel — cost only, no mileage</td>
            </tr>`;
        }
        const mileage = groupMileage(g) !== null ? `${groupMileage(g).toFixed(2)} km/${unit}` : '—';
        const costKm  = groupCostPerKm(g) !== null ? `₹${groupCostPerKm(g).toFixed(2)}` : '—';
        const estKm   = groupEstKm(g);
        const inTank  = g.spentPending > 0
            ? `₹${formatNumber(g.spentPending)}${estKm !== null ? ` <span class="text-tertiary">≈${Math.round(estKm)} km</span>` : ''}`
            : '—';

        return `<tr class="border-t border-outline-variant/30">
            <td class="py-sm pr-md whitespace-nowrap font-semibold text-on-surface">
                ${iconOf(g.sample)} ${esc(nameOf(g.sample))}
                <span class="text-on-surface-variant font-normal">· ${esc(g.fuelType)}</span>
            </td>
            <td class="py-sm px-sm text-right whitespace-nowrap font-semibold text-money">₹${formatNumber(g.spent)}</td>
            <td class="py-sm px-sm text-right whitespace-nowrap">${formatNumber(g.qty)} ${unit}</td>
            <td class="py-sm px-sm text-right whitespace-nowrap font-semibold">${g.km > 0 ? formatNumber(g.km) : '—'}</td>
            <td class="py-sm px-sm text-right whitespace-nowrap font-semibold">${mileage}</td>
            <td class="py-sm px-sm text-right whitespace-nowrap text-money">${costKm}</td>
            <td class="py-sm pl-sm text-right whitespace-nowrap text-tertiary">${inTank}</td>
        </tr>`;
    }

    function groupMileage(g) {
        return g.rated.qty > 0 && g.rated.km > 0 ? g.rated.km / g.rated.qty : null;
    }

    function groupCostPerKm(g) {
        return g.rated.km > 0 ? g.rated.spent / g.rated.km : null;
    }

    function monthCostPerKm(m) {
        return m.rated.km > 0 ? m.rated.spent / m.rated.km : null;
    }

    // Plain-language takeaways. Anything that cannot be computed honestly is
    // left out rather than printed as a dash or a misleading average.
    function monthTakeaways(m, prev) {
        const lines = [];
        const costKm = monthCostPerKm(m);

        if (costKm !== null && !m.doubtful) {
            lines.push(`Of the <b class="text-money">₹${formatNumber(m.spent)}</b> spent, <b class="text-money">₹${formatNumber(m.spentCompleted)}</b> has been measured over <b class="text-on-surface">${formatNumber(m.km)} km</b> — <b class="text-money">₹${costKm.toFixed(2)} per km</b>.`);
        }

        if (m.doubtful) {
            lines.push(`<b>${m.doubtful}</b> ${m.doubtful === 1 ? 'tank looks' : 'tanks look'} wrong. What you paid counts in the spend. Cost per km${costKm === null ? ' and mileage wait' : `, <b class="text-money">₹${costKm.toFixed(2)}</b>, and mileage are worked out without ${m.doubtful === 1 ? 'it' : 'them'}`}${costKm === null ? ' until you check the reading' : ''}.`);
        }

        if (m.spentSupport > 0) {
            lines.push(`<b class="text-money">₹${formatNumber(m.spentSupport)}</b> went into additional fuel. It counts in the spend and stays out of every mileage figure, because nobody knows how far it was driven on.`);
            for (const g of [...m.groups.values()].filter(x => x.support)) {
                const cost = runningCost(fillsOf(g.key), e => e.date.startsWith(m.key) && isTrusted(e));
                if (!(cost?.extraSpent > 0)) continue;
                lines.push(`${iconOf(g.sample)} <b>${esc(nameOf(g.sample))}</b> with its additional fuel: about <b class="text-money">₹${cost.combinedPerKm.toFixed(2)}/km</b> instead of ₹${cost.perKm.toFixed(2)} (estimate).`);
            }
        }

        if (m.spentUnmeasured > 0) {
            lines.push(`<b class="text-money">₹${formatNumber(m.spentUnmeasured)}</b> was driven over an unknown distance. It counts in the spend and stays out of every average.`);
        }

        if (m.spentPending > 0) {
            const est = monthEstKm(m);
            lines.push(est !== null
                ? `<b class="text-money">₹${formatNumber(m.spentPending)}</b> is waiting for the next fill. At your usual mileage it gives about <b class="text-tertiary">${formatNumber(Math.round(est))} km</b> not counted yet, so the month is closer to <b class="text-tertiary">~${formatNumber(Math.round(m.km + est))} km</b>.`
                : `<b class="text-money">₹${formatNumber(m.spentPending)}</b> is waiting for the next fill and has no mileage history yet, so its distance is missing from this month.`);
        }

        const measured = [...m.groups.values()].filter(g => groupMileage(g) !== null);
        if (measured.length > 0) {
            // Only figures in the same unit can be compared.
            for (const unit of new Set(measured.map(g => fuelUnit(g.fuelType)))) {
                const same = measured.filter(g => fuelUnit(g.fuelType) === unit);
                if (same.length < 2 && measured.length > 1) continue;
                const best = same.reduce((a, b) => (groupMileage(b) > groupMileage(a) ? b : a));
                lines.push(`${iconOf(best.sample)} <b>${esc(nameOf(best.sample))} · ${esc(best.fuelType)}</b> ${same.length > 1 ? 'gave the best mileage' : 'gave'}: <b class="text-on-surface">${groupMileage(best).toFixed(2)} km/${unit}</b> at <b class="text-money">₹${groupCostPerKm(best).toFixed(2)}/km</b>.`);
            }

            if (measured.length > 1) {
                const dear = measured.reduce((a, b) => (groupCostPerKm(b) > groupCostPerKm(a) ? b : a));
                lines.push(`Costliest to run was ${iconOf(dear.sample)} <b>${esc(nameOf(dear.sample))} · ${esc(dear.fuelType)}</b> at <b class="text-money">₹${groupCostPerKm(dear).toFixed(2)}/km</b>.`);
            }
        }

        if (prev) {
            const bits = [];
            const spendPct = prev.spent > 0 ? ((m.spent - prev.spent) / prev.spent) * 100 : null;
            if (spendPct !== null && Math.abs(spendPct) >= 1) {
                bits.push(`spend ${spendPct > 0 ? 'up' : 'down'} ${Math.abs(spendPct).toFixed(0)}%`);
            }
            const cur = monthCostPerKm(m), old = monthCostPerKm(prev);
            if (cur !== null && old !== null && Math.abs(cur - old) >= 0.01) {
                bits.push(`running cost ${cur > old ? 'up' : 'down'} ₹${Math.abs(cur - old).toFixed(2)}/km`);
            }
            if (bits.length) lines.push(`vs ${esc(monthLabel(prev.key))}: ${bits.join(', ')}.`);
        }

        return lines;
    }

    function monthSectionHtml(m, prev, open) {
        const costKm = monthCostPerKm(m);
        const est    = m.spentPending > 0 ? monthEstKm(m) : null;
        const rows = [...m.groups.values()].sort((a, b) => b.spent - a.spent).map(summaryRow).join('');
        const lines = monthTakeaways(m, prev)
            .map(t => `<li class="flex gap-sm"><span aria-hidden="true">·</span><span>${t}</span></li>`)
            .join('');

        return `<details class="month-block card" ${open ? 'open' : ''}>
            <summary class="cursor-pointer list-none px-md py-md flex flex-col gap-xs">
                <span class="flex items-center justify-between gap-md">
                    <span class="flex items-center gap-sm min-w-0">
                        <span class="icon text-[24px] month-chevron" data-icon="expand_more" aria-hidden="true"></span>
                        <span class="month-name truncate">${esc(monthLabel(m.key))}</span>
                    </span>
                    <span class="month-name whitespace-nowrap">₹${formatNumber(m.spent)}</span>
                </span>
                <span class="flex flex-wrap items-center gap-x-md gap-y-xs text-xs text-on-surface-variant pl-[28px]">
                    <span><b class="text-on-surface">${formatNumber(m.km)}</b> km measured</span>
                    <span><b class="text-money">${costKm !== null ? '₹' + costKm.toFixed(2) : '—'}</b> /km</span>
                    <span><b class="text-on-surface">${m.entries}</b> fill${m.entries === 1 ? '' : 's'}</span>
                </span>
                ${m.spentSupport > 0 ? `<span class="hint pl-[28px] leading-snug">
                    ₹${formatNumber(m.spentSupport)} of that is additional fuel — cost only, kept out of the average
                </span>` : ''}
                ${m.spentPending > 0 ? `<span class="text-xs text-tertiary pl-[28px] leading-snug">
                    ₹${formatNumber(m.spentPending)} waiting for the next fill${est !== null ? ` ≈ ${formatNumber(Math.round(est))} km not counted yet (month ≈ ${formatNumber(Math.round(m.km + est))} km)` : ' — distance not counted yet'}
                </span>` : ''}
            </summary>
            <div class="px-md pt-sm pb-md flex flex-col gap-md">
                <div class="month-cards road"></div>
                <details class="fold"><summary>Summary of this month</summary><div class="flex flex-col gap-md pb-sm">
                ${lines ? `<ul class="flex flex-col gap-xs text-sm">${lines}</ul>` : ''}
                <div class="overflow-x-auto">
                    <table class="w-full text-sm text-on-surface-variant">
                        <thead>
                            <tr class="label">
                                <th class="text-left font-bold pb-xs">Vehicle · Fuel</th>
                                <th class="text-right font-bold pb-xs px-sm">Spent</th>
                                <th class="text-right font-bold pb-xs px-sm">Fuel</th>
                                <th class="text-right font-bold pb-xs px-sm">Km measured</th>
                                <th class="text-right font-bold pb-xs px-sm">Avg</th>
                                <th class="text-right font-bold pb-xs px-sm">₹/km</th>
                                <th class="text-right font-bold pb-xs pl-sm">Not measured yet</th>
                            </tr>
                        </thead>
                        <tbody>${rows}</tbody>
                    </table>
                </div>
                </div></details>
            </div>
        </details>`;
    }

    // A backup fill has no cycle, no distance and no mileage — only a date, an
    // amount and a price. Rendering it in the full ticket card left half the
    // fields reading "Not tracked" and looked like a CNG cycle at a glance, so
    // it gets its own slim full-width strip. It carries no button row — that
    // read like a cycle card — but the strip itself opens the entry for
    // editing, flagged by a muted pencil, so a mistyped amount is fixable.
    function buildSupportStrip(entry, index) {
        const row = document.createElement('div');
        row.className = 'row col-span-full';
        row.setAttribute('role', 'button');
        row.setAttribute('tabindex', '0');
        row.setAttribute('aria-label', `Edit additional ${entry.fuelType} fill of ₹${formatNumber(entry.spent)} on ${formatDatePretty(entry.date)}`);

        const unit = fuelUnit(entry.fuelType);
        const amount = entry.qty ? `${formatNumber(entry.qty)} ${unit}` : '—';
        const price  = entry.price ? `₹${entry.price.toFixed(2)}/${unit}` : '—';

        row.innerHTML = `
            <span class="road-dot"><span class="icon" data-icon="local_gas_station" aria-hidden="true"></span></span>
            <span class="flex flex-col min-w-0 flex-1 gap-[1px]">
                <span class="text-sm text-on-surface break-words">
                    <b>Additional ${esc(entry.fuelType)}</b>
                    <span class="text-on-surface-variant">· ${iconOf(entry)} ${esc(nameOf(entry))} · ${esc(formatDatePretty(entry.date))}</span>
                </span>
                <span class="hint">${amount} at ${price} · cost only, no mileage</span>
            </span>
            <span class="stop-spent">₹${formatNumber(entry.spent)}</span>`;

        const open = () => startEdit(entry.id);
        row.addEventListener('click', open);
        row.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                open();
            }
        });

        return row;
    }

    function buildEntryCard(entry, index) {
            if (entry.status === 'support') return buildSupportStrip(entry, index);

            const clone = cardTemplate.content.cloneNode(true);
            const put = (name, text) => { clone.querySelector(`.log-${name}`).textContent = text; };
            const stop = clone.querySelector('.stop');
            const isMeasured = entry.status === 'completed';
            const isPending = entry.status === 'pending';
            stop.classList.add(`is-${entry.status}`);

            put('date', formatDatePretty(entry.date));
            put('spent', formatNumber(entry.spent));
            put('price', entry.price ? entry.price.toFixed(2) : '—');
            put('price-unit', `/${fuelUnit(entry.fuelType)}`);
            put('fuel-badge', entry.fuelType);
            clone.querySelector('.log-vehicle-badge').innerHTML = `${iconOf(entry)} ${esc(nameOf(entry))}`;

            put('km', isMeasured ? formatNumber(entry.distanceDriven) : isPending ? 'Now' : '?');
            clone.querySelector('.log-km-unit').classList.toggle('hidden', isPending);
            put('mileage', isMeasured && entry.mileage ? `${entry.mileage} ${entry.unit || 'km/L'}` : '');
            put('cost-km', isMeasured && entry.costPerKm ? `₹${entry.costPerKm.toFixed(2)}/km` : isPending && odometerOf(entry) ? `Odometer ${formatNumber(odometerOf(entry))}` : '');
            const status = clone.querySelector('.log-status-badge');
            status.textContent = isMeasured ? 'Completed' : isPending ? 'Waiting for the next fill' : 'Distance unknown';
            status.classList.add(isMeasured ? 'completed' : isPending ? 'pending' : 'unknown');

            const odd = doubtful.get(entry.id);
            const closer = closerOf(entry.id);
            if (odd) {
                stop.classList.add('is-odd');
                status.textContent = 'Looks wrong';
                status.classList.replace('completed', 'unknown');
                status.insertAdjacentHTML('afterend', `<span class="w-full hint">Usual is about ${odd.usual.toFixed(1)} ${odd.unit}. Left out of your averages.</span>${reviewHtml((odd.closer || entry).id, odd.closer ? entry.distanceDriven : undefined)}`);
            } else if (isMeasured && isConfirmed(entry, closer)) {
                status.insertAdjacentHTML('afterend', `<span class="hint">Confirmed by you <button type="button" class="link" data-unconfirm="${esc(closer.id)}">Undo</button></span>`);
            }

            // Edit handler
            clone.querySelector('.edit-btn').addEventListener('click', (e) => {
                e.stopPropagation();
                startEdit(entry.id);
            });

            // Delete handler
            clone.querySelector('.delete-btn').addEventListener('click', (e) => {
                e.stopPropagation();
                deleteEntry(entry.id);
            });
        return clone;
    }

    function paintEmptyHistory() {
        const isHidden = entries.length > 0;
        $('#historyEmptyTitle').textContent = isHidden ? 'No Matching Refuels' : 'No Refuels Logged Yet';
        $('#historyEmptyText').textContent = isHidden
            ? 'No fill matches this search or filter. Your entries are still here.'
            : 'Your history is currently empty. Start tracking your fuel stops to see efficiency metrics here.';
        $('#emptyAddText').textContent = isHidden ? 'Show All' : 'Add First Entry';
        $('#emptyAddIcon').dataset.icon = isHidden ? 'close' : 'add_circle';
    }

    const isFiltering = () => Boolean(filters.vehicle || filters.fuel || historySearch.value.trim() || shownFills().length < entries.length);

    /** The fills of the chosen vehicle and fuel, whatever their date. */
    const chosenFills = () => entries.filter(e => (!filters.vehicle || keyOf(e) === filters.vehicle) && (!filters.fuel || e.fuelType === filters.fuel));

    /** The fills Insights lists now, latest first. The filtered export is exactly these. */
    function shownFills() {
        const searchTerm = historySearch.value.toLowerCase().trim();
        const inPeriod = chosenFills().filter(periodOfMonths(periodMonths, localToday()).now);
        const found = !searchTerm ? inPeriod : inPeriod.filter(e =>
            e.fuelType.toLowerCase().includes(searchTerm) ||
            nameOf(e).toLowerCase().includes(searchTerm) ||
            e.date.includes(searchTerm) ||
            String(e.km).includes(searchTerm) ||
            String(e.spent).includes(searchTerm));
        return found.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
    }

    // ─── Insights: takeaways and charts for the fills chosen ───
    const SERIES_COLORS = 4;
    const LINE_POINTS = 12;
    const isRupees = (n) => `₹${formatNumber(Math.round(n))}`;
    const compact = (n) => (n >= 10000 ? `${+(n / 1000).toFixed(1)}K` : formatNumber(Math.round(n)));
    const shortDate = (at) => (at.length === 4 ? at : new Date(`${at}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'short' }));
    const periodText = () => ({ 0: 'since the first fill', 1: 'this month' }[periodMonths] || `the last ${periodMonths} months`);

    /** A vehicle keeps its colour whatever is filtered. Beyond the fourth they share one. */
    function seriesOf(vehicleId) {
        const at = knownVehicles().findIndex(v => v.id === vehicleId);
        return at >= 0 && at < SERIES_COLORS ? { id: vehicleId, color: `var(--series-${at + 1})` } : { id: 'other', color: 'var(--series-other)' };
    }

    /** By vehicle; when only one is shown, by its fuels. */
    function chartSplit(fills) {
        const isOne = new Set(fills.map(keyOf)).size < 2;
        const colorOf = (id) => (isOne ? `var(--series-${FUELS.indexOf(id) + 1})` : id === 'other' ? 'var(--series-other)' : seriesOf(id).color);
        const nameFor = (id) => (isOne ? id : id === 'other' ? 'Other vehicles' : findVehicle(id)?.name || id);
        return {
            by: isOne ? 'fuel' : 'vehicle',
            keyOf: isOne ? (e) => e.fuelType : (e) => seriesOf(keyOf(e)).id,
            part: (show) => ({ key, value, share }) => ({ name: nameFor(key), color: colorOf(key), value, share, text: show(value) }),
        };
    }

    const chartCard = (title, about, body, isWide = false) => `<section class="card chart ${isWide ? 'is-wide' : ''}"><h3>${title}</h3>${about ? `<p class="hint">${about}</p>` : ''}${body}</section>`;
    const inlineLegend = (parts) => `<ul class="legend legend-inline">${parts.map(p => `<li><span class="key" style="background:${p.color}" aria-hidden="true"></span>${esc(p.name)}</li>`).join('')}</ul>`;

    const reviewHtml = (fillId, km) => `<p class="review"><button type="button" class="btn btn-quiet" data-open-fill="${esc(fillId)}">Review the entry</button>
            ${km === undefined ? '' : `<button type="button" class="link" data-confirm-fill="${esc(fillId)}" data-km="${km}">It is correct</button>`}</p>`;
    const takeawayHtml = (t) => takeaway(t, t.fillId ? reviewHtml(t.fillId, t.confirmKm) : '');

    /** Change against the period before. Only cost and mileage are good or bad; the rest just is. */
    function changeHtml(now, before, better) {
        if (!(before > 0) || now === null) return '';
        const change = now / before - 1;
        if (Math.abs(change) < 0.01) return '<span class="change">no change</span>';
        const tone = !better ? '' : (change > 0) === (better === 'up') ? 'is-good' : 'is-bad';
        return `<span class="change ${tone}"><span class="icon" data-icon="${change > 0 ? 'arrow_up' : 'arrow_down'}" aria-hidden="true"></span>${Math.abs(change * 100).toFixed(0)}%</span>`;
    }

    function figuresHtml(all, now, before) {
        const odd = doubtful;
        const [is, was] = [keyFigures(now, odd), keyFigures(before, odd)];
        const isFull = hasFullPeriodBefore(all, periodMonths, localToday());
        const steps = timeline(all, localToday(), Math.max(periodMonths, 6)).map(b => keyFigures(b.fills, odd));
        const tile = (label, value, unit, change, trend) => `<div class="figure"><dt>${label}</dt><dd><span class="reading">${value}</span>${unit ? ` <small>${unit}</small>` : ''}${change}</dd>${spark(trend)}</div>`;
        const mileage = is.mileage.map((m) => {
            const old = was.mileage.find(o => o.fuel === m.fuel)?.value;
            return tile(`${esc(m.fuel)} mileage`, m.value.toFixed(1), m.unit, isOneSeries(now, before, keyOf, m.fuel) ? changeHtml(m.value, old, 'up') : '', steps.map(s => s.mileage.find(o => o.fuel === m.fuel)?.value ?? null));
        });
        const wrong = now.filter(e => odd.has(e.id)).length;
        const notes = [
            periodMonths && before.length && `Arrows compare with the ${periodMonths === 1 ? 'same days of last month' : `${periodMonths} months before, up to the same day`}.`,
            periodMonths && before.length && !isFull && 'Your log began during that time, so spending and distance are not compared.',
            periodMonths && before.length && !isOneSeries(now, before, keyOf) && 'Choose one vehicle to compare its cost and mileage.',
            wrong && `${wrong} ${wrong === 1 ? 'tank that looks wrong is' : 'tanks that look wrong are'} left out of cost per km and mileage.`,
        ].filter(Boolean);
        return `<dl class="card figures">
            ${tile('Spent', isRupees(is.spent), '', isFull ? changeHtml(is.spent, was.spent) : '', steps.map(s => s.spent))}
            ${tile('Distance measured', formatNumber(Math.round(is.km)), 'km', isFull ? changeHtml(is.km, was.km) : '', steps.map(s => s.km))}
            ${tile('Running cost', is.perKm === null ? '—' : `₹${is.perKm.toFixed(2)}`, 'per km', isOneSeries(now, before, keyOf) ? changeHtml(is.perKm, was.perKm, 'down') : '', steps.map(s => s.perKm))}
            ${mileage.join('')}
        </dl>${notes.length ? `<details class="why"><summary>How these are compared</summary><p>${notes.join(' ')}</p></details>` : ''}`;
    }

    function takeawaysHtml(fills, limit = Infinity) {
        const list = takeaways(fills, { keyOf, nameOf, today: localToday(), months: periodMonths, closerOf }).slice(0, limit);
        if (!list.length) return '<p class="card text-sm">Nothing to conclude yet. Trends need at least three measured tanks in this period and three in the one before. A longer period may already have them.</p>';
        return `<ul class="takeaways">${list.map(takeawayHtml).join('')}</ul>`;
    }

    /** The same change in cost, taken apart. */
    function driversHtml(all, now, before) {
        const d = hasFullPeriodBefore(all, periodMonths, localToday()) && costDrivers(now.filter(isTrusted), before.filter(isTrusted), keyOf);
        if (!d || Math.abs(d.change) < 1) return '';
        const row = (name, value, isJudged) => ({
            name, value, tone: !isJudged ? 'plain' : value > 0 ? 'bad' : 'good', text: `${value > 0 ? '+' : '−'}₹${formatNumber(Math.abs(Math.round(value)))}`,
            detail: `${name}: ${value > 0 ? 'added' : 'saved'} ${isRupees(Math.abs(value))}`,
        });
        const rows = [row('Distance driven', d.distance), row('Fuel price', d.price, true), row('Mileage', d.mileage, true), row('Other vehicles', d.other)].filter(r => Math.abs(r.value) >= 1);
        return chartCard('Why the cost changed', `Measured driving cost <b>${isRupees(d.is)}</b>, against <b>${isRupees(d.was)}</b> in the period before`, balance(rows));
    }

    const MEASURES = { spent: ['Spent', 'spent', isRupees, true], km: ['Distance', 'distanceDriven', (n) => `${formatNumber(Math.round(n))} km`, true], perKm: ['Cost per km', 'perKm', (n) => `₹${n.toFixed(2)}`, false] };

    function trendHtml(all) {
        const [, field, show, isSplit] = MEASURES[trendMeasure];
        const split = chartSplit(all);
        const steps = timeline(all, localToday(), periodMonths === 1 ? 6 : periodMonths);
        const counted = (fills) => (field === 'distanceDriven' ? fills.filter(e => e.status === 'completed') : fills);
        const months = steps.map(({ at, fills }) => {
            const title = at.length === 4 ? at : monthLabel(at);
            if (!isSplit) {
                const value = keyFigures(fills, doubtful).perKm || 0;
                return { label: shortDate(at), title, total: value, text: value ? show(value) : 'not measured', parts: value ? [{ name: '', color: 'var(--series-1)', value, text: '' }] : [] };
            }
            const parts = sharesOf(counted(fills), split.keyOf, field).map(split.part(show));
            const total = parts.reduce((sum, p) => sum + p.value, 0);
            return { label: shortDate(at), title, total, text: show(total), parts };
        });
        const buttons = Object.entries(MEASURES).map(([id, [name]]) => `<button type="button" class="${id === trendMeasure ? 'active' : ''}" aria-pressed="${id === trendMeasure}" data-measure="${id}">${name}</button>`).join('');
        const shares = sharesOf(all, split.keyOf).map(split.part(show));
        const format = trendMeasure === 'perKm' ? (n) => `₹${+n.toFixed(2)}` : trendMeasure === 'spent' ? (n) => `₹${compact(n)}` : compact;
        const note = trendMeasure === 'spent' ? 'Every fill, in the month it was bought' : 'Measured tanks, in the month the fuel was bought';
        return chartCard(steps[0].at.length === 4 ? 'Year by year' : 'Month by month', note, `<div class="segments">${buttons}</div>
            ${months.some(m => m.total > 0) ? columns(months, { format }) : '<p class="text-sm">Nothing measured in this period.</p>'}${isSplit && shares.length > 1 ? inlineLegend(shares) : ''}`);
    }

    function shareHtml(now) {
        const split = chartSplit(now);
        const shares = sharesOf(now, split.keyOf).map(split.part(isRupees));
        if (shares.length < 2) return '';
        return chartCard('Where the money went', `By ${split.by}, ${periodText()}`, donut(shares, { total: `₹${compact(keyFigures(now).spent)}`, caption: 'spent' }));
    }

    function comparisonHtml(now, isWide) {
        const list = compareVehicles(now, keyOf, doubtful);
        if (list.length < 2) return '';
        const most = Math.max(...list.map(v => v.perKm || 0));
        return chartCard('Vehicles side by side', 'Cost of one kilometre on the main fuel', `<ul class="versus">${list.map(v => `<li style="--paint:${seriesOf(v.key).color}">
                <span class="versus-art">${vehicleArt(findVehicle(v.key)?.type)}</span>
                <div><p><b>${esc(nameOf(v.sample))}</b><b>${v.perKm ? `₹${v.perKm.toFixed(2)}` : 'not measured'}</b></p>
                <span class="versus-bar"><i style="width:${v.perKm ? (v.perKm / most * 100).toFixed(1) : 0}%"></i></span>
                <p class="hint"><span>${v.mileage.map(m => `${m.value.toFixed(1)} ${m.unit}`).join(', ') || '—'}</span><span>${formatNumber(Math.round(v.km))} km, ${isRupees(v.spent)}</span></p></div></li>`).join('')}</ul>`, isWide);
    }

    function mileageCharts(all, inPeriod) {
        const list = mileageSeries(all, keyOf, closerOf).map(s => ({ ...s, points: s.points.filter(p => inPeriod(p)).slice(-LINE_POINTS) })).filter(s => s.points.length > 1);
        if (!list.length) return '';
        const levels = new Set(list.flatMap(s => s.points.map(p => p.level)));
        const charts = list.map((s) => {
            const points = s.points.map(p => ({ ...p, title: `${formatDatePretty(p.date)}, ${formatNumber(p.km)} km` }));
            return chartCard(`${iconOf(s.sample)} ${esc(nameOf(s.sample))}`, `${esc(s.fuel)}, <b>${s.average.toFixed(1)} ${s.unit}</b> on average over all its tanks`,
                mileageLine(points, { average: s.average, unit: s.unit, first: formatDatePretty(points[0].date), last: formatDatePretty(points.at(-1).date) }));
        }).join('');
        return `<div class="flex flex-col gap-xs pt-lg"><h2 class="text-2xl">Mileage, tank by tank</h2>
            <p class="hint">One tank swings with how full it was at each fill. Several on the same side of the line mean something.</p>${levelLegend(levels)}</div>
            <div class="chart-grid is-even">${charts}</div>`;
    }

    function completenessHtml(all, now) {
        const { quality, unknown, finished } = keyFigures(now);
        const waiting = pendingTanks(all, keyOf, closerOf);
        const tanks = waiting.map(({ fill, km }) => `<li><span>${iconOf(fill)} ${esc(nameOf(fill))}<small>${isRupees(fill.spent)} of ${esc(fill.fuelType)}, ${esc(formatDatePretty(fill.date))}</small></span><b>${km ? `~${formatNumber(Math.round(km))} km` : 'no history yet'}</b></li>`).join('');
        const tone = quality === null || quality >= 0.9 ? 'good' : 'watch';
        const score = quality === null ? '' : `<div class="flex flex-col gap-xs"><p class="flex items-baseline justify-between"><span>Tanks with a distance</span><b class="reading">${Math.round(quality * 100)}%</b></p>${meter(quality, tone)}
            <p class="hint">${unknown ? `${unknown} of ${finished} have none, so they are left out of mileage and cost per km.` : `All ${finished} count towards mileage and cost per km.`}</p></div>`;
        if (!score && !tanks) return '';
        return chartCard('How complete this is', '', `<div class="completeness">${score}${tanks ? `<div><p><b>Waiting for the next fill</b></p><p class="hint">Bought and not measured yet. The distance is an estimate from each vehicle's own average, not a fuel gauge.</p><ul class="waiting">${tanks}</ul></div>` : ''}</div>`, true);
    }

    function renderInsights() {
        const all = chosenFills();
        const period = periodOfMonths(periodMonths, localToday());
        const [now, before] = [all.filter(period.now), all.filter(period.before)];
        const drivers = driversHtml(all, now, before);
        $('#insights').innerHTML = now.length ? `${figuresHtml(all, now, before)}
            <h2 class="text-2xl">What stands out</h2>${takeawaysHtml(all)}
            <div class="chart-grid pt-md">${trendHtml(all)}${shareHtml(now)}${drivers}${comparisonHtml(now, !drivers)}${completenessHtml(all, now)}</div>
            ${mileageCharts(all, period.now)}` : '';
    }

    /** Only ever on request: notes on the fill with the reading that this distance is right. */
    function setConfirmed(fillId, km) {
        const row = store.rows().find(r => r.id === fillId);
        if (!row) { showToast('This fill is no longer here'); return; }
        const { confirmedKm: _, ...rest } = row;
        try {
            sync.commit({ set: [{ ...rest, ...(km !== undefined && { confirmedKm: km }), updatedAt: nextStamp(row) }] });
            render();
            showToast(km === undefined ? 'The reading is checked again' : 'Kept as correct. It counts in your averages');
        } catch (err) {
            console.error('Reading not confirmed:', err);
            deriveEntries(store.rows());
            render();
            showToast('Not saved: storage is full');
        }
    }

    function askConfirmReading(fillId, km) {
        showConfirm(`Is ${formatNumber(km)} km right? Nothing in your entry changes. The tank counts in mileage and cost per km again.`,
            () => setConfirmed(fillId, km), { yes: 'Yes, it is right', no: 'Go back', destructive: false });
    }

    function onInsightClick(e) {
        const fill = e.target.closest('[data-open-fill]');
        const measure = e.target.closest('[data-measure]');
        const sure = e.target.closest('[data-confirm-fill]');
        if (fill) startEdit(fill.dataset.openFill);
        if (sure) askConfirmReading(sure.dataset.confirmFill, Number(sure.dataset.km));
        if (!measure) return;
        trendMeasure = measure.dataset.measure;
        renderInsights();
        $(`[data-measure="${trendMeasure}"]`).focus({ preventScroll: true });
    }

    // ─── Overview: vehicles and the first takeaways ───
    function renderGarage() {
        $('#garage').classList.toggle('hidden', !vehicles.length);
        $('#garageList').innerHTML = vehicles.map((v) => {
            const fills = fillsOf(v.id);
            const [main] = mileageSeries(fills, keyOf, closerOf).sort((a, b) => b.points.length - a.points.length);
            const { perKm } = keyFigures(fills, doubtful);
            const last = fills.reduce((a, b) => (!a || b.date > a.date ? b : a), null);
            return `<article class="vehicle-card" style="--paint:${seriesOf(v.id).color}">
                <button type="button" class="vehicle-open" data-open-vehicle="${esc(v.id)}">
                    ${vehicleArt(v.type)}
                    <span class="vehicle-name">${esc(v.name)}</span>
                    <span class="hint">${last ? `Last fill ${esc(formatDatePretty(last.date))}` : 'No fills yet'}</span>
                </button>
                <dl><div><dt>${main ? main.unit : 'mileage'}</dt><dd>${main ? main.average.toFixed(1) : '—'}</dd></div><div><dt>per km</dt><dd>${perKm ? `₹${perKm.toFixed(2)}` : '—'}</dd></div></dl>
                ${main ? spark(main.points.slice(-LINE_POINTS).map(p => p.mileage)) : ''}
                <button type="button" class="btn btn-quiet w-full" data-log-for="${esc(v.id)}">Log fill</button>
            </article>`;
        }).join('');
    }

    function renderTopInsights() {
        const list = takeaways(entries, { keyOf, nameOf, today: localToday(), months: 0, closerOf }).slice(0, 2);
        $('#topInsights').classList.toggle('hidden', !list.length);
        $('#topInsightsList').innerHTML = `<ul class="takeaways">${list.map(takeawayHtml).join('')}</ul>`;
    }

    /** From a vehicle straight into its next fill. */
    function startFill(vehicleId) {
        if (editingId) resetForm();
        const radio = [...$$('input[name="vehicleType"]')].find(r => r.value === vehicleId);
        if (radio && !radio.checked) radio.click();
        navigate('log');
    }
    function renderHistory() {
        const filtered = shownFills();
        renderInsights();
        const isPart = filtered.length < entries.length;
        $('#logScope').innerHTML = isPart ? `${filtered.length} of ${entries.length} shown <button type="button" class="link">Show all</button>` : '';
        $('#exportFilteredBtn').classList.toggle('hidden', !isFiltering() || !filtered.length);
        $('#exportFilteredText').textContent = `Export ${filtered.length} Filtered ${filtered.length === 1 ? 'Record' : 'Records'} (CSV)`;

        // Show/hide states
        if (filtered.length === 0) {
            paintEmptyHistory();
            historyEmpty.classList.remove('hidden');
            historyEmpty.classList.add('flex');
            historyList.classList.add('hidden');
            historyList.classList.remove('flex');
        } else {
            historyEmpty.classList.add('hidden');
            historyEmpty.classList.remove('flex');
            historyList.classList.remove('hidden');
            historyList.classList.add('flex');
        }

        // Clear & rebuild — every fill lives inside its own month block, so
        // collapsing a month hides its cards too. Nothing floats loose.
        historyList.innerHTML = '';

        const months = buildMonthlySummary(filtered, keyOf, isTrusted);
        const undated = filtered.filter(e => !(e.date || '').slice(0, 7));

        months.forEach((m, i) => {
            const wrapper = document.createElement('div');
            wrapper.innerHTML = monthSectionHtml(m, months[i + 1] || null, i === 0);
            const section = wrapper.firstElementChild;
            const grid = section.querySelector('.month-cards');

            filtered
                .filter(e => (e.date || '').slice(0, 7) === m.key)
                .forEach((entry, idx) => grid.appendChild(buildEntryCard(entry, idx)));

            historyList.appendChild(section);
        });

        if (undated.length > 0) {
            const loose = document.createElement('div');
            loose.className = 'card road';
            undated.forEach((entry, idx) => loose.appendChild(buildEntryCard(entry, idx)));
            historyList.appendChild(loose);
        }
    }

    function updateDataPage() {
        if (dataEntryCount) dataEntryCount.textContent = entries.length;
        if (dataStorageType) dataStorageType.textContent = describeSync(storageStatus());
        paintPrivacyNote();
        renderManageVehiclesUI();
    }

    function paintPrivacyNote() {
        const hidden = loggedOutAccount();
        $('#data-privacy-note').textContent = describePrivacy({
            signedIn: Boolean(currentUser), email: currentUser?.email, settingsSync,
            isAccountCopy: store.hasAccount(), hasHidden: Boolean(hidden) && store.isAside(hidden),
        });
        const kept = keptApart();
        $('#addLocalBtn').classList.toggle('hidden', !kept);
        if (kept) $('#addLocalText').textContent = `${kept.text}, made without an account. Nothing is added until you confirm.`;
        $('#hideAccountBtn').classList.toggle('hidden', !accountKnown || Boolean(currentUser) || !store.hasAccount());
    }

    // ─── Records kept separate from the account ───
    /** What this device keeps apart from the account in use, or null. */
    function keptApart() {
        if (!currentUser || sync.status().state === 'undecided') return null;
        const fuel = store.localAside();
        const items = openInventory();
        const counted = {
            entries: fuel?.rows || [], vehicles: readSaved(fuel?.extras[LS_VEHICLES_KEY]), archivedVehicles: readSaved(fuel?.meta.flag_removedVehicles),
            purchases: items?.localAside()?.rows || [],
        };
        return Object.values(counted).some(list => list.length) ? { ...counted, text: countText(counted) } : null;
    }

    function askAddLocal() {
        const kept = keptApart();
        if (!kept) return;
        const uid = currentUser.uid;
        showConfirm(`Add ${kept.text} to ${currentUser.email || 'this Google account'}? They become part of that account and no longer show after you log out.`, () => {
            if (uid !== currentUser?.uid) { showToast('Account changed. Nothing was added'); return; }
            try {
                sync.addLocal();
                if (kept.purchases.length) openInventory()?.addLocal();
                pushVehicles();
                showLocalData();
                showToast(`Added ${kept.text}${kept.purchases.length ? '. Open Items to sync them' : ''}`);
            } catch (err) {
                console.error('Local records not added:', err);
                showLocalData();
                showToast('Not everything was added: storage is full. You can try again');
            }
        }, { yes: 'Add', destructive: false });
    }

    /** For a session that ended by itself: the same as logging out. */
    function hideAccount() {
        noteLogOut(store.owner());
        closeAccountWork();
        store.signedOut({ hide: true });
        showLocalData();
        resetForm();
        showToast('This account is hidden here until you sign in again');
    }

    // ═══════════════════════════════════════════════════════
    //  EXPORT / IMPORT
    // ═══════════════════════════════════════════════════════
    /**
     * Purchases belong to the Items page. Opening its list here follows the same
     * account rules; null means the person still has to say whose items they are.
     */
    function openInventory() {
        const items = createStore({ storage: localStorage, key: LS_INVENTORY_KEY });
        items.resolveOwner(currentUser ? currentUser.uid : null);
        if (!currentUser) { items.signedOut({ hide: isLoggedOut(items.owner()) }); return items; }
        const session = createSync({ store: items });
        session.start(currentUser.uid);
        return session.status().state === 'undecided' ? null : items;
    }

    /** This device may never have opened Items, so ask the account as well. */
    async function allPurchases(items) {
        const here = items.rows();
        if (!currentUser) return { purchases: here, complete: true };
        try {
            const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), CLOUD_READ_TIMEOUT_MS));
            const saved = await Promise.race([cloudList(dbFirestore, 'purchases', () => currentUser.uid).fetch(), timeout]);
            const pending = items.pending();
            const extra = newerRows(here, saved).filter(r => pending[r.id]?.op !== 'del');
            const replaced = new Set(extra.map(r => r.id));
            return { purchases: [...here.filter(r => !replaced.has(r.id)), ...extra], complete: true };
        } catch (err) {
            console.error('Could not read items for the backup:', err);
            return { purchases: here, complete: false };
        }
    }

    function backupBlocked(items) {
        if (sync.status().state === 'undecided') return 'First choose where the saved entries go';
        if (!items) return 'Open Items first and choose where its entries go';
        return null;
    }

    /** Recovery copies of every account share one list on this device. */
    const ownRecovered = (from) => from.recovered().filter(copy => copy.owner === from.owner());

    async function exportBackup() {
        try {
            const items = openInventory();
            const blocked = backupBlocked(items);
            if (blocked) { showToast(blocked); return; }

            const uid = currentUser?.uid;
            const { purchases, complete } = await allPurchases(items);
            if (uid !== currentUser?.uid) { showToast('Account changed. Try the backup again'); return; }

            const backup = buildBackup({
                entries, purchases, vehicles, archivedVehicles: removedVehicles, cities: userFuelCities,
                recovered: { fuel: ownRecovered(store), inventory: ownRecovered(items) },
                account: store.unclaimed() ? null : store.owner(),
            });
            downloadBlob(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }), `fuel-tracker-backup-${localToday()}.json`);
            const upToDate = !currentUser || (complete && sync.isLive());
            showToast(upToDate ? `Backup: ${countText(backup)}` : 'Backup has this device\'s copy only: account not reachable');
        } catch (err) {
            console.error('Backup failed:', err);
            showToast(`Backup failed: ${err.message}`);
        }
    }

    /** "12 fuel entries, 5 items and 1 vehicle" */
    function countText({ entries: fills, purchases, vehicles: current, archivedVehicles = [] }) {
        const cars = [...current, ...archivedVehicles];
        const parts = [[fills.length, 'fuel entry', 'fuel entries'], [purchases.length, 'item', 'items'], [cars.length, 'vehicle', 'vehicles']]
            .filter(([n]) => n)
            .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
        return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] || 'fuel cities';
    }

    /** `scope`: 'all' or 'filtered', for the file name. */
    function exportCSV(list, scope) {
        if (list.length === 0) { showToast('No fuel records to export'); return; }
        const headers = ['Date', 'Fuel Type', 'Vehicle Type', 'KM', 'Fuel Price', 'Amount Spent', 'Quantity', 'Mileage', 'Unit', 'Cost/km', 'Distance', 'Entered As', 'Vehicle ID', 'Fuel Role', 'Status', 'Tracking Period Start'];
        const rows = list.map(e => [
            e.date, e.fuelType, nameOf(e), readLog(e) ? readLog(e).reading : e.km, e.price,
            e.spent, e.qty, e.mileage, e.unit, e.costPerKm, e.distanceDriven, readLog(e)?.mode,
            keyOf(e), e.status === 'support' ? 'additional' : 'main', e.status, periodOf.get(e.id)?.slice(0, 10),
        ]);
        const csv = [headers, ...rows].map(r => r.map(c => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
        const blob = new Blob([csv], { type: 'text/csv' });
        downloadBlob(blob, `fuel-tracker-${scope}-${localToday()}.csv`);
        showToast(`Exported ${list.length} fuel ${list.length === 1 ? 'record' : 'records'} as CSV`);
    }

    async function handleImport(e) {
        const file = e.target.files[0];
        if (!file) return;

        try {
            const backup = readBackup(JSON.parse(await file.text()));
            const items = openInventory();
            const blocked = backupBlocked(items);
            if (blocked) { showToast(blocked); return; }

            const isEmpty = !entries.length && !items.rows().length && !localStorage.getItem(LS_VEHICLES_KEY);
            const target = restoreTarget(backup.account, {
                signedInAs: currentUser?.uid, owner: store.owner(),
                // That account's own copy waits here for its sign-in; a second one would go out of step.
                isEmpty: isEmpty && !store.isAside(backup.account) && !items.isAside(backup.account),
            });
            const refusal = {
                'other-account': 'This backup belongs to another Google account. Sign in to that account to restore it',
                'sign-in': 'This backup belongs to a Google account. Sign in to it first, so it is not mixed with the entries here',
            }[target];
            if (refusal) { showToast(refusal); return; }

            const plan = planRestore(backup, items);
            const skipped = backup.rejected ? `, ${backup.rejected} damaged skipped` : '';
            if (!plan.entries.length && !plan.purchases.length && !plan.vehicles.length && !plan.cities) {
                showToast(`Everything in this file is already here${skipped}`);
                return;
            }
            const uid = currentUser?.uid;
            const doubt = target === 'unknown' && currentUser
                ? ` This file does not name an account. It will be added to ${currentUser.email || 'the account you are signed in to'}.` : '';
            showConfirm(`Restore ${countText(plan)} from this file? Nothing you have now will be deleted.${doubt}`, () => {
                if (uid !== currentUser?.uid) { showToast('Account changed. Choose the file again'); return; }
                if (target === 'claim') {
                    store.setOwner(backup.account);
                    items.setOwner(backup.account);
                }
                restore(plan, items, skipped);
            }, { yes: 'Restore', destructive: false });
        } catch (err) {
            showToast(err instanceof SyntaxError ? 'Import failed: this file is not a backup' : `Import failed: ${err.message}`);
        } finally {
            importFile.value = '';
        }
    }

    /** Only what is missing here, or was edited later than the copy here. */
    function planRestore(backup, items) {
        // Until a vehicle is saved, the list on screen is only the starting examples.
        const current = { list: localStorage.getItem(LS_VEHICLES_KEY) ? vehicles : [], archived: removedVehicles, deleted: deletedVehicles };
        const settings = restoreVehicles(current, { list: readSaved(backup.vehicles), archived: readSaved(backup.archivedVehicles) }, Date.now());
        const changed = (now, before) => now.filter(v => !before.includes(v));
        return {
            entries: newerRows(entries, backup.entries),
            purchases: newerRows(items.rows(), backup.purchases),
            settings,
            vehicles: [...changed(settings.list, current.list), ...changed(settings.archived, current.archived)],
            cities: localStorage.getItem(LS_FUEL_CITIES_KEY) ? null : backup.cities,
        };
    }

    function restore(plan, items, skipped) {
        try {
            if (plan.vehicles.length && !saveVehicles(plan.settings)) return;
            // Not noted as a choice made now: cities already in the account stay.
            if (plan.cities) localStorage.setItem(LS_FUEL_CITIES_KEY, JSON.stringify({ ...DEFAULT_FUEL_CITIES, ...plan.cities }));
            if (plan.purchases.length) items.commit({ set: plan.purchases, revive: true });
            if (plan.entries.length) sync.commit({ set: plan.entries, revive: true });
            showLocalData();
            const next = currentUser && plan.purchases.length ? '. Open Items to sync them' : '';
            showToast(`Restored ${countText(plan)}${skipped}${next}`);
        } catch (err) {
            console.error('Restore stopped:', err);
            showLocalData();
            showToast('Restore stopped: storage is full. You can run it again');
        }
    }

    function handleClear() {
        if (entries.length === 0) { showToast('Already empty'); return; }
        showConfirm('Delete ALL fuel entries? Vehicles and items stay. This cannot be undone.', async () => {
            sync.commit({ del: entries.map(en => en.id) });
            render();
            resetForm();
            showToast('Fuel entries deleted');
        });
    }

    // ═══════════════════════════════════════════════════════
    //  UTILITIES
    // ═══════════════════════════════════════════════════════
    function generateId() {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    function formatDatePretty(dateStr) {
        try {
            const d = new Date(dateStr + 'T00:00:00');
            return d.toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' });
        } catch { return dateStr; }
    }

    function formatNumber(n) {
        if (typeof n !== 'number' || isNaN(n)) return '0';
        return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
    }

    function downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
    }

    // ─── Toast ───
    let toastTimer;
    function showToast(msg) {
        toastEl.textContent = msg;
        toastEl.classList.add('toast-show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toastEl.classList.remove('toast-show'), 2800);
    }

    // ─── Confirm dialog ───
    function showConfirm(message, onConfirm, { yes = 'Confirm', no = 'Cancel', onCancel, destructive = true } = {}) {
        confirmMessage.textContent = message;
        confirmYes.textContent = yes;
        confirmNo.textContent = no;
        confirmYes.classList.toggle('btn-danger', destructive);
        confirmYes.classList.toggle('btn-primary', !destructive);
        confirmOverlay.classList.remove('hidden');
        confirmYes.onclick = () => {
            confirmOverlay.classList.add('hidden');
            onConfirm();
        };
        confirmNo.onclick = () => { if (onCancel) onCancel(); };
    }

    // ─── Public API for inline events ───
    window.FuelApp = { edit: startEdit, delete: deleteEntry };

    // ─── Sync status ───
    function initSyncStatus() {
        paintSyncBadge = initSyncBadge({ getStatus: storageStatus, onRetry: reconnect });
        window.addEventListener('offline', () => sync.disconnected());
        window.addEventListener('online', reconnect);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && sync.status().state === 'failed') reconnect();
        });
        // Another tab saved: show its rows instead of a stale list.
        window.addEventListener('storage', (e) => {
            if ([LS_KEY, LS_VEHICLES_KEY, LS_FUEL_CITIES_KEY].includes(e.key)) showOtherTab();
        });
    }

    function showOtherTab() {
        deriveEntries(store.rows());
        userFuelCities = loadUserFuelCities();
        syncPreferencesUI();
        renderVehiclesUI();
        render();
        if (profileId && !hasUnsavedVehicle()) openProfile(profileId, { keepPlace: true });
    }

    // ─── Go ───
    init();
