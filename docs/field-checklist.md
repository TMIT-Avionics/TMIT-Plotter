# TMIT Field Checklist & Rollback Plan

**Version:** 0.1.0  
**Audience:** Launch Operations Lead, Telemetry Operators, Pad Recovery Team  
**Scope:** Pre-Launch Setup, Countdown Monitoring, Post-Flight Recovery, and Emergency Rollback.

---

## 1. Launch Site Pre-Flight Checklist (T-60 Minutes)

### Step 1: Laptop & Power Setup
- [ ] Connect host ground station laptop to AC power or external battery pack (disable sleep/hibernate).
- [ ] Ensure at least **5 GB** of free disk space is available on the internal drive.
- [ ] Confirm laptop system time and time zone are synchronized (UTC recommended).

### Step 2: Wireless & Hotspot Initialization
- [ ] Turn on **Windows Mobile Hotspot** (or macOS Internet Sharing):
  - **SSID:** `TMIT-GROUND-STATION`
  - **Band:** 2.4 GHz or 5 GHz (2.4 GHz recommended for long-range pad coverage).
- [ ] Verify host laptop connects to the hotspot network interface (`192.168.137.1` on Windows).

### Step 3: Launching TMIT
- [ ] Extract the `tmit-v0.1.0-<platform>` archive to the Desktop.
- [ ] **Double-click** `tmit.exe` (Windows) or `./tmit` (macOS/Linux).
- [ ] When Windows Firewall prompts on first run:
  - Check **Both** "Private networks" and "Public networks".
  - Click **Allow Access**.
- [ ] Verify browser opens automatically to `http://localhost:3000`.
- [ ] Check top bar indicator: **`READY`** (Green Shield). Click to confirm all self-checks pass:
  - [x] Disk Storage: OK
  - [x] SQLite DB & WAL: Writable
  - [x] System Clock: In-sync

### Step 4: Transceiver Hardware Connection
- [ ] Plug in the USB telemetry transceiver (Silicon Labs CP210x, FTDI, or CH340).
- [ ] If not auto-connected, click **`NO RADIO`** in the top bar:
  - Select detected device (e.g., `COM3` or `/dev/cu.usbserial-110`).
  - Confirm baud rate: **`115200 Baud`**.
  - Click **Connect Radio**.
- [ ] Top bar switches to green: **`COM3` (blinking dot)**.

### Step 5: Teammate Device Onboarding
- [ ] Click the **Wi-Fi icon** in the top bar to open the **Connect Teammates** modal.
- [ ] Have pad operators, tracker leads, and recovery teams connect to `TMIT-GROUND-STATION`.
- [ ] Teammates scan the on-screen **QR Code** using their phone or tablet camera.
- [ ] Verify teammate screen loads 60 FPS live flight telemetry in read-only mode.
- [ ] Confirm client count increases in Self-Check modal.

---

## 2. In-Flight Monitoring (T-0 to Touchdown)

- [ ] **Tracked State Verification:** Confirm Stage 4B dual maps switch cleanly:
  - *View A:* Pad GPS-anchored ENU track on satellite terrain.
  - *View B:* Local body-centric 3D trajectory.
- [ ] **Lock Baseline Pad Coordinates:** Confirm pad averaging locks automatically prior to boost.
- [ ] **Loss-of-Signal (LOS) Resilience:** If signal dips, UI retains last known coordinates and flags `LOS`.
- [ ] **Live CSV Backup:** Click **`CSV`** in the top bar at any time to export buffered data.

---

## 3. Post-Flight Shutdown & Data Offload (Touchdown + 5 Minutes)

- [ ] Click the **Power Icon (`Quit`)** in the top bar.
- [ ] In the confirmation dialog, click **Shut Down TMIT**.
  > **Note:** Graceful shutdown flushes in-memory raw frame buffers, commits SQLite WAL journals, and finalizes session indices.
- [ ] Copy the entire **`sessions/`** folder to an external USB flash drive:
  - `sessions/session_<timestamp>_<id>.bin` (Raw bit-level byte stream).
  - `data/tmit.db` (Indexed SQLite database with downsampling pyramids).
  - `logs/tmit_<timestamp>.log` (Application operational events).

---

## 4. Emergency Rollback Plan (To Legacy App)

If an unrecoverable hardware or OS incompatibility arises at the launch site, execute this rollback within **2 minutes**:

| Priority | Action | Execution Details |
|:---|:---|:---|
| **Step 1** | Kill Single Binary | Close terminal or click browser **Quit** button. If frozen, open Task Manager (`Ctrl+Shift+Esc`) and End Task `tmit.exe`. |
| **Step 2** | Free Serial Port | Unplug USB transceiver for 3 seconds, then re-insert into USB port. |
| **Step 3** | Launch Legacy Frontend | Open Chrome to legacy fallback URL (e.g. `http://localhost:3000?source=legacy_serial`) or open legacy standalone HTML/Node server. |
| **Step 4** | Web Serial Ingest | In the legacy interface, click **Connect Serial** -> browser Web Serial prompt -> select COM port. |
| **Step 5** | Verify Stream | Confirm raw CSV sequence (`Time,Val1,Val2...`) parses into legacy charts. |
| **Step 6** | Save Raw Log | At end of test, use legacy CSV download button to save flight log to Desktop. |

---

## 5. Quick Troubleshooting Matrix

| Symptom | Probable Cause | Immediate Action |
|:---|:---|:---|
| `Port In Use` error | Arduino IDE, Cura, or PuTTY holding COM port open | Close all other serial monitors or terminals; unplug & replug USB. |
| `Missing Driver` / Port not listed | Silicon Labs CP210x or CH340 VCP driver missing | Run driver installer from USB drive (`CP210x_Universal_Windows_Driver.exe`). |
| Teammate phone cannot open URL | Windows Firewall blocking port 3000 / Hotspot isolation | Check Windows Firewall: allow `tmit.exe` on Private & Public networks. Disable "AP Isolation" in hotspot settings. |
| Port 3000 conflict | Another local service listening on 3000 | TMIT automatically binds to 3001+. Look at URL in terminal or QR modal. |
| Remote guest cannot toggle tracker | Unauthorized remote access | Enter Host Operator Token (`TMIT-XXXX` shown on laptop screen) into Teammates modal. |
