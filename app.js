import { initializeApp } from "./vendor/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "./vendor/firebase-auth.js";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, doc, setDoc, onSnapshot } from "./vendor/firebase-firestore.js";
import { createStore, createSync, nextStamp } from "./sync-core.js";
import { cloudList } from "./cloud-list.js";
import { buildBackup, readBackup, newerRows, addVehicles } from "./backup.js";
import { FUELS, fuelUnit, readLog, vehicleKey, linkFills, previewFill, runningCost, buildMonthlySummary } from "./fuel-cycles.js";
import { VEHICLE_TYPES, iconFor, readSaved, vehicleList, vehicleFromFills, createVehicle, updateVehicle, fuelSetup, logFor } from "./vehicles.js";
import { initSyncBadge, describeSync, describePrivacy } from "./sync-badge.js";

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
    let removedVehicles = [];    // taken off the list by the person, kept so their fills still read the same
    let vehiclesShown = null;
    let editingVehicleId = null;
    let userFuelCities = { ...DEFAULT_FUEL_CITIES };
    let liveFuelPrices = null;
    let editingId = null;
    let useIndexedDB = false;
    let currentUser = null;
    let unsubscribeSnapshot = null;
    let unsubscribeVehiclesSnapshot = null;
    let unsubscribePreferencesSnapshot = null;
    let activeFilter = 'All';

    // ─── Storage & sync ───
    // Every write goes through `sync.commit`: this device first, then the cloud.
    // Vehicles and cities travel with the entries when the account changes.
    const store = createStore({
        storage: localStorage,
        key: LS_KEY,
        extraKeys: [LS_VEHICLES_KEY, LS_FUEL_CITIES_KEY],
        derive: deriveEntries,
    });
    const cloud = cloudList(dbFirestore, 'entries', () => currentUser.uid);
    const sync = createSync({
        store,
        write: cloud.write,
        remove: cloud.remove,
        markers: true,
        onEvent: handleSyncEvent,
        askToAdopt: (count, reply) => showConfirm(
            `${count} fuel ${count === 1 ? 'entry' : 'entries'} on this device ${count === 1 ? 'is' : 'are'} not in ${currentUser.email || 'this Google account'}. Add ${count === 1 ? 'it' : 'them'} to this account? If you keep ${count === 1 ? 'it' : 'them'} separate, sign out to see ${count === 1 ? 'it' : 'them'} again.`,
            () => reply(true),
            { yes: 'Add', no: 'Keep separate', onCancel: () => reply(false), destructive: false },
        ),
    });
    let paintSyncBadge = () => {};
    let citiesSent = null;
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
    const statAvgUnit       = $('#stat-avg-unit');
    const statMonthSpent    = $('#stat-month-spent');
    const monthPulse        = $('#monthPulse');
    const totalLogsCounter  = $('#total-logs-counter');
    const dataEntryCount    = $('#data-entry-count');
    const dataStorageType   = $('#data-storage-type');

    // Progress bars
    const barKm      = $('#bar-km');
    const barEntries = $('#bar-entries');
    const barAvg     = $('#bar-avg');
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

    function saveUserFuelCities() {
        localStorage.setItem(LS_FUEL_CITIES_KEY, JSON.stringify(userFuelCities));
        store.setFlag('cities', Date.now() + Math.random());
        pushFuelCities();
    }

    function pushFuelCities() {
        const change = store.flag('cities');
        if (!currentUser || !change || citiesSent === change) return;
        const uid = currentUser.uid;
        citiesSent = change;
        setDoc(doc(dbFirestore, 'users', uid, 'settings', 'preferences'), { fuelCities: userFuelCities }, { merge: true })
            .then(() => {
                if (store.owner() === uid && store.flag('cities') === change) store.setFlag('cities', undefined);
            })
            .catch(err => console.error('City sync failed:', err));
    }

    /** A city picked here and not uploaded yet beats the older one in the cloud. */
    function onPreferences(docSnap) {
        if (docSnap.metadata.fromCache || docSnap.metadata.hasPendingWrites) return;
        settingsSync = true;
        paintPrivacyNote();
        const saved = docSnap.data()?.fuelCities;
        if (!saved && localStorage.getItem(LS_FUEL_CITIES_KEY) && !store.flag('cities')) store.setFlag('cities', Date.now());
        if (store.flag('cities')) { pushFuelCities(); return; }
        if (!saved) return;
        userFuelCities = { ...DEFAULT_FUEL_CITIES, ...saved };
        localStorage.setItem(LS_FUEL_CITIES_KEY, JSON.stringify(userFuelCities));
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
            `<option value="${key}">${esc(c.name)}</option>`
        ).join('');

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
    const cityFor = (fuelType) => userFuelCities[fuelType] || DEFAULT_FUEL_CITIES[fuelType];

    function checkPriceInputDirty() {
        const fuelType = selectedFuel();
        if (!resetFuelPriceBtn) return;
        const currentVal = parseFloat(priceInput.value);
        const isDirty = LIVE_RATE_FUELS.includes(fuelType) && !isNaN(currentVal)
            && Math.abs(currentVal - getLiveRate(fuelType, cityFor(fuelType))) >= 0.01;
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

        if (!hasLiveRate) {
            if (fuelPriceLiveHint) fuelPriceLiveHint.textContent = fuelType ? `No live rate for ${fuelType}. Enter the price you paid.` : '';
            if (mayReplace) setSuggestedPrice('');
        } else {
            const cityKey = cityFor(fuelType);
            const liveRate = getLiveRate(fuelType, cityKey);
            if (fuelCitySelect) fuelCitySelect.value = cityKey;
            if (fuelPriceLiveHint) fuelPriceLiveHint.textContent = `Live ref: ₹${liveRate.toFixed(2)}/${unit} (${getCityName(cityKey)})`;
            if (mayReplace) setSuggestedPrice(liveRate.toFixed(2));
        }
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
    function savedVehicles() {
        try {
            return readSaved(JSON.parse(localStorage.getItem(LS_VEHICLES_KEY)));
        } catch (e) {
            console.error('Error loading vehicles:', e);
            return [];
        }
    }

    const knownVehicles = () => [...vehicles, ...removedVehicles];
    const keyOf = (entry) => vehicleKey(entry, knownVehicles());
    const fillsOf = (id) => entries.filter(e => keyOf(e) === id);
    const findVehicle = (id) => knownVehicles().find(v => v.id === id)
        || (fillsOf(id).length ? vehicleFromFills(id, fillsOf(id)) : null);
    const nameOf = (entry) => knownVehicles().find(v => v.id === keyOf(entry))?.name || readLog(entry)?.vehicleName || entry.vehicleType;
    const iconOf = (entry) => {
        const vehicle = knownVehicles().find(v => v.id === keyOf(entry));
        return esc(vehicle?.emoji || iconFor(vehicle?.type || readLog(entry)?.kind || entry.vehicleType));
    };

    function saveVehicles(removedId) {
        localStorage.setItem(LS_VEHICLES_KEY, JSON.stringify(vehicles));
        const removed = store.flag('vehicles')?.removed || [];
        markVehiclesUnsent(removedId ? [...removed, removedId.toLowerCase()] : removed);
        pushVehicles();
    }

    function markVehiclesUnsent(removed = []) {
        store.setFlag('vehicles', { removed, at: Date.now() + Math.random() });
    }

    // The whole list is one cloud document, so it is only sent once the
    // server's current list has been seen and merged (see onVehicles).
    let vehiclesLive = false;
    let vehiclesSent = null;
    function pushVehicles() {
        const flag = store.flag('vehicles');
        if (!currentUser || !vehiclesLive || !flag || vehiclesSent === flag.at) return;
        const uid = currentUser.uid;
        vehiclesSent = flag.at;
        setDoc(doc(dbFirestore, 'users', uid, 'settings', 'vehicles'), { list: vehicles })
            .then(() => {
                if (store.owner() !== uid) return;
                store.setFlag('vehiclesSynced', true);
                if (store.flag('vehicles')?.at === flag.at) store.setFlag('vehicles', undefined);
            })
            .catch(err => {
                console.error('Vehicle sync failed:', err);
                showToast('Vehicle saved here, but not synced yet');
            });
    }

    function onVehicles(docSnap) {
        const { fromCache, hasPendingWrites } = docSnap.metadata;
        const cloud = docSnap.exists() && Array.isArray(docSnap.data()?.list) ? docSnap.data().list : [];
        vehiclesLive = !fromCache;

        // Vehicles saved here before this account ever synced them are added to
        // the cloud's list, not replaced by it.
        const neverSynced = !cloud.length || !store.flag('vehiclesSynced');
        if (vehiclesLive && neverSynced && localStorage.getItem(LS_VEHICLES_KEY) && !store.flag('vehicles')) markVehiclesUnsent();
        const flag = store.flag('vehicles');
        if (flag) {
            if (fromCache || hasPendingWrites) return;
            const have = new Set(vehicles.map(v => v.id.toLowerCase()));
            vehicles = [...vehicles, ...readSaved(cloud).filter(v => !have.has(v.id.toLowerCase()) && !flag.removed.includes(v.id.toLowerCase()))];
        } else if (cloud.length) {
            vehicles = readSaved(cloud);
            if (vehiclesLive) store.setFlag('vehiclesSynced', true);
        } else return;

        localStorage.setItem(LS_VEHICLES_KEY, JSON.stringify(vehicles));
        pushVehicles();
        store.refresh();
        renderVehiclesUI();
        render();
    }

    /** `select`: vehicle to choose. Otherwise the current one stays, else the last one used. */
    function renderVehiclesUI({ select } = {}) {
        vehiclesShown = JSON.stringify(vehicles);
        renderFilters();
        if (vehicles.length === 0) {
            vehicleRadioGroup.innerHTML = `
                <button type="button" id="inlineAddVehicleBtn" class="w-full py-sm px-md border-2 border-dashed border-primary/50 rounded-xl text-primary font-bold text-xs flex items-center justify-center gap-xs hover:bg-primary/10 transition-colors cursor-pointer">
                    <span class="material-symbols-outlined text-[18px]">add_circle</span> Add your vehicle
                </button>
            `;
            $('#inlineAddVehicleBtn').onclick = () => openVehicleModalDialog();
            renderFuelOptions();
            return;
        }

        const edited = editedEntry();
        const latest = entries.reduce((a, b) => (!a || b.createdAt > a.createdAt ? b : a), null);
        const wanted = [select, $('input[name="vehicleType"]:checked')?.value, edited ? null : latest && keyOf(latest), edited ? null : vehicles[0].id];
        const chosen = wanted.find(id => id && vehicles.some(v => v.id === id));

        vehicleRadioGroup.innerHTML = vehicles.map(v => `<label class="flex-1 min-w-[95px] cursor-pointer">
                <input type="radio" name="vehicleType" value="${esc(v.id)}" ${v.id === chosen ? 'checked' : ''} class="peer sr-only">
                <div class="px-md py-sm border border-outline text-center text-on-surface-variant peer-checked:bg-primary peer-checked:text-on-primary peer-focus-visible:ring-2 peer-focus-visible:ring-secondary transition-all font-bold flex flex-col items-center justify-center gap-[2px] rounded-lg">
                    <div class="flex items-center justify-center gap-xs min-w-0 max-w-full">
                        <span class="text-base shrink-0">${esc(v.emoji || iconFor(v.type))}</span>
                        <span class="text-sm font-bold truncate">${esc(v.name)}</span>
                    </div>
                    <span class="text-[10px] font-semibold uppercase tracking-wider opacity-80">${esc(v.type || 'Vehicle')}</span>
                </div>
            </label>`).join('');
        renderFuelOptions({ keepFuel: true });
    }

    /** One pill per fuel and vehicle that has fills, plus the current vehicles. */
    function renderFilters() {
        const fuels = FUELS.filter(f => entries.some(e => e.fuelType === f) || vehicles.some(v => v.fuelTypes?.includes(f)));
        const inHistory = new Map(entries.map(e => [keyOf(e), `${iconOf(e)} ${esc(nameOf(e))}`]));
        const cars = new Map([...vehicles.map(v => [v.id, `${esc(v.emoji || iconFor(v.type))} ${esc(v.name)}`]), ...inHistory]);
        const pills = [['All', 'All'], ...fuels.map(f => [`fuel:${f}`, f]), ...[...cars].map(([id, label]) => [`vehicle:${id}`, label])];
        if (!pills.some(([key]) => key === activeFilter)) activeFilter = 'All';
        historyFilters.innerHTML = pills.map(([key, label]) => `<button type="button" class="filter-pill ${key === activeFilter ? 'active' : ''} px-md py-sm rounded-full text-xs font-semibold whitespace-nowrap" data-filter="${esc(key)}">${label}</button>`).join('');
    }

    // ─── Add / edit vehicle ───
    const pick = (name, value) => $$(`input[name="${name}"]`).forEach((radio) => { radio.checked = radio.value === value; });
    const picked = (name) => $(`input[name="${name}"]:checked`)?.value || null;

    /** Without a vehicle this adds one; with one it edits it. */
    function openVehicleModalDialog(vehicle = null) {
        editingVehicleId = vehicle?.id || null;
        vehicleForm.reset();
        $('#vehicleModalTitle').textContent = vehicle ? 'Edit Vehicle' : 'Add Vehicle';
        $('#vehicleEditNote').classList.toggle('hidden', !vehicle);
        if (vehicle) {
            const setup = fuelSetup(vehicle, fillsOf(vehicle.id));
            newVehicleName.value = vehicle.name;
            newVehicleOdometer.value = vehicle.initialOdometer ?? '';
            pick('newVehicleType', VEHICLE_TYPES[vehicle.type] ? vehicle.type : 'Other');
            pick('newVehicleCondition', vehicle.condition);
            pick('newPrimaryFuel', setup.primary);
            pick('newAdditionalFuel', setup.additional || '');
            pick('newDistanceMode', vehicle.distanceMode || '');
        }
        paintVehicleForm();
        vehicleModal.classList.remove('hidden');
        setTimeout(() => newVehicleName.focus(), 50);
    }

    function closeVehicleModalDialog() {
        vehicleModal.classList.add('hidden');
    }

    function paintVehicleForm() {
        const condition = picked('newVehicleCondition');
        $('#newVehicleOdometerHint').textContent = condition === 'used'
            ? 'Enter what the odometer shows now. Kilometres before today are not counted as yours. Leave it empty if you do not know.'
            : 'Usually 0. Change it if the vehicle already had some delivery kilometres.';
        // A vehicle cannot have its main fuel as the additional one too.
        const primary = picked('newPrimaryFuel');
        $$('input[name="newAdditionalFuel"]').forEach((radio) => { radio.disabled = Boolean(radio.value) && radio.value === primary; });
        if (picked('newAdditionalFuel') === primary) pick('newAdditionalFuel', '');
    }

    function onConditionChange() {
        const isUsed = picked('newVehicleCondition') === 'used';
        if (isUsed && newVehicleOdometer.value === '0') newVehicleOdometer.value = '';
        if (!isUsed && newVehicleOdometer.value === '') newVehicleOdometer.value = '0';
        paintVehicleForm();
    }

    function handleSaveVehicle(e) {
        e.preventDefault();
        const edited = editingVehicleId && vehicles.find(v => v.id === editingVehicleId);
        const primaryFuel = picked('newPrimaryFuel');
        const condition = picked('newVehicleCondition');
        const typedStart = parseFloat(newVehicleOdometer.value);
        if (!condition && !edited) { showToast('Choose new or second-hand'); return; }
        if (!primaryFuel) { showToast('Choose the main fuel'); return; }
        if (typedStart < 0) { showToast('The odometer cannot be below 0'); return; }

        const input = {
            name: newVehicleName.value.trim(),
            type: picked('newVehicleType'),
            condition: condition || undefined,
            // Not knowing it is fine; making one up is not.
            initialOdometer: isNaN(typedStart) ? null : typedStart,
            primaryFuel,
            additionalFuel: picked('newAdditionalFuel') || null,
            distanceMode: picked('newDistanceMode') || null,
        };
        const vehicle = edited
            ? updateVehicle(edited, input)
            : createVehicle(input, knownVehicles(), entries, `v-${generateId()}`);
        const before = vehicles;
        try {
            vehicles = edited ? vehicles.map(v => (v === edited ? vehicle : v)) : [...vehicles, vehicle];
            saveVehicles();
        } catch (err) {
            vehicles = before;
            console.error('Vehicle not saved:', err);
            showToast('Vehicle not saved: storage is full');
            return;
        }
        store.refresh();
        if (!editingId) kmInput.value = '';
        renderVehiclesUI({ select: editingId ? undefined : vehicle.id });
        if (!editingId) renderFuelOptions();
        render();
        closeVehicleModalDialog();
        showToast(`${edited ? 'Updated' : 'Added'} ${vehicle.name}`);
    }

    function deleteVehicle(id) {
        const v = vehicles.find(x => x.id === id);
        if (!v) return;
        if (vehicles.length <= 1) {
            showToast('You must have at least one vehicle');
            return;
        }

        const count = fillsOf(id).length;
        const countMsg = count > 0
            ? ` (${count} existing fuel ${count === 1 ? 'entry' : 'entries'} will remain safe in your history)`
            : '';

        showConfirm(`Delete vehicle "${v.name}"?${countMsg} This will remove it from your vehicle options.`, () => {
            store.setFlag('removedVehicles', [...removedVehicles.filter(x => x.id !== id), v]);
            vehicles = vehicles.filter(x => x.id !== id);
            saveVehicles(id);
            store.refresh();
            renderVehiclesUI();
            render();
            showToast(`Vehicle "${v.name}" deleted`);
        });
    }

    /** Put a deleted vehicle, or one known only from its fills, back on the list. */
    function addVehicleBack(id) {
        const vehicle = findVehicle(id);
        if (!vehicle) return;
        store.setFlag('removedVehicles', removedVehicles.filter(v => v.id !== id));
        const flag = store.flag('vehicles');
        if (flag) store.setFlag('vehicles', { ...flag, removed: flag.removed.filter(r => r !== id.toLowerCase()) });
        vehicles = [...vehicles, vehicle];
        saveVehicles();
        store.refresh();
        renderVehiclesUI();
        render();
        showToast(`${vehicle.name} is back on your list`);
    }

    const MODE_NAMES = { trip: 'Trip meter', odometer: 'Odometer' };

    function vehicleDetails(v) {
        const fills = fillsOf(v.id);
        const { primary, additional } = fuelSetup(v, fills);
        const cost = runningCost(fills);
        const parts = [
            v.type || 'Vehicle',
            primary && (additional ? `${primary} + ${additional}` : primary),
            MODE_NAMES[v.distanceMode],
            typeof v.initialOdometer === 'number' ? `Start: ${formatNumber(v.initialOdometer)} km` : 'Start: not known',
            `${fills.length} ${fills.length === 1 ? 'fill' : 'fills'} logged`,
        ].filter(Boolean).map(esc).join(' · ');
        const withExtra = cost?.extraSpent > 0
            ? `<span class="text-[11px] text-on-surface-variant">₹${cost.perKm.toFixed(2)}/km on ${esc(primary)}, about ₹${cost.combinedPerKm.toFixed(2)}/km with the additional fuel (estimate)</span>`
            : '';
        return `<span class="text-[11px] text-on-surface-variant">${parts}</span>${withExtra}`;
    }

    function renderManageVehiclesUI() {
        const listEl = $('#manageVehiclesList');
        const button = (action, id, icon, label, hover) => `<button type="button" class="p-xs text-on-surface-variant ${hover} rounded-lg transition-colors cursor-pointer shrink-0" data-action="${action}" data-vehicle="${esc(id)}" title="${esc(label)}" aria-label="${esc(label)}">
                    <span class="material-symbols-outlined text-[20px]">${icon}</span>
                </button>`;
        const row = (v, buttons, note = '') => `<div class="flex items-center justify-between p-sm px-md rounded-xl bg-surface-container border border-outline-variant/30">
                <div class="flex items-center gap-md min-w-0">
                    <span class="text-2xl shrink-0">${esc(v.emoji || iconFor(v.type))}</span>
                    <div class="flex flex-col min-w-0">
                        <span class="text-sm font-bold text-on-surface truncate">${esc(v.name)}${note}</span>
                        ${vehicleDetails(v)}
                    </div>
                </div>
                <div class="flex shrink-0 ml-sm">${buttons}</div>
            </div>`;

        const own = vehicles.map(v => row(v,
            button('edit', v.id, 'edit', `Edit ${v.name}`, 'hover:text-primary hover:bg-primary/10')
            + button('delete', v.id, 'delete', `Delete ${v.name}`, 'hover:text-error hover:bg-error/10')));
        const historyOnly = [...new Set(entries.map(keyOf))].filter(id => !vehicles.some(v => v.id === id)).map(findVehicle);
        const past = historyOnly.map(v => row(v,
            button('restore', v.id, 'undo', `Add ${v.name} back`, 'hover:text-primary hover:bg-primary/10'),
            ' <span class="font-normal text-on-surface-variant">(history only)</span>'));
        listEl.innerHTML = [...own, ...past].join('')
            || '<p class="text-sm text-on-surface-variant italic py-xs">No vehicles registered.</p>';
    }

    function onManageVehicle(e) {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const id = btn.dataset.vehicle;
        if (btn.dataset.action === 'edit') openVehicleModalDialog(vehicles.find(v => v.id === id));
        else if (btn.dataset.action === 'delete') deleteVehicle(id);
        else addVehicleBack(id);
    }

    // ═══════════════════════════════════════════════════════
    //  INIT
    // ═══════════════════════════════════════════════════════
    async function init() {
        userFuelCities = loadUserFuelCities();
        store.refresh();
        populateCityDropdowns();
        syncPreferencesUI();
        setDefaultDate();
        renderVehiclesUI();
        initSyncStatus();
        bindEvents();
        initNavigation();
        render();

        // Fetch live fuel rates in background
        fetchLiveFuelPrices();

        // Initialize Firebase Auth which will load data
        initAuth();
    }

    function setDefaultDate() {
        const today = new Date();
        const yyyy = today.getFullYear();
        const mm = String(today.getMonth() + 1).padStart(2, '0');
        const dd = String(today.getDate()).padStart(2, '0');
        dateInput.value = `${yyyy}-${mm}-${dd}`;
    }

    /** Everything worked out from the stored rows: whose they are and how far they went. */
    function deriveEntries(rows) {
        const complete = rows.map(r => (r.id ? r : { ...r, id: generateId() }));
        removedVehicles = store.flag('removedVehicles') || [];
        vehicles = vehicleList(savedVehicles(), complete, removedVehicles.map(v => v.id));
        const linked = linkFills(complete, knownVehicles());
        entries = linked.entries;
        odometerAt = linked.odometer;
        return entries;
    }

    // ═══════════════════════════════════════════════════════
    // ═══════════════════════════════════════════════════════
    //  FIREBASE FIRESTORE & AUTH
    // ═══════════════════════════════════════════════════════
    
    function initAuth() {
        onAuthStateChanged(auth, (user) => {
            stopListening();
            sync.stop();
            currentUser = user;
            updateAuthUI();
            try {
                store.resolveOwner(user ? user.uid : null);
                if (user) {
                    // Vehicles set up before the first sign-in join the account too.
                    const fromThisDevice = store.owner() === null && localStorage.getItem(LS_VEHICLES_KEY);
                    sync.start(user.uid);
                    if (fromThisDevice) markVehiclesUnsent();
                } else {
                    store.signedOut();
                }
            } catch (err) {
                console.error('Could not prepare local data:', err);
                sync.stop();
                showToast('Could not open this account here: storage full?');
                return;
            }
            showLocalData();
            if (user) loadFirestoreData();
        });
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
            if (event.kept && event.extra && localStorage.getItem(LS_VEHICLES_KEY)) markVehiclesUnsent();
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
        if (dataStorageType) dataStorageType.textContent = describeSync(sync.status());
    }

    function updateAuthUI() {
        if (currentUser) {
            if (sidebarLoginText) sidebarLoginText.textContent = 'Logout';
            if (mobileLoginText) mobileLoginText.textContent = 'Logout';
            if ($('#sidebarLoginIcon')) $('#sidebarLoginIcon').textContent = 'logout';
            if ($('#mobileLoginIcon')) $('#mobileLoginIcon').textContent = 'logout';
        } else {
            if (sidebarLoginText) sidebarLoginText.textContent = 'Sign in with Google';
            if (mobileLoginText) mobileLoginText.textContent = 'Google Login';
            if ($('#sidebarLoginIcon')) $('#sidebarLoginIcon').textContent = 'login';
            if ($('#mobileLoginIcon')) $('#mobileLoginIcon').textContent = 'login';
        }
    }

    async function handleLoginClick() {
        if (currentUser) {
            await signOut(auth);
            showToast('Logged out');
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

    function stopListening() {
        for (const unsubscribe of [unsubscribeSnapshot, unsubscribeVehiclesSnapshot, unsubscribePreferencesSnapshot]) {
            if (unsubscribe) unsubscribe();
        }
        unsubscribeSnapshot = unsubscribeVehiclesSnapshot = unsubscribePreferencesSnapshot = null;
        vehiclesLive = false;
        vehiclesSent = null;
        citiesSent = settingsSync = null;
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
        // Hide all pages
        $$('.page-section').forEach(s => s.classList.add('hidden'));
        // Show target page
        const target = $(`#page-${page}`);
        if (target) {
            target.classList.remove('hidden');
            // Re-trigger animation
            target.style.animation = 'none';
            target.offsetHeight; // reflow
            target.style.animation = '';
        }

        // Update sidebar active
        $$('.nav-link').forEach(l => l.classList.toggle('active', l.dataset.page === page));
        // Update bottom nav active
        $$('.bottom-nav-link').forEach(l => l.classList.toggle('active', l.dataset.page === page));

        // Update header title
        const titles = { dashboard: 'Dashboard', history: 'History', data: 'Data' };
        const headerTitle = $('#headerPageTitle');
        if (headerTitle) headerTitle.textContent = titles[page] || '';

        // Scroll to top
        window.scrollTo({ top: 0, behavior: 'smooth' });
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
            if (kmInput.value !== (kmInput.dataset.prefilledPrefix || '')) {
                kmInput.dataset.prefilledPrefix = '';
            }
            calculateLive();
        });
        priceInput.addEventListener('input', () => {
            priceInput.dataset.suggested = '';
            checkPriceInputDirty();
            calculateLive();
        });
        spentInput.addEventListener('input', calculateLive);
        dateInput.addEventListener('change', calculateLive);

        if (resetFuelPriceBtn) {
            resetFuelPriceBtn.addEventListener('click', () => {
                updateLivePriceUI({ forceInput: true });
                const fuelType = selectedFuel();
                const liveRate = getLiveRate(fuelType, cityFor(fuelType));
                showToast(`Price reset to live ${fuelType} rate (₹${liveRate.toFixed(2)})`);
            });
        }

        if (fuelCitySelect) {
            fuelCitySelect.addEventListener('change', (e) => {
                const newCity = e.target.value;
                const fuelType = selectedFuel();
                userFuelCities[fuelType] = newCity;
                saveUserFuelCities();
                syncPreferencesUI();
                updateLivePriceUI({ forceInput: true });
                const cityName = getCityName(newCity);
                const liveRate = getLiveRate(fuelType, newCity);
                showToast(`📍 ${fuelType} city set to ${cityName} (₹${liveRate.toFixed(2)})`);
            });
        }

        if (prefPetrolCity) {
            prefPetrolCity.addEventListener('change', (e) => {
                userFuelCities.Petrol = e.target.value;
                saveUserFuelCities();
                syncPreferencesUI();
                const isPetrol = $('input[name="fuelType"]:checked')?.value === 'Petrol';
                updateLivePriceUI({ forceInput: isPetrol });
                showToast(`📍 Default Petrol city set to ${getCityName(e.target.value)}`);
            });
        }

        if (prefCngCity) {
            prefCngCity.addEventListener('change', (e) => {
                userFuelCities.CNG = e.target.value;
                saveUserFuelCities();
                syncPreferencesUI();
                const isCng = $('input[name="fuelType"]:checked')?.value === 'CNG';
                updateLivePriceUI({ forceInput: isCng });
                showToast(`📍 Default CNG city set to ${getCityName(e.target.value)}`);
            });
        }

        fuelRadioGroup.addEventListener('change', () => updateLivePriceUI({ forceInput: true }));
        vehicleRadioGroup.addEventListener('change', () => {
            if (!editingId) clearReading();
            renderFuelOptions();
        });
        modeGroup.addEventListener('change', () => {
            if (!editingId) clearReading();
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
            activeFilter = pill.dataset.filter;
            $$('.filter-pill').forEach(p => p.classList.toggle('active', p === pill));
            renderHistory();
        });

        // History search
        historySearch.addEventListener('input', renderHistory);

        // Empty state → go to dashboard
        emptyAddBtn.addEventListener('click', () => navigate('dashboard'));

        // Data actions
        exportJsonBtn.addEventListener('click', exportBackup);
        exportCsvBtn.addEventListener('click', exportCSV);
        importFile.addEventListener('change', handleImport);
        clearBtn.addEventListener('click', handleClear);

        // Confirm dialog
        confirmNo.addEventListener('click', () => confirmOverlay.classList.add('hidden'));

        // Vehicle Modal events
        openAddVehicleBtn.addEventListener('click', () => openVehicleModalDialog());
        closeVehicleModal.addEventListener('click', closeVehicleModalDialog);
        cancelVehicleBtn.addEventListener('click', closeVehicleModalDialog);
        vehicleForm.addEventListener('submit', handleSaveVehicle);
        $$('input[name="newVehicleCondition"]').forEach(r => r.addEventListener('change', onConditionChange));
        $$('input[name="newPrimaryFuel"]').forEach(r => r.addEventListener('change', paintVehicleForm));
        $('#manageVehiclesList').addEventListener('click', onManageVehicle);
        $('#welcomeAddBtn').addEventListener('click', () => openVehicleModalDialog());
        $('#welcomeSignInBtn').addEventListener('click', handleLoginClick);
    }

    /** The entry open in the form, or undefined when logging a new one. */
    function editedEntry() {
        return editingId ? entries.find(en => en.id === editingId) : undefined;
    }

    function clearReading() {
        kmInput.value = '';
        kmInput.dataset.prefilledPrefix = '';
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
        const setup = vehicle ? fuelSetup(vehicle, fillsOf(vehicle.id)) : { primary: null, additional: null, options: [] };
        const known = setup.primary ? [setup.primary, setup.additional] : setup.options;
        const isOwn = edited && vehicle && keyOf(edited) === vehicle.id;
        const fuels = [...new Set([...known, isOwn && edited.fuelType].filter(Boolean))];
        const current = selectedFuel();
        const chosen = (keepFuel && fuels.includes(current) && current) || (isOwn && edited.fuelType) || setup.primary || fuels[0];
        const caption = (fuel) => {
            if (fuels.length < 2 || !setup.primary) return '';
            return `<span class="block text-[10px] font-semibold uppercase tracking-wider opacity-80">${fuel === setup.primary ? 'Main' : 'Additional'}</span>`;
        };

        fuelRadioGroup.innerHTML = fuels.map(f => `<label class="flex-1 cursor-pointer">
                <input type="radio" name="fuelType" value="${esc(f)}" ${f === chosen ? 'checked' : ''} class="peer sr-only">
                <div class="px-md py-sm border border-outline text-center text-sm text-on-surface-variant peer-checked:bg-primary peer-checked:text-on-primary peer-focus-visible:ring-2 peer-focus-visible:ring-secondary transition-all font-bold">${esc(f)}${caption(f)}</div>
            </label>`).join('') || '<p class="text-[11px] text-on-surface-variant py-sm">Add a vehicle to choose its fuel.</p>';

        const mustAsk = Boolean(vehicle) && !setup.primary;
        fuelSetupPrompt.classList.toggle('hidden', !mustAsk);
        if (mustAsk) {
            fuelSetupPrompt.innerHTML = `<p class="text-sm text-on-surface">Which fuel does <b>${esc(vehicle.name)}</b> mainly run on? Distance is measured between fills of this fuel.</p>
                <div class="flex flex-wrap gap-sm">${(setup.options.length ? setup.options : FUELS).map(f => `<button type="button" data-fuel="${esc(f)}" class="px-md py-xs border border-outline text-xs font-bold text-on-surface hover:bg-primary hover:text-on-primary transition-colors cursor-pointer">${esc(f)}</button>`).join('')}</div>`;
        }

        if (!keepFuel) {
            const log = isOwn ? readLog(edited) : null;
            const usual = edited ? null : vehicle?.distanceMode;
            pick('distanceMode', log?.role === 'primary' ? log.mode : usual);
        }
        updateLivePriceUI({ forceInput: !edited && chosen !== current });
    }

    function changeVehicle(id, change) {
        vehicles = vehicles.map(v => (v.id === id ? { ...v, ...change } : v));
        saveVehicles();
        store.refresh();
    }

    function chooseMainFuel(fuel) {
        const vehicle = formVehicle();
        if (!vehicle) return;
        const { options } = fuelSetup(vehicle, fillsOf(vehicle.id));
        changeVehicle(vehicle.id, { primaryFuel: fuel, additionalFuel: options.find(f => f !== fuel) || null });
        renderFuelOptions({ keepFuel: true });
        render();
        showToast(`${vehicle.name} runs mainly on ${fuel}`);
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
        const typed = text === '' || text === kmInput.dataset.prefilledPrefix ? null : parseFloat(text);
        const isOld = isSame && !log;
        const keepsOld = isOld && (role === 'additional' || (!mode && typed === edited.km));
        const price = parseFloat(priceInput.value);
        const spent = parseFloat(spentInput.value);

        const draftWith = (reading) => {
            const safePrice = price > 0 ? price : 1;
            const safeSpent = spent > 0 ? spent : 0;
            const plain = {
                ...edited,
                id: editingId || 'draft',
                price: safePrice, spent: safeSpent, qty: +(safeSpent / safePrice).toFixed(3),
                unit: `km/${fuelUnit(fuelType)}`,
                date: dateInput.value,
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
            || (mode === 'trip' && (hasPrevious || log?.reading > 0))
            || (isOld && !mode));
        const reading = needsReading && mode ? typed : null;
        const draft = vehicle && fuelType && role ? draftWith(reading) : null;
        if (preview && reading !== null) preview = previewFill(entries, draft, knownVehicles());
        return { vehicle, fuelType, role, mode, typed, isOld, keepsOld, price, spent, needsReading, reading, hasPrevious, preview, draft };
    }

    // ═══════════════════════════════════════════════════════
    //  LIVE CALCULATION
    // ═══════════════════════════════════════════════════════
    function distanceTexts({ role, mode, fuelType, isOld, hasPrevious, preview, vehicle }) {
        if (role === 'additional') {
            return ['Distance', `No distance needed: ${fuelType} is the additional fuel, so only its cost is recorded. Do not reset the trip meter for this fill.`];
        }
        if (isOld && !mode) {
            return ['Distance as Saved', 'Saved by an older version. Leave it as it is, or choose above what this number shows to correct it.'];
        }
        if (mode === 'trip') {
            return hasPrevious
                ? ['Trip Meter (km)', `What the trip meter shows since the last ${preview.closed.fuelType} fill.`]
                : ['Trip Meter', 'First fill for this vehicle. Reset the trip meter to 0 after refuelling. Your next fill records the distance.'];
        }
        if (mode === 'odometer') {
            const label = 'Odometer Reading (km)';
            if (!hasPrevious) {
                const start = vehicle?.initialOdometer;
                return [label, `First fill for this vehicle: enter what the odometer shows now.${start > 0 ? ` You registered it at ${formatNumber(start)} km.` : ''}`];
            }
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

    /** Digits before the last three rarely change, so they are put in for a new fill. */
    function prefillOdometer({ mode, preview, needsReading }) {
        const before = mode === 'odometer' && needsReading && !editingId ? preview?.before : undefined;
        const prefix = before >= 1000 ? String(Math.floor(before)).slice(0, -3) : '';
        const last = kmInput.dataset.prefilledPrefix || '';
        if (prefix === last || (kmInput.value !== '' && kmInput.value !== last)) return;
        kmInput.value = prefix;
        kmInput.dataset.prefilledPrefix = prefix;
    }

    function calculateLive() {
        prefillOdometer(readForm());
        const form = readForm();
        const { role, fuelType, price, spent, needsReading, preview } = form;
        const unit = fuelUnit(fuelType);

        const [label, hint] = distanceTexts(form);
        kmLabel.textContent = label;
        kmHint.textContent = hint;
        kmHint.classList.toggle('hidden', !hint);
        kmInput.classList.toggle('hidden', !needsReading);
        kmInput.disabled = !needsReading;
        modeGroup.classList.toggle('hidden', role === 'additional' || !form.vehicle);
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
        const from = form.mode === 'odometer' && distance !== null ? ` (${formatNumber(form.reading)} - ${formatNumber(preview.before)})` : '';
        $('#prev-cycle-amount').textContent = '₹' + closed.spent.toFixed(2);
        $('#prev-cycle-qty').textContent = `${closed.qty} ${fuelUnit(closed.fuelType)}`;
        $('#prev-cycle-distance').textContent = distance === null ? '--' : `${formatNumber(distance)} km${from}`;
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
    function formProblem({ vehicle, fuelType, role, mode, isOld, keepsOld, price, spent, needsReading, typed }) {
        if (!vehicle || !fuelType) return 'Please select fuel type and vehicle';
        if (!role) return `Choose the main fuel for ${vehicle.name} first`;
        if (role === 'primary' && !mode && !keepsOld) return isOld ? 'Choose what this number shows: trip meter or odometer' : 'Choose trip meter, odometer or not sure';
        if (needsReading && !keepsOld && !(typed >= 0)) return mode === 'trip' ? 'Enter the trip meter reading, or choose Not sure' : 'Enter the full odometer reading, or choose Not sure';
        if (!(price > 0) || !(spent > 0) || !dateInput.value) return 'Please fill all fields with valid numbers';
        return null;
    }

    function warningText(code, { reading, preview, vehicle }) {
        const km = (n) => `${formatNumber(n)} km`;
        return {
            lower: () => `${km(reading)} is less than the last reading of ${km(preview.before)}. If the meter was replaced or reset, save it: the last fill then has no known distance and counting starts again from here.`,
            'below-start': () => `${km(reading)} is less than the ${km(vehicle.initialOdometer)} you registered ${vehicle.name} with.`,
            'above-next': () => `${km(reading)} is more than the reading at a later fill.`,
            zero: () => 'That is 0 km since the last fill.',
            large: () => `That is ${km(preview.closed.distanceDriven)} since the last fill.`,
        }[code]();
    }

    function handleSubmit(e) {
        e.preventDefault();
        if (saving) return;
        const form = readForm();
        const problem = formProblem(form);
        if (problem) { showToast(problem); return; }

        const warnings = form.keepsOld ? [] : form.preview?.warnings || [];
        if (warnings.length === 0) { saveEntry(form); return; }
        showConfirm(`${warnings.map(code => warningText(code, form)).join(' ')} Save it?`, () => {
            if (!saving) saveEntry(form);
        }, { yes: 'Save', no: 'Go back', destructive: false });
    }

    /** The first fill of a vehicle from an older version settles how it is tracked. */
    function rememberSetup({ vehicle, mode, role }) {
        if (!vehicles.some(v => v.id === vehicle.id)) return;
        const { primary, additional } = fuelSetup(vehicle, fillsOf(vehicle.id));
        const change = {
            ...(!vehicle.primaryFuel && primary && { primaryFuel: primary, additionalFuel: additional }),
            ...(!vehicle.distanceMode && role === 'primary' && MODE_NAMES[mode] && { distanceMode: mode }),
        };
        if (!Object.keys(change).length) return;
        try {
            changeVehicle(vehicle.id, change);
        } catch (err) {
            // The fill is saved; the app only has to ask again next time.
            console.error('Vehicle setup not remembered:', err);
        }
    }

    function saveEntry(form) {
        const origHtml = submitBtn.innerHTML;
        const wasEditing = Boolean(editingId);
        try {
            saving = true;
            submitBtn.disabled = true;
            submitBtn.setAttribute('aria-busy', 'true');
            submitBtn.innerHTML = `<span class="material-symbols-outlined text-[18px] animate-spin">sync</span><span>Saving...</span>`;
            submitBtn.classList.add('opacity-80', 'pointer-events-none');

            // On this device before anything else. Uploading carries on by itself.
            sync.commit({ set: [{ ...form.draft, id: editingId || generateId() }] });
            if (!wasEditing) rememberSetup(form);

            setTimeout(() => {
                submitBtn.innerHTML = `<span class="material-symbols-outlined text-[18px]">check</span><span>Saved!</span>`;
                submitBtn.classList.replace('bg-primary', 'bg-secondary');

                setTimeout(() => {
                    const resetTrip = form.role === 'primary' && form.mode === 'trip';
                    showToast(wasEditing ? 'Entry updated' : `Entry saved${resetTrip ? '. Reset Trip Meter to 0.' : ''}`);
                    resetForm();
                    finishSaving(origHtml);
                    render();
                }, 1500);
            }, 600);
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
        submitBtn.classList.replace('bg-secondary', 'bg-primary');
        submitBtn.classList.remove('opacity-80', 'pointer-events-none');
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
        kmInput.dataset.prefilledPrefix = '';
        priceInput.value = entry.price;
        priceInput.dataset.suggested = '';
        spentInput.value = entry.spent;
        dateInput.value  = entry.date;
        renderFuelOptions();

        formHeadingText.textContent = 'Edit Fill-Up';
        formIconEl.textContent = 'edit';
        submitBtnText.textContent = 'Update Entry';
        cancelEditBtn.classList.remove('hidden');
        deleteEditBtn.classList.remove('hidden');

        calculateLive();
        navigate('dashboard');

        // Scroll form into view
        setTimeout(() => {
            fuelForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 400);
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
        formIconEl.textContent = 'add_circle';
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
            showToast('🗑️ Entry deleted');
            render();
        });
    }

    // ═══════════════════════════════════════════════════════
    //  RENDER
    // ═══════════════════════════════════════════════════════
    function render() {
        paintWelcome();
        updateStats();
        renderFilters();
        renderHistory();
        updateDataPage();
        // Entries drive the trip-distance lock, so refresh the form preview
        // whenever the data set changes (initial load, sync, delete).
        calculateLive();
    }

    /** Nothing here yet: offer the first step instead of empty figures and a form. */
    function paintWelcome() {
        const isNew = vehicles.length === 0 && entries.length === 0;
        welcomeCard.classList.toggle('hidden', !isNew);
        for (const id of ['#monthPulse', '#statsGrid', '#entryArea']) $(id).classList.toggle('hidden', isNew);
        const isWaiting = Boolean(currentUser) && !sync.isLive();
        $('#welcomeText').textContent = isWaiting
            ? 'Checking your account for saved entries…'
            : `Add the vehicle you want to track. It takes a few taps.${currentUser ? '' : ' Everything stays on this device unless you sign in.'}`;
        $('#welcomeReturning').classList.toggle('hidden', Boolean(currentUser));
    }

    function updateStats() {
        renderMonthPulse();
        const completedEntries = entries.filter(e => e.status === 'completed');
        
        const totalKm    = completedEntries.reduce((s, e) => s + (e.distanceDriven || 0), 0);
        const totalSpent = entries.reduce((s, e) => s + (e.spent || 0), 0);
        const totalQty   = completedEntries.reduce((s, e) => s + (e.qty || 0), 0);
        const overallAvg = totalQty > 0 ? (totalKm / totalQty).toFixed(1) : '—';

        // This month
        const now = new Date();
        const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const monthSpent = entries
            .filter(e => e.date && e.date.startsWith(monthStr))
            .reduce((s, e) => s + e.spent, 0);

        if (statTotalKm) statTotalKm.textContent      = formatNumber(totalKm);
        if (statTotalEntries) statTotalEntries.textContent = entries.length;
        if (statTotalSpent) statTotalSpent.textContent   = formatNumber(totalSpent);
        if (statOverallAvg) statOverallAvg.textContent   = overallAvg;
        if (statMonthSpent) statMonthSpent.textContent   = formatNumber(monthSpent);
        if (totalLogsCounter) totalLogsCounter.textContent = entries.length;

        // Progress bars (decorative, proportional) - Check if they exist first
        const maxKm = Math.max(totalKm, 1);
        if (barKm) barKm.style.width      = `${Math.min((totalKm / 50000) * 100, 100)}%`;
        if (barEntries) barEntries.style.width  = `${Math.min((entries.length / 100) * 100, 100)}%`;
        if (barAvg) barAvg.style.width      = overallAvg !== '—' ? `${Math.min((parseFloat(overallAvg) / 50) * 100, 100)}%` : '0%';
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
        const months = buildMonthlySummary(entries, keyOf);
        const m    = months.find(x => x.key === key);
        // months are newest-first, so the first older key is the previous month
        // that actually has fills — skipping empty months is the honest compare.
        const prev = months.find(x => x.key < key);

        const head = `<div class="flex items-center justify-between gap-md z-10">
            <h2 class="text-[11px] font-bold text-on-surface-variant uppercase tracking-widest">This Month · ${esc(label)}</h2>
            <span class="material-symbols-outlined text-outline-variant text-[20px]">calendar_month</span>
        </div>`;

        if (!m) {
            monthPulse.innerHTML = `${head}
                <p class="text-sm text-on-surface-variant z-10">No fills logged yet this month.${prev ? ` You spent <b class="text-error">₹${formatNumber(prev.spent)}</b> in ${esc(monthLabel(prev.key))}.` : ''}</p>`;
            return;
        }

        const costKm = monthCostPerKm(m);
        const est    = m.spentPending > 0 ? monthEstKm(m) : null;

        const metric = (value, cls, unit, caption) => `<div class="flex flex-col gap-[2px]">
            <span class="flex items-baseline gap-xs">
                <span class="text-2xl font-bold tracking-tight ${cls}">${value}</span>
                ${unit ? `<span class="text-xs font-semibold text-on-surface-variant">${unit}</span>` : ''}
            </span>
            <span class="text-[10px] uppercase tracking-wider text-on-surface-variant/70">${caption}</span>
        </div>`;

        const metrics = [
            metric(`₹${formatNumber(m.spent)}`, 'text-error', '', 'spent'),
            metric(formatNumber(m.km), 'text-success', 'km', 'measured'),
            metric(costKm !== null ? `₹${costKm.toFixed(2)}` : '—', 'text-error', '/km', 'running cost'),
            metric(String(m.entries), 'text-on-surface', m.entries === 1 ? 'fill' : 'fills', 'logged'),
        ].join('');

        const notes = [];
        if (m.spentPending > 0) {
            notes.push(`<span class="text-tertiary">₹${formatNumber(m.spentPending)} still in the tank${est !== null ? ` ≈ ${formatNumber(Math.round(est))} km not counted yet` : ' — distance not counted yet'}</span>`);
        }
        if (m.spentSupport > 0) {
            notes.push(`<span class="text-on-surface-variant/80">₹${formatNumber(m.spentSupport)} additional fuel — cost only</span>`);
        }
        if (m.spentUnmeasured > 0) {
            notes.push(`<span class="text-on-surface-variant/80">₹${formatNumber(m.spentUnmeasured)} with unknown distance</span>`);
        }
        if (prev) {
            const pct = prev.spent > 0 ? ((m.spent - prev.spent) / prev.spent) * 100 : null;
            if (pct !== null && Math.abs(pct) >= 1) {
                const up = pct > 0;
                notes.push(`<span class="${up ? 'text-error' : 'text-success'}">spend ${up ? 'up' : 'down'} ${Math.abs(pct).toFixed(0)}% vs ${esc(monthLabel(prev.key))}</span>`);
            }
        }

        const chips = [...m.groups.values()].sort((a, b) => b.spent - a.spent).map(g => {
            const unit = g.fuelType === 'CNG' ? 'kg' : 'L';
            const mil  = groupMileage(g);
            const tail = g.support
                ? '<span class="text-on-surface-variant/80">additional</span>'
                : (mil !== null ? `<span class="text-success font-semibold">${mil.toFixed(1)} km/${unit}</span>` : '<span class="text-tertiary">no avg yet</span>');
            return `<span class="flex items-center gap-xs px-sm py-[3px] rounded-full border border-outline-variant bg-surface-container-lowest text-[11px] whitespace-nowrap">
                <span>${iconOf(g.sample)}</span>
                <span class="text-on-surface font-semibold">${esc(nameOf(g.sample))}</span>
                <span class="text-on-surface-variant/70">·</span>
                <span class="text-error font-semibold">₹${formatNumber(g.spent)}</span>
                <span class="text-on-surface-variant/70">·</span>
                ${tail}
            </span>`;
        }).join('');

        monthPulse.innerHTML = `${head}
            <div class="flex flex-wrap items-end gap-x-xl gap-y-md z-10">${metrics}</div>
            ${notes.length ? `<div class="flex flex-wrap gap-x-md gap-y-xs text-[11px] z-10">${notes.join('')}</div>` : ''}
            ${chips ? `<div class="flex flex-wrap gap-xs z-10 pt-xs border-t border-dashed border-outline-variant">${chips}</div>` : ''}`;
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
    // that gap: how much money is still in the tank, and roughly how far it
    // will carry you at that vehicle's own historical mileage.
    function lifetimeMileage(vehicleId, fuelType) {
        let km = 0, qty = 0;
        entries.forEach(e => {
            if (e.fuelType !== fuelType || keyOf(e) !== vehicleId) return;
            if (e.status !== 'completed') return;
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
                <td class="py-sm px-sm text-right whitespace-nowrap font-semibold text-error">₹${formatNumber(g.spent)}</td>
                <td class="py-sm px-sm text-right whitespace-nowrap">${formatNumber(g.qty)} ${unit}</td>
                <td class="py-sm px-sm text-left text-[11px] italic text-on-surface-variant/80" colspan="4">Additional fuel — cost only, no mileage</td>
            </tr>`;
        }
        const mileage = groupMileage(g) !== null ? `${groupMileage(g).toFixed(2)} km/${unit}` : '—';
        const costKm  = groupCostPerKm(g) !== null ? `₹${groupCostPerKm(g).toFixed(2)}` : '—';
        const estKm   = groupEstKm(g);
        const inTank  = g.spentPending > 0
            ? `₹${formatNumber(g.spentPending)}${estKm !== null ? ` <span class="text-tertiary/70">≈${Math.round(estKm)} km</span>` : ''}`
            : '—';

        return `<tr class="border-t border-outline-variant/30">
            <td class="py-sm pr-md whitespace-nowrap font-semibold text-on-surface">
                ${iconOf(g.sample)} ${esc(nameOf(g.sample))}
                <span class="text-on-surface-variant font-normal">· ${esc(g.fuelType)}</span>
            </td>
            <td class="py-sm px-sm text-right whitespace-nowrap font-semibold text-error">₹${formatNumber(g.spent)}</td>
            <td class="py-sm px-sm text-right whitespace-nowrap">${formatNumber(g.qty)} ${unit}</td>
            <td class="py-sm px-sm text-right whitespace-nowrap font-semibold text-success">${g.km > 0 ? formatNumber(g.km) : '—'}</td>
            <td class="py-sm px-sm text-right whitespace-nowrap font-semibold text-success">${mileage}</td>
            <td class="py-sm px-sm text-right whitespace-nowrap text-error">${costKm}</td>
            <td class="py-sm pl-sm text-right whitespace-nowrap text-tertiary">${inTank}</td>
        </tr>`;
    }

    function groupMileage(g) {
        return g.qtyCompleted > 0 && g.km > 0 ? g.km / g.qtyCompleted : null;
    }

    function groupCostPerKm(g) {
        return g.km > 0 ? g.spentCompleted / g.km : null;
    }

    function monthCostPerKm(m) {
        return m.km > 0 ? m.spentCompleted / m.km : null;
    }

    // Plain-language takeaways. Anything that cannot be computed honestly is
    // left out rather than printed as a dash or a misleading average.
    function monthTakeaways(m, prev) {
        const lines = [];
        const costKm = monthCostPerKm(m);

        if (m.km > 0) {
            lines.push(`Of the <b class="text-error">₹${formatNumber(m.spent)}</b> spent, <b class="text-error">₹${formatNumber(m.spentCompleted)}</b> has been measured over <b class="text-success">${formatNumber(m.km)} km</b> — <b class="text-error">₹${costKm.toFixed(2)} per km</b>.`);
        }

        if (m.spentSupport > 0) {
            lines.push(`<b class="text-error">₹${formatNumber(m.spentSupport)}</b> went into additional fuel. It counts in the spend and stays out of every mileage figure, because nobody knows how far it was driven on.`);
            for (const g of [...m.groups.values()].filter(x => x.support)) {
                const cost = runningCost(fillsOf(g.key), e => e.date.startsWith(m.key));
                if (!(cost?.extraSpent > 0)) continue;
                lines.push(`${iconOf(g.sample)} <b>${esc(nameOf(g.sample))}</b> with its additional fuel: about <b class="text-error">₹${cost.combinedPerKm.toFixed(2)}/km</b> instead of ₹${cost.perKm.toFixed(2)} (estimate).`);
            }
        }

        if (m.spentUnmeasured > 0) {
            lines.push(`<b class="text-error">₹${formatNumber(m.spentUnmeasured)}</b> was driven over an unknown distance. It counts in the spend and stays out of every average.`);
        }

        if (m.spentPending > 0) {
            const est = monthEstKm(m);
            lines.push(est !== null
                ? `<b class="text-error">₹${formatNumber(m.spentPending)}</b> is still in the tank. At your usual mileage that is about <b class="text-tertiary">${formatNumber(Math.round(est))} km</b> not counted yet, so the month is closer to <b class="text-tertiary">~${formatNumber(Math.round(m.km + est))} km</b>.`
                : `<b class="text-error">₹${formatNumber(m.spentPending)}</b> is still in the tank and has no mileage history yet, so its distance is missing from this month.`);
        }

        const measured = [...m.groups.values()].filter(g => groupMileage(g) !== null);
        if (measured.length > 0) {
            const best = measured.reduce((a, b) => (groupMileage(b) > groupMileage(a) ? b : a));
            const unit = best.fuelType === 'CNG' ? 'km/kg' : 'km/L';
            lines.push(`${iconOf(best.sample)} <b>${esc(nameOf(best.sample))} · ${esc(best.fuelType)}</b> gave the best mileage: <b class="text-success">${groupMileage(best).toFixed(2)} ${unit}</b> at <b class="text-error">₹${groupCostPerKm(best).toFixed(2)}/km</b>.`);

            if (measured.length > 1) {
                const dear = measured.reduce((a, b) => (groupCostPerKm(b) > groupCostPerKm(a) ? b : a));
                lines.push(`Costliest to run was ${iconOf(dear.sample)} <b>${esc(nameOf(dear.sample))} · ${esc(dear.fuelType)}</b> at <b class="text-error">₹${groupCostPerKm(dear).toFixed(2)}/km</b>.`);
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
        const takeaways = monthTakeaways(m, prev)
            .map(t => `<li class="flex gap-sm"><span class="text-primary">▪</span><span>${t}</span></li>`)
            .join('');

        return `<details class="month-block bg-surface-container-low border border-outline-variant/40 rounded-xl overflow-hidden" ${open ? 'open' : ''}>
            <summary class="cursor-pointer list-none px-md py-md flex flex-col gap-xs hover:bg-surface-container transition-colors">
                <span class="flex items-center justify-between gap-md">
                    <span class="flex items-center gap-sm min-w-0">
                        <span class="material-symbols-outlined text-[20px] text-primary month-chevron">expand_more</span>
                        <span class="font-bold text-on-surface truncate">${esc(monthLabel(m.key))}</span>
                    </span>
                    <span class="text-base font-bold text-error whitespace-nowrap">₹${formatNumber(m.spent)} spent</span>
                </span>
                <span class="flex flex-wrap items-center gap-x-md gap-y-xs text-xs text-on-surface-variant pl-[28px]">
                    <span><b class="text-success">${formatNumber(m.km)}</b> km measured</span>
                    <span><b class="text-error">${costKm !== null ? '₹' + costKm.toFixed(2) : '—'}</b> /km</span>
                    <span><b class="text-on-surface">${m.entries}</b> fill${m.entries === 1 ? '' : 's'}</span>
                </span>
                ${m.spentSupport > 0 ? `<span class="text-[11px] text-on-surface-variant/80 pl-[28px] leading-snug">
                    ₹${formatNumber(m.spentSupport)} of that is additional fuel — cost only, kept out of the average
                </span>` : ''}
                ${m.spentPending > 0 ? `<span class="text-[11px] text-tertiary pl-[28px] leading-snug">
                    ₹${formatNumber(m.spentPending)} still in the tank${est !== null ? ` ≈ ${formatNumber(Math.round(est))} km not counted yet (month ≈ ${formatNumber(Math.round(m.km + est))} km)` : ' — distance not counted yet'}
                </span>` : ''}
            </summary>
            <div class="px-md pb-md flex flex-col gap-md">
                ${takeaways ? `<ul class="flex flex-col gap-xs text-sm text-on-surface-variant">${takeaways}</ul>` : ''}
                <div class="overflow-x-auto">
                    <table class="w-full text-sm text-on-surface-variant">
                        <thead>
                            <tr class="text-[10px] uppercase tracking-wider text-on-surface-variant/70">
                                <th class="text-left font-bold pb-xs">Vehicle · Fuel</th>
                                <th class="text-right font-bold pb-xs px-sm">Spent</th>
                                <th class="text-right font-bold pb-xs px-sm">Fuel</th>
                                <th class="text-right font-bold pb-xs px-sm">Km measured</th>
                                <th class="text-right font-bold pb-xs px-sm">Avg</th>
                                <th class="text-right font-bold pb-xs px-sm">₹/km</th>
                                <th class="text-right font-bold pb-xs pl-sm">Still in tank</th>
                            </tr>
                        </thead>
                        <tbody>${rows}</tbody>
                    </table>
                </div>
                <div class="flex flex-col gap-sm">
                    <span class="text-[10px] font-bold uppercase tracking-wider text-on-surface-variant/70">Fills this month</span>
                    <div class="month-cards grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-md lg:gap-lg auto-rows-max w-full"></div>
                </div>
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
        row.className = 'col-span-full flex items-center gap-md px-md py-sm rounded-lg border border-dashed border-outline-variant bg-surface-container-lowest animate-fade-in-up cursor-pointer hover:bg-surface-container transition-colors';
        row.setAttribute('role', 'button');
        row.setAttribute('tabindex', '0');
        row.setAttribute('aria-label', `Edit additional ${entry.fuelType} fill of ₹${formatNumber(entry.spent)} on ${formatDatePretty(entry.date)}`);
        row.style.animationDelay = `${index * 50}ms`;

        const unit = fuelUnit(entry.fuelType);
        const amount = entry.qty ? `${formatNumber(entry.qty)} ${unit}` : '—';
        const price  = entry.price ? `₹${entry.price.toFixed(2)}/${unit}` : '—';

        row.innerHTML = `
            <span class="material-symbols-outlined text-[18px] text-on-surface-variant/70">local_gas_station</span>
            <span class="flex flex-col min-w-0 flex-1 gap-[1px]">
                <span class="text-sm text-on-surface truncate">
                    <b>Additional ${esc(entry.fuelType)}</b>
                    <span class="text-on-surface-variant">· ${iconOf(entry)} ${esc(nameOf(entry))} · ${esc(formatDatePretty(entry.date))}</span>
                </span>
                <span class="text-[11px] text-on-surface-variant/80 truncate">${amount} at ${price} · cost only, no mileage</span>
            </span>
            <span class="text-base font-bold text-on-surface whitespace-nowrap">₹${formatNumber(entry.spent)}</span>
            <span class="material-symbols-outlined text-[16px] text-on-surface-variant/50">edit</span>`;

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
            const card = clone.querySelector('.ticket-card');

            // Stagger animation
            card.style.animationDelay = `${index * 50}ms`;
            card.classList.add('animate-fade-in-up');

            // Populate data
            clone.querySelector('.log-date').textContent = formatDatePretty(entry.date);
            clone.querySelector('.log-time').textContent = entry.date;
            clone.querySelector('.log-spent').textContent = formatNumber(entry.spent);
            clone.querySelector('.log-price').textContent = entry.price ? entry.price.toFixed(2) : '—';
            clone.querySelector('.log-price-unit').textContent = `/${fuelUnit(entry.fuelType)}`;
            clone.querySelector('.log-fuel-badge').textContent = entry.fuelType;
            clone.querySelector('.log-vehicle-badge').innerHTML = `${iconOf(entry)} ${esc(nameOf(entry))}`;

            const isPending = entry.status === 'pending';
            const kmEl = clone.querySelector('.log-km');
            const costEl = clone.querySelector('.log-cost-km');
            const mileageEl = clone.querySelector('.log-mileage');
            const statusBadge = clone.querySelector('.log-status-badge');
            const mileageBadge = clone.querySelector('.log-mileage-badge');

            if (isPending) {
                kmEl.textContent = odometerOf(entry)
                    ? `Odo ${formatNumber(odometerOf(entry))}`
                    : 'Pending';
                kmEl.classList.add('text-sm', 'italic', 'text-on-surface-variant');
                kmEl.classList.remove('text-xl', 'text-on-surface');
                clone.querySelector('.log-km-unit')?.remove(); // if exists
                
                costEl.textContent = 'Pending';
                
                mileageEl.textContent = 'Pending';
                
                statusBadge.textContent = 'Active Cycle';
                statusBadge.classList.remove('completed', 'rotated-1');
                statusBadge.classList.add('pending', 'rotated-2');
                
                mileageBadge.classList.add('opacity-50');
            } else if (entry.status === 'unmeasured') {
                kmEl.textContent = 'Unknown';
                kmEl.classList.add('text-sm', 'italic', 'text-on-surface-variant');
                kmEl.classList.remove('text-xl', 'text-on-surface');
                costEl.textContent = '—';
                mileageEl.textContent = 'No distance';
                statusBadge.textContent = 'Not Measured';
                mileageBadge.classList.add('opacity-50');
            } else {
                kmEl.textContent = formatNumber(entry.distanceDriven);
                costEl.textContent = entry.costPerKm ? entry.costPerKm.toFixed(2) : '—';
                mileageEl.textContent = `${entry.mileage || '—'} ${entry.unit || 'km/L'}`;
                
                statusBadge.textContent = 'Completed';
                statusBadge.classList.remove('pending', 'rotated-2');
                statusBadge.classList.add('completed', 'rotated-1');
                
                mileageBadge.classList.remove('opacity-50');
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

    function renderHistory() {
        const searchTerm = historySearch ? historySearch.value.toLowerCase().trim() : '';

        let filtered = [...entries];

        // Apply filter
        if (activeFilter !== 'All') {
            filtered = filtered.filter(e =>
                `fuel:${e.fuelType}` === activeFilter || `vehicle:${keyOf(e)}` === activeFilter
            );
        }

        // Apply search
        if (searchTerm) {
            filtered = filtered.filter(e =>
                e.fuelType.toLowerCase().includes(searchTerm) ||
                nameOf(e).toLowerCase().includes(searchTerm) ||
                e.date.includes(searchTerm) ||
                String(e.km).includes(searchTerm) ||
                String(e.spent).includes(searchTerm)
            );
        }

        // Sort latest first
        filtered.sort((a, b) => {
            const dc = b.date.localeCompare(a.date);
            return dc !== 0 ? dc : b.createdAt - a.createdAt;
        });

        // Show/hide states
        if (filtered.length === 0) {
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

        const months = buildMonthlySummary(filtered, keyOf);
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
            loose.className = 'grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-md lg:gap-lg auto-rows-max w-full';
            undated.forEach((entry, idx) => loose.appendChild(buildEntryCard(entry, idx)));
            historyList.appendChild(loose);
        }
    }

    function updateDataPage() {
        if (dataEntryCount) dataEntryCount.textContent = entries.length;
        if (dataStorageType) dataStorageType.textContent = describeSync(sync.status());
        paintPrivacyNote();
        renderManageVehiclesUI();
    }

    function paintPrivacyNote() {
        $('#data-privacy-note').textContent = describePrivacy({ signedIn: Boolean(currentUser), settingsSync });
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
        if (!currentUser) { items.signedOut(); return items; }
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

    async function exportBackup() {
        try {
            const items = openInventory();
            const blocked = backupBlocked(items);
            if (blocked) { showToast(blocked); return; }

            const uid = currentUser?.uid;
            const { purchases, complete } = await allPurchases(items);
            if (uid !== currentUser?.uid) { showToast('Account changed. Try the backup again'); return; }

            const backup = buildBackup({
                entries, purchases, vehicles, cities: userFuelCities,
                recovered: { fuel: store.recovered(), inventory: items.recovered() },
            });
            downloadBlob(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }), `fuel-tracker-backup-${todayStr()}.json`);
            const upToDate = !currentUser || (complete && sync.isLive());
            showToast(upToDate ? `📥 Backup: ${countText(backup)}` : 'Backup has this device\'s copy only: account not reachable');
        } catch (err) {
            console.error('Backup failed:', err);
            showToast(`Backup failed: ${err.message}`);
        }
    }

    /** "12 fuel entries, 5 items and 1 vehicle" */
    function countText({ entries: fills, purchases, vehicles: cars }) {
        const parts = [[fills.length, 'fuel entry', 'fuel entries'], [purchases.length, 'item', 'items'], [cars.length, 'vehicle', 'vehicles']]
            .filter(([n]) => n)
            .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
        return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] || 'fuel cities';
    }

    function exportCSV() {
        if (entries.length === 0) { showToast('No data to export'); return; }
        const headers = ['Date', 'Fuel Type', 'Vehicle Type', 'KM', 'Fuel Price', 'Amount Spent', 'Quantity', 'Mileage', 'Unit', 'Cost/km', 'Distance', 'Entered As'];
        const rows = entries.map(e => [
            e.date, e.fuelType, nameOf(e), readLog(e) ? readLog(e).reading : e.km, e.price,
            e.spent, e.qty, e.mileage, e.unit, e.costPerKm, e.distanceDriven, readLog(e)?.mode
        ]);
        const csv = [headers, ...rows].map(r => r.map(c => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
        const blob = new Blob([csv], { type: 'text/csv' });
        downloadBlob(blob, `fuel-tracker-${todayStr()}.csv`);
        showToast('📄 Exported as CSV');
    }

    async function handleImport(e) {
        const file = e.target.files[0];
        if (!file) return;

        try {
            const backup = readBackup(JSON.parse(await file.text()));
            const items = openInventory();
            const blocked = backupBlocked(items);
            if (blocked) { showToast(blocked); return; }

            const plan = planRestore(backup, items);
            const skipped = backup.rejected ? `, ${backup.rejected} damaged skipped` : '';
            if (!plan.entries.length && !plan.purchases.length && !plan.vehicles.length && !plan.cities) {
                showToast(`Everything in this file is already here${skipped}`);
                return;
            }
            const uid = currentUser?.uid;
            showConfirm(`Restore ${countText(plan)} from this file? Nothing you have now will be deleted.`, () => {
                if (uid !== currentUser?.uid) { showToast('Account changed. Choose the file again'); return; }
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
        const current = localStorage.getItem(LS_VEHICLES_KEY) ? vehicles : [];
        const merged = addVehicles(current, backup.vehicles);
        return {
            entries: newerRows(entries, backup.entries),
            purchases: newerRows(items.rows(), backup.purchases),
            vehicles: merged.filter(v => !current.includes(v)),
            allVehicles: merged,
            cities: localStorage.getItem(LS_FUEL_CITIES_KEY) ? null : backup.cities,
        };
    }

    function restore(plan, items, skipped) {
        try {
            if (plan.vehicles.length) {
                vehicles = plan.allVehicles;
                saveVehicles();
            }
            if (plan.cities) {
                userFuelCities = { ...DEFAULT_FUEL_CITIES, ...plan.cities };
                saveUserFuelCities();
            }
            if (plan.purchases.length) items.commit({ set: plan.purchases, revive: true });
            if (plan.entries.length) sync.commit({ set: plan.entries, revive: true });
            showLocalData();
            const next = currentUser && plan.purchases.length ? '. Open Items to sync them' : '';
            showToast(`📤 Restored ${countText(plan)}${skipped}${next}`);
        } catch (err) {
            console.error('Restore stopped:', err);
            showLocalData();
            showToast('Restore stopped: storage is full. You can run it again');
        }
    }

    function handleClear() {
        if (entries.length === 0) { showToast('Already empty'); return; }
        showConfirm('Delete ALL entries? This cannot be undone.', async () => {
            sync.commit({ del: entries.map(en => en.id) });
            render();
            resetForm();
            showToast('🗑️ All data cleared');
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

    function todayStr() {
        return new Date().toISOString().slice(0, 10);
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
        confirmYes.classList.toggle('bg-error', destructive);
        confirmYes.classList.toggle('text-on-error', destructive);
        confirmYes.classList.toggle('bg-primary', !destructive);
        confirmYes.classList.toggle('text-on-primary', !destructive);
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
        paintSyncBadge = initSyncBadge({ getStatus: sync.status, onRetry: reconnect });
        window.addEventListener('offline', () => sync.disconnected());
        window.addEventListener('online', reconnect);
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && sync.status().state === 'failed') reconnect();
        });
        // Another tab saved: show its rows instead of a stale list.
        window.addEventListener('storage', (e) => {
            if (e.key !== LS_KEY) return;
            deriveEntries(store.rows());
            renderVehiclesUI();
            render();
        });
    }

    // ─── Go ───
    init();
