# ⛽ Fuel Tracker — PWA

A simple, clean, mobile-friendly **Fuel Tracker** Progressive Web App (PWA) built with HTML, CSS, and vanilla JavaScript. Track your fuel consumption, mileage, and expenses for Petrol and CNG vehicles. Data stays on your device unless you sign in with Google to sync it.

> **Live Demo**: Deploy this repo to GitHub Pages and use it from any device!

---

## ✨ Features

- **Add, Edit, Delete** fuel entries
- **Fuel Types**: Petrol, Diesel, LPG (litres) & CNG (kg). Daily city rates cover Petrol and CNG
- **Vehicles**: any number, each with its own main fuel, optional additional fuel, starting odometer and trip meter or odometer
- **Auto Average**: Calculates `km/L` or `km/kg` in real-time as you type
- **Overview**: the month on a dial, every vehicle with its mileage and cost, and the distance measured so far
- **Insights**: trends, comparisons and takeaways worked out from your own fills, each with the reason it is shown. Filter by vehicle, fuel and period
- **Unusual readings**: a distance that does not fit the vehicle's history is pointed out. You correct it or confirm it; the app never changes it
- **Inventory**: price history of the things you buy
- **Backup and export**: everything as one JSON file, or fuel records as CSV
- **Offline Support** via Service Worker
- **Installable PWA** — add to home screen on any device
- **No backend required** — works entirely in the browser

---

## 📂 Project Structure

```
fuel-tracker/
├── index.html          # Main page
├── style.css           # Design system: colours, fonts and shared components
├── utilities.css       # Generated layout classes and icons (scripts/build-css.js)
├── app.js              # Application logic
├── fuel-cycles.js      # How fills are linked into distances and costs
├── vehicles.js         # Vehicle identity, setup and merging between devices
├── tracking-periods.js # Start Fresh and figures per period
├── vehicle-profile.js  # Markup of the vehicle profile
├── insights.js         # Figures, comparisons and takeaways
├── charts.js           # Charts as plain HTML and SVG
├── vehicle-art.js      # Vehicle drawings
├── inventory.html/.js  # Price history of purchases
├── manifest.json       # PWA manifest
├── service-worker.js   # Offline caching
├── README.md
└── icons/
    ├── favicon.svg
    ├── icon-192.png
    └── icon-512.png
```

---

## 🚀 Run Locally

No build tools needed — just open the file in a browser:

### Option 1: Direct Open
Simply double-click `index.html` to open it in your browser.

> **Note**: Some PWA features (service worker, manifest) require serving over HTTP.

### Option 2: Local Server (recommended)
Use any simple HTTP server:

```bash
# Python 3
python -m http.server 8000

# Node.js (npx)
npx serve .

# VS Code
# Install "Live Server" extension, right-click index.html → "Open with Live Server"
```

Then open [http://localhost:8000](http://localhost:8000)

---

## 🌐 Deploy on GitHub Pages

1. **Create a GitHub repository** (e.g., `fuel-tracker`)

2. **Push the code**:
   ```bash
   git init
   git add .
   git commit -m "Initial commit - Fuel Tracker PWA"
   git branch -M main
   git remote add origin https://github.com/YOUR_USERNAME/fuel-tracker.git
   git push -u origin main
   ```

3. **Enable GitHub Pages**:
   - Go to **Settings** → **Pages**
   - Under **Source**, select `main` branch and `/ (root)` folder
   - Click **Save**

4. Your app will be live at:
   ```
   https://YOUR_USERNAME.github.io/fuel-tracker/
   ```

---

## 💾 How Data Storage Works

| Feature | Details |
|---------|---------|
| **On your device** | Everything is saved in the browser's local storage first, so the app works offline |
| **Signed out** | Your data stays on this device only |
| **Signed in with Google** | Fuel entries and items are also copied to your account in Google Firebase (Firestore). The database rules block other users from reading them |
| **Vehicles and fuel cities** | Saved on the device and, when signed in, copied to your account. This needs the rules in `firestore.rules` |
| **Shared devices** | Each Google account sees only its own data |
| **Deleting** | A deleted entry is removed from your account and your other devices. Its ID and deletion time are kept so an old copy cannot bring it back |
| **Archiving a vehicle** | It leaves the fuel form and keeps its history. It can be restored |
| **Resetting or deleting a vehicle** | Deletes its fills for good. If you are signed in, this needs a connection and a finished sync, so no device can bring them back |
| **Backup** | "Full Backup" in Settings saves fuel entries, vehicles, fuel cities and items in one JSON file |
| **Restore** | "Restore Backup" adds what is missing. Older JSON exports still work |

> ⚠️ Clearing browser data removes everything that is only on this device: all entries if you are signed out, and anything not synced yet if you are signed in. Make a backup first.

---

## 🎨 Design

- The look is an instrument cluster over plain white sheets, with fills as stops along a road. Lettering is Barlow, drawn after highway signs and number plates.
- Colour has a meaning: blue for actions and data, green for improvements, amber for doubtful, missing or estimated, red for errors and negative trends.
- Colours, shadows and fonts are chosen once, as variables at the top of `style.css`. Use its components (`.btn`, `.card`, `.field`, `.choice`, `.stamp`) before adding new ones.
- `test-design.js` checks contrast, text size and that chart colours cannot be mistaken for good or bad.
- After adding a class or an icon (`scripts/icons.js`), run `node scripts/build-css.js`, then `node scripts/update-shell.js`.
- Fonts and icons are part of the app, so they work offline.

---

## 🧮 How Distance Is Measured

- A fill of a vehicle's **main fuel** ends the previous cycle and starts the next. Fills of an **additional fuel** only add cost.
- **Trip meter**: the distance since the last main-fuel fill. **Odometer**: the difference from the last reading. **Not sure**: the cost is kept and the distance stays unknown.
- With an odometer, type only the last three digits. The app shows the full reading and asks when it is not certain.
- **Start Fresh** begins a new tracking period. Every fill stores its period, so nothing is measured across two periods, on any device.
- Each fill stores what was typed and what it meant (`log`), so changing a vehicle's settings never changes past fills.
- Fills from older versions have no `log`. They keep the rules and results they always had.

---

## 🔎 When a Reading Looks Wrong

- A tank is compared with at least four others of the same vehicle and fuel.
- It is questioned only when its mileage is more than 1.8 times or less than half of the middle value, and a part-filled tank cannot explain it.
- What you paid always counts. Cost per km and mileage leave the tank out until you correct or confirm the reading.

---

## 📱 Install as a PWA

### On Mobile (Chrome / Safari):
1. Open the app URL in your browser
2. Tap the **"Add to Home Screen"** prompt (or use the browser menu → "Install App")
3. The app appears on your home screen like a native app

### On Desktop (Chrome / Edge):
1. Open the app URL
2. Click the **install icon** (⊕) in the address bar
3. Click **"Install"**

Once installed, the app works **offline** — no internet required after the first visit.

---

## 🛠️ Tech Stack

- **HTML5** — semantic structure
- **CSS3** — custom properties, layers, grid, flexbox
- **Vanilla JavaScript** — zero dependencies
- **localStorage** — your data on the device
- **Firebase Auth + Firestore** — optional Google sign-in and sync
- **Service Worker** — offline use; each release is installed as one complete set. After editing an app file, run `node scripts/update-shell.js`. Turn on the push check once per computer with `git config core.hooksPath .githooks`
- **Web App Manifest** — PWA installability

---

## 📄 License

MIT — free to use, modify, and distribute.
