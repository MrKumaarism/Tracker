import { initializeApp } from "./vendor/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "./vendor/firebase-auth.js";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, doc, setDoc, onSnapshot } from "./vendor/firebase-firestore.js";
import { createStore, createSync, nextStamp } from "./sync-core.js";
import { cloudList } from "./cloud-list.js";
import { buildBackup, readBackup, newerRows, addVehicles } from "./backup.js";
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

// Badge icon per vehicle type. Falls back to the car emoji for anything older
// than this list, e.g. rows imported from a CSV with a type no longer offered.
const VEHICLE_EMOJI = { Car: '🚗', Bike: '🏍️', Scooty: '🛵' };

// The car runs on CNG and keeps petrol only to start the engine and as a
// backup when the cylinder runs dry — it never covers meaningful distance, so
// a km/L figure for it would be fiction. Car petrol is therefore tracked as
// cost only: no trip distance, no chain, no mileage. Bike and Scooty run on
// petrol for real and keep full tracking.
function isSupportFuel(vehicleType, fuelType) {
    return vehicleType === 'Car' && fuelType === 'Petrol';
}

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

    const DEFAULT_VEHICLES = [
        { id: 'Car', name: 'Car', type: 'Car', initialOdometer: 0, fuelTypes: ['CNG', 'Petrol'], emoji: '🚗' },
        { id: 'Bike', name: 'Bike', type: 'Bike', initialOdometer: 0, fuelTypes: ['Petrol'], emoji: '🏍️' },
        { id: 'Scooty', name: 'Scooty', type: 'Scooty', initialOdometer: 11768, fuelTypes: ['Petrol'], emoji: '🛵' },
    ];

    // ─── State ───
    let db = null;
    let entries = [];
    let vehicles = [];
    let userFuelCities = { ...DEFAULT_FUEL_CITIES };
    let liveFuelPrices = null;
    let editingId = null;
    let useIndexedDB = false;
    let currentUser = null;
    let unsubscribeSnapshot = null;
    let unsubscribeVehiclesSnapshot = null;
    let unsubscribePreferencesSnapshot = null;
    let activeFilter = 'All';
    let currentFormPrevOdo = null;

    // ─── Storage & sync ───
    // Every write goes through `sync.commit`: this device first, then the cloud.
    // Vehicles and cities travel with the entries when the account changes.
    const store = createStore({
        storage: localStorage,
        key: LS_KEY,
        extraKeys: [LS_VEHICLES_KEY, LS_FUEL_CITIES_KEY],
        derive: (rows) => { entries = rows; migrateEntries(); return entries; },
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
    // Odometer readings worked out while linking fills. Kept beside the entries,
    // never written into them: they used to overwrite what was typed.
    let inferredOdometer = new Map();

    // ─── DOM Helpers ───
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => document.querySelectorAll(s);

    // ─── DOM Refs ───
    const fuelForm       = $('#fuelForm');
    const editIdInput    = $('#editId');
    const kmInput        = $('#kmDriven');
    const kmLabel        = $('#kmDrivenLabel');
    const kmHint         = $('#kmDrivenHint');
    const cngOption      = $('#cngOption');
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
    const submitBtnText  = $('#submitBtnText');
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

    function checkPriceInputDirty() {
        const fuelRadio = $('input[name="fuelType"]:checked');
        const fuelType = fuelRadio ? fuelRadio.value : 'Petrol';
        const cityKey = userFuelCities[fuelType] || (fuelType === 'CNG' ? 'delhi' : 'noida');
        const liveRate = getLiveRate(fuelType, cityKey);
        const currentVal = parseFloat(priceInput.value);

        if (resetFuelPriceBtn) {
            const isDirty = !isNaN(currentVal) && Math.abs(currentVal - liveRate) >= 0.01;
            resetFuelPriceBtn.classList.toggle('hidden', !isDirty);
        }
    }

    function updateLivePriceUI({ forceInput = false } = {}) {
        const fuelRadio = $('input[name="fuelType"]:checked');
        const fuelType = fuelRadio ? fuelRadio.value : 'Petrol';
        const cityKey = userFuelCities[fuelType] || (fuelType === 'CNG' ? 'delhi' : 'noida');

        if (fuelCitySelect) {
            fuelCitySelect.value = cityKey;
        }

        const liveRate = getLiveRate(fuelType, cityKey);
        const unit = fuelType === 'CNG' ? 'kg' : 'L';
        const cityName = getCityName(cityKey);

        if (fuelPriceLiveHint) {
            fuelPriceLiveHint.textContent = `Live ref: ₹${liveRate.toFixed(2)}/${unit} (${cityName})`;
        }

        if (priceUnitLabel) {
            priceUnitLabel.textContent = `₹/${unit}`;
        }

        const currentVal = parseFloat(priceInput.value);

        if (forceInput || isNaN(currentVal) || currentVal === 102 || currentVal === 83 || currentVal === 102.12 || currentVal === 86.98) {
            priceInput.value = liveRate.toFixed(2);
            if (resetFuelPriceBtn) resetFuelPriceBtn.classList.add('hidden');
            calculateLive();
        } else {
            checkPriceInputDirty();
        }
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
    function loadVehicles() {
        try {
            const raw = localStorage.getItem(LS_VEHICLES_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    const scooty = parsed.find(v => v.name.toLowerCase() === 'scooty');
                    if (scooty && (!scooty.initialOdometer || scooty.initialOdometer === 0)) {
                        scooty.initialOdometer = 11768;
                    }
                    return parsed;
                }
            }
        } catch (e) {
            console.error('Error loading vehicles:', e);
        }
        return JSON.parse(JSON.stringify(DEFAULT_VEHICLES));
    }

    function saveVehicles(removedName) {
        localStorage.setItem(LS_VEHICLES_KEY, JSON.stringify(vehicles));
        const removed = store.flag('vehicles')?.removed || [];
        markVehiclesUnsent(removedName ? [...removed, removedName.toLowerCase()] : removed);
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
            const have = new Set(vehicles.map(v => v.name.toLowerCase()));
            vehicles = [...vehicles, ...cloud.filter(v => !have.has(v.name.toLowerCase()) && !flag.removed.includes(v.name.toLowerCase()))];
        } else if (cloud.length) {
            vehicles = cloud;
            if (vehiclesLive) store.setFlag('vehiclesSynced', true);
        } else return;

        localStorage.setItem(LS_VEHICLES_KEY, JSON.stringify(vehicles));
        pushVehicles();
        renderVehiclesUI();
        store.refresh();
        render();
    }

    function getVehicle(nameOrType) {
        if (!nameOrType) return null;
        return vehicles.find(v => (v.name && v.name.toLowerCase() === nameOrType.toLowerCase()) || 
                                  (v.type && v.type.toLowerCase() === nameOrType.toLowerCase())) || null;
    }

    function renderVehiclesUI() {
        const groupEl = vehicleRadioGroup || $('#vehicleRadioGroup');
        if (!groupEl) return;

        if (!vehicles || vehicles.length === 0) {
            groupEl.innerHTML = `
                <button type="button" id="inlineAddVehicleBtn" class="w-full py-sm px-md border-2 border-dashed border-primary/50 rounded-xl text-primary font-bold text-xs flex items-center justify-center gap-xs hover:bg-primary/10 transition-colors cursor-pointer">
                    <span class="material-symbols-outlined text-[18px]">add_circle</span> Add your vehicle
                </button>
            `;
            const inlineBtn = $('#inlineAddVehicleBtn');
            if (inlineBtn) {
                inlineBtn.onclick = openVehicleModalDialog;
            }
            return;
        }

        const currentChecked = $('input[name="vehicleType"]:checked')?.value;

        groupEl.innerHTML = vehicles.map(v => {
            const icon = v.emoji || VEHICLE_EMOJI[v.type] || VEHICLE_EMOJI[v.name] || '🚗';
            const isChecked = (currentChecked && (v.name === currentChecked || v.type === currentChecked)) ? 'checked' : '';
            return `<label class="flex-1 min-w-[95px] cursor-pointer">
                <input type="radio" name="vehicleType" value="${esc(v.name)}" ${isChecked} class="peer sr-only">
                <div class="px-md py-sm border border-outline text-center text-on-surface-variant peer-checked:bg-primary peer-checked:text-on-primary transition-all font-bold flex flex-col items-center justify-center gap-[2px] rounded-lg">
                    <div class="flex items-center justify-center gap-xs min-w-0">
                        <span class="text-base shrink-0">${icon}</span>
                        <span class="text-sm font-bold truncate">${esc(v.name)}</span>
                    </div>
                    <span class="text-[10px] font-semibold uppercase tracking-wider opacity-80">${esc(v.type || 'Vehicle')}</span>
                </div>
            </label>`;
        }).join('');

        const editedVehicle = editedEntry()?.vehicleType;
        const editingRemovedVehicle = editedVehicle && !vehicles.some(v => v.name === editedVehicle);
        if (!editingRemovedVehicle && !groupEl.querySelector('input[name="vehicleType"]:checked')) {
            const firstRadio = groupEl.querySelector('input[name="vehicleType"]');
            if (firstRadio) firstRadio.checked = true;
        }

        $$('input[name="vehicleType"]').forEach(radio => {
            radio.addEventListener('change', () => {
                if (!editingId) {
                    kmInput.value = '';
                    kmInput.dataset.prefilledPrefix = '';
                }
                syncFuelTypeForVehicle();
                calculateLive();
            });
        });

        if (historyFilters) {
            const existingPills = new Set(Array.from($$('.filter-pill')).map(p => p.dataset.filter));
            vehicles.forEach(v => {
                VEHICLE_EMOJI[v.name] = v.emoji || VEHICLE_EMOJI[v.type] || '🚗';
                if (!existingPills.has(v.name)) {
                    const btn = document.createElement('button');
                    btn.className = 'filter-pill px-md py-sm rounded-full text-xs font-semibold whitespace-nowrap';
                    btn.dataset.filter = v.name;
                    btn.textContent = `${VEHICLE_EMOJI[v.name]} ${v.name}`;
                    historyFilters.appendChild(btn);
                }
            });
        }
    }

    function openVehicleModalDialog() {
        if (!vehicleModal) return;
        if (vehicleForm) vehicleForm.reset();
        if (newVehicleOdometer) newVehicleOdometer.value = '0';
        vehicleModal.classList.remove('hidden');
        if (newVehicleName) setTimeout(() => newVehicleName.focus(), 50);
    }

    function closeVehicleModalDialog() {
        if (!vehicleModal) return;
        vehicleModal.classList.add('hidden');
    }

    function handleSaveVehicle(e) {
        e.preventDefault();
        const name = newVehicleName ? newVehicleName.value.trim() : '';
        const typeRadio = $('input[name="newVehicleType"]:checked');
        const type = typeRadio ? typeRadio.value : 'Scooty';
        const initialOdo = newVehicleOdometer ? (parseFloat(newVehicleOdometer.value) || 0) : 0;

        if (!name) {
            showToast('Please enter a vehicle name');
            return;
        }

        const existingIdx = vehicles.findIndex(v => v.name.toLowerCase() === name.toLowerCase());
        const emojiMap = { Car: '🚗', Bike: '🏍️', Scooty: '🛵' };
        const emoji = emojiMap[type] || '🚗';

        const vehicleObj = {
            id: name,
            name,
            type,
            initialOdometer: initialOdo,
            fuelTypes: type === 'Car' ? ['CNG', 'Petrol'] : ['Petrol'],
            emoji,
        };

        if (existingIdx !== -1) {
            vehicles[existingIdx] = vehicleObj;
            showToast(`Updated ${name} (${type})`);
        } else {
            const hasDefaultOnly = vehicles.length > 0 && vehicles.every(v => ['car', 'bike', 'scooty'].includes(v.name.toLowerCase()));
            const defaultsUsed = vehicles.some(v => entries.some(entry => entry.vehicleType && entry.vehicleType.toLowerCase() === v.name.toLowerCase()));
            if (hasDefaultOnly && !defaultsUsed) {
                vehicles = [vehicleObj];
            } else {
                vehicles.push(vehicleObj);
            }
            showToast(`Added ${name} (${type})`);
        }

        saveVehicles();
        renderVehiclesUI();

        const newRadio = $(`input[name="vehicleType"][value="${name}"]`);
        if (newRadio) {
            newRadio.checked = true;
            syncFuelTypeForVehicle();
            calculateLive();
        }

        store.refresh();
        render();
        closeVehicleModalDialog();
    }

    function deleteVehicle(name) {
        if (!name) return;
        if (vehicles.length <= 1) {
            showToast('You must have at least one vehicle');
            return;
        }

        const v = vehicles.find(x => x.name.toLowerCase() === name.toLowerCase());
        if (!v) return;

        const count = entries.filter(e => e.vehicleType && e.vehicleType.toLowerCase() === name.toLowerCase()).length;
        const countMsg = count > 0 
            ? ` (${count} existing fuel ${count === 1 ? 'entry' : 'entries'} will remain safe in your history)` 
            : '';

        showConfirm(`Delete vehicle "${v.name}"?${countMsg} This will remove it from your vehicle options.`, () => {
            vehicles = vehicles.filter(x => x.name.toLowerCase() !== name.toLowerCase());
            saveVehicles(v.name);
            renderVehiclesUI();
            renderManageVehiclesUI();

            const checkedVeh = $('input[name="vehicleType"]:checked');
            if (!checkedVeh || checkedVeh.value.toLowerCase() === name.toLowerCase()) {
                const firstRadio = $('input[name="vehicleType"]');
                if (firstRadio) {
                    firstRadio.checked = true;
                    syncFuelTypeForVehicle();
                    calculateLive();
                }
            }

            store.refresh();
            render();
            showToast(`Vehicle "${v.name}" deleted`);
        });
    }

    function renderManageVehiclesUI() {
        const listEl = $('#manageVehiclesList');
        if (!listEl) return;

        if (vehicles.length === 0) {
            listEl.innerHTML = `<p class="text-sm text-on-surface-variant italic py-xs">No vehicles registered.</p>`;
            return;
        }

        listEl.innerHTML = vehicles.map(v => {
            const icon = v.emoji || VEHICLE_EMOJI[v.type] || VEHICLE_EMOJI[v.name] || '🚗';
            const count = entries.filter(e => e.vehicleType && e.vehicleType.toLowerCase() === v.name.toLowerCase()).length;
            const entryText = `${count} ${count === 1 ? 'fill' : 'fills'} logged`;
            return `<div class="flex items-center justify-between p-sm px-md rounded-xl bg-surface-container border border-outline-variant/30">
                <div class="flex items-center gap-md min-w-0">
                    <span class="text-2xl shrink-0">${icon}</span>
                    <div class="flex flex-col min-w-0">
                        <span class="text-sm font-bold text-on-surface truncate">${esc(v.name)}</span>
                        <span class="text-[11px] text-on-surface-variant truncate">
                            Type: ${esc(v.type)} · Start: ${formatNumber(v.initialOdometer || 0)} km · ${entryText}
                        </span>
                    </div>
                </div>
                <button class="p-xs text-on-surface-variant hover:text-error hover:bg-error/10 rounded-lg transition-colors cursor-pointer delete-veh-btn shrink-0 ml-sm" data-veh-name="${esc(v.name)}" title="Delete ${esc(v.name)}" aria-label="Delete ${esc(v.name)}">
                    <span class="material-symbols-outlined text-[20px]">delete</span>
                </button>
            </div>`;
        }).join('');

        listEl.querySelectorAll('.delete-veh-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                deleteVehicle(btn.dataset.vehName);
            });
        });
    }

    // ═══════════════════════════════════════════════════════
    //  INIT
    // ═══════════════════════════════════════════════════════
    async function init() {
        userFuelCities = loadUserFuelCities();
        vehicles = loadVehicles();
        store.refresh();
        populateCityDropdowns();
        syncPreferencesUI();
        renderVehiclesUI();
        initSyncStatus();
        setDefaultDate();
        bindEvents();
        initNavigation();
        syncFuelTypeForVehicle({ resetPrice: false });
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

    // ─── Migrate old entry format ───
    function migrateEntries() {
        entries = entries.map(e => {
            // Old format used 'cost' instead of 'spent'
            if (e.cost !== undefined && e.spent === undefined) {
                e.spent = e.cost;
                delete e.cost;
            }
            if (!e.id) e.id = generateId();
            // Ensure spent is a valid number
            if (typeof e.spent !== 'number' || isNaN(e.spent)) e.spent = 0;
            if (typeof e.km !== 'number' || isNaN(e.km)) e.km = 0;
            // Derive missing fields
            if (!e.price && e.spent && e.qty) e.price = +(e.spent / e.qty).toFixed(2);
            if (!e.price) e.price = e.fuelType === 'CNG' ? 83 : 102;
            if (!e.qty && e.price > 0) e.qty = +(e.spent / e.price).toFixed(3);
            if (!e.unit) e.unit = e.fuelType === 'CNG' ? 'km/kg' : 'km/L';
            if (!e.createdAt) e.createdAt = Date.now();
            if (!e.updatedAt) e.updatedAt = e.createdAt;
            if (e.tripEntered === undefined) {
                e.tripEntered = e.km;
            }
            // For any vehicle with odometer reading entered
            const veh = getVehicle(e.vehicleType);
            const initialOdo = (veh && typeof veh.initialOdometer === 'number') ? veh.initialOdometer : (e.vehicleType === 'Scooty' ? 11768 : 0);
            if (!e.odometer) {
                if (initialOdo > 0 && e.tripEntered >= initialOdo) {
                    e.odometer = e.tripEntered;
                } else if (e.tripEntered >= 500) {
                    e.odometer = e.tripEntered;
                } else if (e.km >= 500) {
                    e.odometer = e.km;
                }
            }
            return e;
        });
        
        recalculateChainsLocal();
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
        vehicles = loadVehicles();
        store.refresh();
        populateCityDropdowns();
        syncPreferencesUI();
        renderVehiclesUI();
        updateLivePriceUI();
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
            if (now !== renderedRows) render();
            renderedRows = now;
            if (event.adopted) showToast(`Syncing ${event.adopted} ${event.adopted === 1 ? 'entry' : 'entries'} saved on this device`);
            else if (event.replaced) showToast(`${event.replaced} ${event.replaced === 1 ? 'entry has' : 'entries have'} a newer version from another device`);
        }
        paintSyncBadge();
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

    /** The reading typed for this fill, else one inferred from its neighbours, else 0. */
    function odometerOf(entry) {
        return entry.odometer > 0 ? entry.odometer : (inferredOdometer.get(entry.id) || 0);
    }

    function recalculateChainsLocal() {
        inferredOdometer = new Map();
        const groups = {};
        entries.forEach(e => {
            const key = e.vehicleType + '_' + e.fuelType;
            if (!groups[key]) groups[key] = [];
            groups[key].push(e);
        });

        const updatedEntries = [];

        for (const key in groups) {
            const group = groups[key];
            group.sort((a, b) => {
                const dc = a.date.localeCompare(b.date);
                return dc !== 0 ? dc : a.createdAt - b.createdAt;
            });

            const vehicleType = group[0]?.vehicleType;
            const veh = getVehicle(vehicleType);
            const initialOdo = (veh && typeof veh.initialOdometer === 'number') ? veh.initialOdometer : (vehicleType === 'Scooty' ? 11768 : 0);

            for (let i = 0; i < group.length; i++) {
                const entry = group[i];
                entry.qty = +(entry.spent / entry.price).toFixed(3);
                
                if (isSupportFuel(entry.vehicleType, entry.fuelType)) {
                    entry.tripEntered = 0;
                    entry.distanceDriven = null;
                    entry.mileage = null;
                    entry.costPerKm = null;
                    entry.status = 'support';
                    updatedEntries.push(entry);
                    continue;
                }

                if (i + 1 < group.length) {
                    const nextEntry = group[i + 1];
                    const nextKm = odometerOf(nextEntry) || nextEntry.tripEntered || 0;

                    // Determine starting odometer for cycle i
                    let startOdo = null;
                    if (odometerOf(entry)) {
                        startOdo = odometerOf(entry);
                    } else if (i === 0 && initialOdo > 0) {
                        startOdo = initialOdo;
                    } else if (i > 0) {
                        const prevE = group[i - 1];
                        if (odometerOf(prevE)) {
                            startOdo = odometerOf(prevE);
                            // This fill came after its own trip, so the clock had
                            // moved on by then. Without this the trip is counted
                            // twice. Small numbers may be trips themselves.
                            const reading = startOdo + (entry.tripEntered || 0);
                            const isRealOdometer = startOdo >= 500 || (initialOdo > 0 && startOdo >= initialOdo);
                            if (isRealOdometer && nextKm >= reading) startOdo = reading;
                        } else if (prevE.tripEntered !== undefined && prevE.tripEntered >= 500) {
                            startOdo = prevE.tripEntered;
                        } else if (initialOdo > 0 && prevE.tripEntered >= initialOdo) {
                            startOdo = prevE.tripEntered;
                        }
                    }

                    // If nextKm is an odometer reading >= startOdo:
                    if (startOdo !== null && nextKm >= startOdo) {
                        entry.distanceDriven = +(nextKm - startOdo).toFixed(1);
                        if (!odometerOf(entry)) inferredOdometer.set(entry.id, startOdo);
                        if (!odometerOf(nextEntry)) inferredOdometer.set(nextEntry.id, nextKm);
                    } else {
                        entry.distanceDriven = nextEntry.tripEntered || 0;
                    }

                    if (entry.qty > 0 && entry.distanceDriven > 0) {
                        entry.mileage = +(entry.distanceDriven / entry.qty).toFixed(2);
                        entry.costPerKm = +(entry.spent / entry.distanceDriven).toFixed(2);
                    } else {
                        entry.mileage = null;
                        entry.costPerKm = null;
                    }
                    entry.status = 'completed';
                } else {
                    entry.distanceDriven = null;
                    entry.mileage = null;
                    entry.costPerKm = null;
                    entry.status = 'pending';
                }
                updatedEntries.push(entry);
            }
        }
        entries = updatedEntries;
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
            checkPriceInputDirty();
            calculateLive();
        });
        spentInput.addEventListener('input', calculateLive);
        dateInput.addEventListener('change', calculateLive);

        if (resetFuelPriceBtn) {
            resetFuelPriceBtn.addEventListener('click', () => {
                updateLivePriceUI({ forceInput: true });
                const fuelType = $('input[name="fuelType"]:checked')?.value || 'Petrol';
                const cityKey = userFuelCities[fuelType] || (fuelType === 'CNG' ? 'delhi' : 'noida');
                const liveRate = getLiveRate(fuelType, cityKey);
                showToast(`Price reset to live ${fuelType} rate (₹${liveRate.toFixed(2)})`);
            });
        }

        if (fuelCitySelect) {
            fuelCitySelect.addEventListener('change', (e) => {
                const newCity = e.target.value;
                const fuelType = $('input[name="fuelType"]:checked')?.value || 'Petrol';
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

        // Fuel type change → update live price + unit labels
        $$('input[name="fuelType"]').forEach(radio => {
            radio.addEventListener('change', () => {
                updateLivePriceUI({ forceInput: true });
            });
        });
        
        $$('input[name="vehicleType"]').forEach(radio => {
            radio.addEventListener('change', () => {
                if (!editingId) {
                    kmInput.value = '';
                    kmInput.dataset.prefilledPrefix = '';
                }
                syncFuelTypeForVehicle();
                calculateLive();
            });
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
        if (openAddVehicleBtn) openAddVehicleBtn.addEventListener('click', openVehicleModalDialog);
        if (closeVehicleModal) closeVehicleModal.addEventListener('click', closeVehicleModalDialog);
        if (cancelVehicleBtn) cancelVehicleBtn.addEventListener('click', closeVehicleModalDialog);
        if (vehicleForm) vehicleForm.addEventListener('submit', handleSaveVehicle);
    }

    // Only vehicles with CNG enabled (or Car) run on CNG. Two-wheelers are petrol-only,
    // so selecting them forces Petrol and locks CNG out.
    function syncFuelTypeForVehicle({ resetPrice = true } = {}) {
        const vehRadio    = $('input[name="vehicleType"]:checked');
        const cngRadio    = $('input[name="fuelType"][value="CNG"]');
        const petrolRadio = $('input[name="fuelType"][value="Petrol"]');
        if (!vehRadio || !cngRadio || !petrolRadio) return;

        const veh = getVehicle(vehRadio.value);
        const cngAllowed = veh ? (veh.type === 'Car' || (veh.fuelTypes && veh.fuelTypes.includes('CNG'))) : vehRadio.value === 'Car';
        cngRadio.disabled = !cngAllowed;
        if (cngOption) cngOption.classList.toggle('cursor-pointer', cngAllowed);

        if (!cngAllowed && cngRadio.checked) {
            petrolRadio.checked = true;
        }

        updateLivePriceUI({ forceInput: resetPrice });
    }

    // Trip distance is always "how far the PREVIOUS tank took you". On the very
    // first fill of a vehicle+fuel combo there is no previous tank, so the field
    // has nothing to measure. For second-hand or odometer-tracked vehicles, it
    // records the baseline odometer reading.
    /** The entry open in the form, or undefined when logging a new one. */
    function editedEntry() {
        return editingId ? entries.find(en => en.id === editingId) : undefined;
    }

    /** Selected vehicle; an edited fill keeps its own when that vehicle was deleted. */
    function formVehicle() {
        return $('input[name="vehicleType"]:checked')?.value || editedEntry()?.vehicleType || null;
    }

    /** What was originally typed, if the form still describes the same vehicle and fuel. */
    function originalReading() {
        const original = editedEntry();
        const fuel = $('input[name="fuelType"]:checked')?.value;
        return original && original.vehicleType === formVehicle() && original.fuelType === fuel ? original.km : null;
    }

    function setTripLocked(locked, reason, prevOdo, initialOdo) {
        const original = originalReading();
        if (original !== null && (locked || kmInput.disabled)) kmInput.value = original;
        kmInput.disabled = locked;
        kmInput.required = !locked;
        kmInput.classList.toggle('opacity-50', locked);

        const hasOdometer = (initialOdo > 0) || (prevOdo !== null && prevOdo > 0);

        if (locked) {
            if (original === null) kmInput.value = (reason === 'first' && initialOdo > 0) ? initialOdo : '0';
            kmInput.dataset.prefilledPrefix = '';
            if (kmHint) {
                kmHint.classList.remove('hidden');
                kmHint.textContent = reason === 'support'
                    ? 'Petrol in the car only starts the engine and covers you if the CNG runs out, so there is no distance to attribute to it. The amount still counts towards your monthly spend.'
                    : (initialOdo > 0
                        ? `First fill for this vehicle — starting odometer is ${formatNumber(initialOdo)} km. Your next fill will record the new meter reading to calculate distance.`
                        : 'First fill for this vehicle & fuel — there is no previous tank to measure, so leave this at 0. Your next fill records the distance.');
            }
            if (kmLabel) {
                kmLabel.textContent = reason === 'support'
                    ? 'Trip Distance (not tracked for backup fuel)'
                    : (initialOdo > 0 ? `Starting Odometer (${formatNumber(initialOdo)} km)` : 'Trip Distance (first fill — none yet)');
            }
        } else {
            if (hasOdometer && prevOdo !== null) {
                kmLabel.textContent = 'Current Odometer Reading (km)';
                kmHint.classList.remove('hidden');
                kmHint.textContent = `Previous meter reading was ${formatNumber(prevOdo)} km. Enter your current odometer reading to calculate distance.`;

                // Prefill higher-order prefix (digits before the last 3 digits) when not editing an existing entry
                if (!editingId) {
                    const prevInt = Math.floor(prevOdo);
                    const prevStr = String(prevInt);
                    let prefix = '';
                    if (prevStr.length > 3) {
                        prefix = prevStr.slice(0, -3);
                    }
                    const currentVal = kmInput.value.trim();
                    const lastPrefill = kmInput.dataset.prefilledPrefix || '';

                    if (!currentVal || currentVal === '0' || currentVal === lastPrefill) {
                        kmInput.value = prefix;
                        kmInput.dataset.prefilledPrefix = prefix;
                    }
                }
            } else {
                kmLabel.textContent = 'Trip Distance (since last fuel)';
                kmHint.classList.add('hidden');
                if (!editingId && kmInput.dataset.prefilledPrefix && kmInput.value === kmInput.dataset.prefilledPrefix) {
                    kmInput.value = '';
                }
                kmInput.dataset.prefilledPrefix = '';
            }
        }
    }

    // ═══════════════════════════════════════════════════════
    //  LIVE CALCULATION
    // ═══════════════════════════════════════════════════════
    function calculateLive() {
        const km    = parseFloat(kmInput.value);
        const price = parseFloat(priceInput.value);
        const spent = parseFloat(spentInput.value);
        
        const fuelRadio = $('input[name="fuelType"]:checked');
        const fuelType = fuelRadio ? fuelRadio.value : null;
        const vehicleType = formVehicle();

        // UI Refs
        const prevBox = $('#preview-previous-cycle');
        const prevAmount = $('#prev-cycle-amount');
        const prevQty = $('#prev-cycle-qty');
        const prevDistance = $('#prev-cycle-distance');
        const prevMileage = $('#prev-cycle-mileage');
        const prevCost = $('#prev-cycle-cost');
        
        const newQty = $('#new-cycle-qty');
        const newTitle = $('#new-cycle-title');

        // Calculate current
        if (price > 0 && spent > 0) {
            const currentQty = (spent / price).toFixed(3);
            newQty.textContent = currentQty + (fuelType === 'CNG' ? ' kg' : ' L');
        } else {
            newQty.textContent = '--';
        }

        // Find previous pending entry. A support fill has no cycle of its own,
        // so it never inherits the previous tank's preview.
        const support = isSupportFuel(vehicleType, fuelType);
        let prevEntry = null;
        let prevOdo = null;
        const veh = getVehicle(vehicleType);
        const initialOdo = (veh && typeof veh.initialOdometer === 'number') ? veh.initialOdometer : (vehicleType === 'Scooty' ? 11768 : 0);

        if (fuelType && vehicleType && !support) {
            const group = entries.filter(e => e.vehicleType === vehicleType && e.fuelType === fuelType);
            group.sort((a, b) => {
                const dc = a.date.localeCompare(b.date);
                return dc !== 0 ? dc : a.createdAt - b.createdAt;
            });
            
            const formDate = dateInput.value;
            
            if (editingId) {
                const editIdx = group.findIndex(e => e.id === editingId);
                if (editIdx > 0) prevEntry = group[editIdx - 1];
            } else {
                const priorEntries = group.filter(e => e.date <= formDate);
                if (priorEntries.length > 0) {
                    prevEntry = priorEntries[priorEntries.length - 1];
                }
            }

            if (prevEntry) {
                if (odometerOf(prevEntry)) {
                    prevOdo = odometerOf(prevEntry);
                } else if (prevEntry.tripEntered !== undefined && prevEntry.tripEntered > 0) {
                    prevOdo = prevEntry.tripEntered;
                } else if (prevEntry.km !== undefined && prevEntry.km > 0) {
                    prevOdo = prevEntry.km;
                } else if (initialOdo > 0 && prevEntry.tripEntered >= initialOdo) {
                    prevOdo = prevEntry.tripEntered;
                } else if (initialOdo > 0 && group.length === 1) {
                    prevOdo = initialOdo;
                }
            }
        }

        currentFormPrevOdo = prevOdo;
        setTripLocked(support || !prevEntry, support ? 'support' : 'first', prevOdo, initialOdo);

        if (prevEntry) {
            prevBox.classList.remove('hidden');
            prevBox.classList.add('flex');
            newTitle.textContent = 'New Fuel Cycle';

            prevAmount.textContent = '₹' + prevEntry.spent.toFixed(2);
            prevQty.textContent = prevEntry.qty + (fuelType === 'CNG' ? ' kg' : ' L');
            
            if (km > 0) {
                let distance = km;
                if (prevOdo !== null && km >= prevOdo) {
                    distance = +(km - prevOdo).toFixed(1);
                    prevDistance.textContent = `${distance} km (${formatNumber(km)} - ${formatNumber(prevOdo)})`;
                } else {
                    prevDistance.textContent = km + ' km';
                }

                if (distance > 0 && prevEntry.qty > 0) {
                    const mileage = (distance / prevEntry.qty).toFixed(2);
                    const cost = (prevEntry.spent / distance).toFixed(2);
                    prevMileage.textContent = mileage + (fuelType === 'CNG' ? ' km/kg' : ' km/L');
                    prevCost.textContent = '₹' + cost + '/km';
                } else {
                    prevMileage.textContent = '--';
                    prevCost.textContent = '--';
                }
            } else {
                prevDistance.textContent = '--';
                prevMileage.textContent = '--';
                prevCost.textContent = '--';
            }
        } else {
            prevBox.classList.add('hidden');
            prevBox.classList.remove('flex');
            newTitle.textContent = support ? 'Backup / Startup Fuel' : 'Starting Fuel Cycle';
        }
    }

    // ═══════════════════════════════════════════════════════
    //  FORM SUBMIT (Add / Edit)
    // ═══════════════════════════════════════════════════════
    // True from the moment a save starts until the button returns to normal.
    // pointer-events-none alone did not cover Enter in a text field, and the
    // entry was pushed into `entries` before the button was ever disabled.
    let saving = false;

    async function handleSubmit(e) {
        e.preventDefault();
        if (saving) return;

        let origHtml = submitBtn ? submitBtn.innerHTML : 'Save Entry';
        try {
            const fuelRadio   = $('input[name="fuelType"]:checked');
            const vehicleType = formVehicle();
            if (!fuelRadio || !vehicleType) {
                showToast('Please select fuel type and vehicle');
                return;
            }
            const fuelType    = fuelRadio.value;
            const km          = parseFloat(kmInput.value);
            const price       = parseFloat(priceInput.value);
            const spent       = parseFloat(spentInput.value);
            const date        = dateInput.value;

            if (isNaN(km) || isNaN(price) || isNaN(spent) || km < 0 || price <= 0 || spent <= 0) {
                showToast('Please fill all fields with valid numbers');
                return;
            }

            const qty  = +(spent / price).toFixed(3);
            const unit = fuelType === 'CNG' ? 'km/kg' : 'km/L';

            const veh = getVehicle(vehicleType);
            const initialOdo = (veh && typeof veh.initialOdometer === 'number') ? veh.initialOdometer : (vehicleType === 'Scooty' ? 11768 : 0);

            const activePrevOdo = (typeof currentFormPrevOdo === 'number') ? currentFormPrevOdo : null;
            const isOdo = (activePrevOdo !== null && km >= activePrevOdo)
                || (initialOdo > 0 && km >= initialOdo)
                || (km >= 500);

            // Start from the stored entry so an edit never drops a field it does
            // not know about, and leave the reading alone unless it was changed.
            const existing = editedEntry();
            const readingChanged = !existing || km !== originalReading();
            const entry = {
                ...existing,
                id: editingId || generateId(),
                fuelType,
                vehicleType,
                price,
                spent,
                qty,
                unit,
                date,
                createdAt: existing?.createdAt || Date.now(),
                updatedAt: nextStamp(existing),
            };
            if (readingChanged) {
                entry.km = km; // Keep for legacy
                entry.tripEntered = km;
                if (isOdo) entry.odometer = km;
                else delete entry.odometer;
            }

            // Button animation
            saving = true;
            submitBtn.disabled = true;
            submitBtn.setAttribute('aria-busy', 'true');
            origHtml = submitBtn.innerHTML;
            submitBtn.innerHTML = `<span class="material-symbols-outlined text-[18px] animate-spin">sync</span><span>Saving...</span>`;
            submitBtn.classList.add('opacity-80', 'pointer-events-none');

            // On this device before anything else. Uploading carries on by itself.
            sync.commit({ set: [entry] });

            setTimeout(() => {
                submitBtn.innerHTML = `<span class="material-symbols-outlined text-[18px]">check</span><span>Saved!</span>`;
                submitBtn.classList.replace('bg-primary', 'bg-secondary');

                setTimeout(() => {
                    showToast(editingId ? 'Entry updated' : (isOdo || initialOdo > 0 ? 'Entry saved' : 'Entry saved. Reset Trip Meter to 0.'));
                    resetForm();
                    submitBtn.innerHTML = origHtml;
                    submitBtn.classList.replace('bg-secondary', 'bg-primary');
                    submitBtn.classList.remove('opacity-80', 'pointer-events-none');
                    submitBtn.disabled = false;
                    submitBtn.setAttribute('aria-busy', 'false');
                    saving = false;
                    render();
                }, 1500);
            }, 600);
        } catch (err) {
            console.error('Save failed:', err);
            if (submitBtn) {
                submitBtn.innerHTML = origHtml || 'Save Entry';
                submitBtn.classList.remove('opacity-80', 'pointer-events-none');
                submitBtn.classList.replace('bg-secondary', 'bg-primary');
                submitBtn.disabled = false;
                submitBtn.setAttribute('aria-busy', 'false');
            }
            saving = false;
            entries = store.rows();
            render();
            showToast('Save failed: ' + (err.message || 'unknown error'));
        }
    }

    // ─── Edit ───
    function startEdit(id) {
        const entry = entries.find(en => en.id === id);
        if (!entry) return;

        editingId = id;

        // Ensure vehicle options are fresh
        renderVehiclesUI();

        // Set radio buttons
        const fuelRadio = $(`input[name="fuelType"][value="${entry.fuelType}"]`);
        const vehRadio = $(`input[name="vehicleType"][value="${entry.vehicleType}"]`);
        if (fuelRadio) fuelRadio.checked = true;
        if (vehRadio) vehRadio.checked = true;
        else $$('input[name="vehicleType"]').forEach(radio => { radio.checked = false; });

        // What was typed, not the odometer worked out from it: showing the
        // latter saved it back as if it had been typed.
        kmInput.value    = entry.km;
        priceInput.value = entry.price;
        spentInput.value = entry.spent;
        dateInput.value  = entry.date;

        syncFuelTypeForVehicle({ resetPrice: false });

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
        editingId = null;
        fuelForm.reset();
        kmInput.dataset.prefilledPrefix = '';
        setDefaultDate();

        // Reset radio defaults — CNG is the usual fill-up
        const cngRadio = $('input[name="fuelType"][value="CNG"]');
        const carRadio = $('input[name="vehicleType"][value="Car"]');
        if (cngRadio) cngRadio.checked = true;
        if (carRadio) carRadio.checked = true;

        priceInput.value = '83';
        syncFuelTypeForVehicle({ resetPrice: false });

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
            ? `Delete the ₹${formatNumber(target.spent)} ${target.fuelType} fill for the ${target.vehicleType} on ${formatDatePretty(target.date)}? This cannot be undone.`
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
        updateStats();
        renderHistory();
        updateDataPage();
        // Entries drive the trip-distance lock, so refresh the form preview
        // whenever the data set changes (initial load, sync, delete).
        calculateLive();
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
        const months = buildMonthlySummary(entries);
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
            notes.push(`<span class="text-on-surface-variant/80">₹${formatNumber(m.spentSupport)} backup petrol — cost only</span>`);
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
                ? '<span class="text-on-surface-variant/80">backup only</span>'
                : (mil !== null ? `<span class="text-success font-semibold">${mil.toFixed(1)} km/${unit}</span>` : '<span class="text-tertiary">no avg yet</span>');
            return `<span class="flex items-center gap-xs px-sm py-[3px] rounded-full border border-outline-variant bg-surface-container-lowest text-[11px] whitespace-nowrap">
                <span>${VEHICLE_EMOJI[g.vehicleType] || '🚗'}</span>
                <span class="text-on-surface font-semibold">${esc(g.vehicleType)}</span>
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
    // A tank's distance is only known once the NEXT fill is logged, so it is
    // credited to the month the tank was bought — not the month it was driven
    // out. Pending (latest) fills therefore contribute spend but no distance.
    function buildMonthlySummary(list) {
        const months = new Map();

        list.forEach(e => {
            const key = (e.date || '').slice(0, 7);
            if (!key) return;

            if (!months.has(key)) {
                months.set(key, {
                    key, spent: 0, entries: 0, pending: 0,
                    km: 0, spentCompleted: 0,
                    spentPending: 0, qtyPending: 0,
                    spentSupport: 0, qtySupport: 0, groups: new Map(),
                });
            }
            const m = months.get(key);

            const gKey = e.vehicleType + '|' + e.fuelType;
            if (!m.groups.has(gKey)) {
                m.groups.set(gKey, {
                    vehicleType: e.vehicleType, fuelType: e.fuelType,
                    spent: 0, qty: 0, km: 0, qtyCompleted: 0,
                    spentCompleted: 0, spentPending: 0, qtyPending: 0,
                    support: isSupportFuel(e.vehicleType, e.fuelType),
                    entries: 0, pending: 0,
                });
            }
            const g = m.groups.get(gKey);

            const done  = e.status === 'completed';
            const spent = e.spent || 0;
            const qty   = e.qty || 0;
            const km    = done ? (e.distanceDriven || 0) : 0;

            m.spent += spent; m.entries++; m.km += km;
            g.spent += spent; g.qty += qty; g.entries++; g.km += km;

            if (e.status === 'support') {
                // Cost only — never a pending cycle, never part of an average.
                m.spentSupport += spent;
                m.qtySupport   += qty;
            } else if (done) {
                m.spentCompleted += spent;
                g.spentCompleted += spent;
                g.qtyCompleted   += qty;
            } else {
                m.pending++;
                m.spentPending += spent;
                m.qtyPending   += qty;
                g.pending++;
                g.spentPending += spent;
                g.qtyPending   += qty;
            }
        });

        return [...months.values()].sort((a, b) => b.key.localeCompare(a.key));
    }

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
    function lifetimeMileage(vehicleType, fuelType) {
        let km = 0, qty = 0;
        entries.forEach(e => {
            if (e.vehicleType !== vehicleType || e.fuelType !== fuelType) return;
            if (e.status !== 'completed') return;
            km  += e.distanceDriven || 0;
            qty += e.qty || 0;
        });
        return qty > 0 && km > 0 ? km / qty : null;
    }

    function groupEstKm(g) {
        if (g.qtyPending <= 0) return null;
        const avg = groupMileage(g) || lifetimeMileage(g.vehicleType, g.fuelType);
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
                    ${VEHICLE_EMOJI[g.vehicleType] || '🚗'} ${esc(g.vehicleType)}
                    <span class="text-on-surface-variant font-normal">· ${esc(g.fuelType)}</span>
                </td>
                <td class="py-sm px-sm text-right whitespace-nowrap font-semibold text-error">₹${formatNumber(g.spent)}</td>
                <td class="py-sm px-sm text-right whitespace-nowrap">${formatNumber(g.qty)} ${unit}</td>
                <td class="py-sm px-sm text-left text-[11px] italic text-on-surface-variant/80" colspan="4">Backup &amp; startup fuel — cost only, no mileage</td>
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
                ${VEHICLE_EMOJI[g.vehicleType] || '🚗'} ${esc(g.vehicleType)}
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
            lines.push(`<b class="text-error">₹${formatNumber(m.spentSupport)}</b> went into the car's petrol for starting and backup. It counts in the spend and stays out of every mileage figure, because CNG does the driving.`);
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
            lines.push(`${VEHICLE_EMOJI[best.vehicleType] || '🚗'} <b>${esc(best.vehicleType)} · ${esc(best.fuelType)}</b> gave the best mileage: <b class="text-success">${groupMileage(best).toFixed(2)} ${unit}</b> at <b class="text-error">₹${groupCostPerKm(best).toFixed(2)}/km</b>.`);

            if (measured.length > 1) {
                const dear = measured.reduce((a, b) => (groupCostPerKm(b) > groupCostPerKm(a) ? b : a));
                lines.push(`Costliest to run was ${VEHICLE_EMOJI[dear.vehicleType] || '🚗'} <b>${esc(dear.vehicleType)} · ${esc(dear.fuelType)}</b> at <b class="text-error">₹${groupCostPerKm(dear).toFixed(2)}/km</b>.`);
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
                    ₹${formatNumber(m.spentSupport)} of that is petrol for starting &amp; backup — cost only, kept out of the average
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
        row.setAttribute('aria-label', `Edit backup petrol fill of ₹${formatNumber(entry.spent)} on ${formatDatePretty(entry.date)}`);
        row.style.animationDelay = `${index * 50}ms`;

        const litres = entry.qty ? `${formatNumber(entry.qty)} L` : '—';
        const price  = entry.price ? `₹${entry.price.toFixed(2)}/L` : '—';

        row.innerHTML = `
            <span class="material-symbols-outlined text-[18px] text-on-surface-variant/70">local_gas_station</span>
            <span class="flex flex-col min-w-0 flex-1 gap-[1px]">
                <span class="text-sm text-on-surface truncate">
                    <b>Backup petrol</b>
                    <span class="text-on-surface-variant">· ${VEHICLE_EMOJI[entry.vehicleType] || '🚗'} ${esc(entry.vehicleType)} · ${esc(formatDatePretty(entry.date))}</span>
                </span>
                <span class="text-[11px] text-on-surface-variant/80 truncate">${litres} at ${price} · starting &amp; reserve only, no mileage</span>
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
            clone.querySelector('.log-price-unit').textContent = entry.fuelType === 'CNG' ? '/kg' : '/L';
            clone.querySelector('.log-fuel-badge').textContent = entry.fuelType;
            clone.querySelector('.log-vehicle-badge').textContent = `${VEHICLE_EMOJI[entry.vehicleType] || '🚗'} ${entry.vehicleType}`;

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
                e.fuelType === activeFilter || e.vehicleType === activeFilter
            );
        }

        // Apply search
        if (searchTerm) {
            filtered = filtered.filter(e =>
                e.fuelType.toLowerCase().includes(searchTerm) ||
                e.vehicleType.toLowerCase().includes(searchTerm) ||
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

        const months = buildMonthlySummary(filtered);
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
        const headers = ['Date', 'Fuel Type', 'Vehicle Type', 'KM', 'Fuel Price', 'Amount Spent', 'Quantity', 'Mileage', 'Unit', 'Cost/km'];
        const rows = entries.map(e => [
            e.date, e.fuelType, e.vehicleType, e.km, e.price,
            e.spent, e.qty, e.mileage, e.unit, e.costPerKm
        ]);
        const csv = [headers, ...rows].map(r => r.map(c => `"${c}"`).join(',')).join('\n');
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
            entries = store.rows();
            recalculateChainsLocal();
            render();
        });
    }

    // ─── Go ───
    init();
