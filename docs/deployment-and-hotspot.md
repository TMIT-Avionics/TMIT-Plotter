# TMIT Single-Binary Deployment, Mobile Hotspot & Field Operations Guide

## 1. Overview
The TMIT telemetry ground station deploys as a **zero-dependency, single self-contained executable** (`tmit.exe` on Windows, `tmit` on macOS/Linux). It embeds the entire Next.js frontend (compressed with `rust-embed`), SQLite database engine with WAL journaling, serial communication stack, direct kinematic state tracker, and an HTTP/WebSocket server.

A non-developer can double-click the binary on a fresh laptop with **no Node.js, Python, or Visual C++ Redistributable installed**.

---

## 2. Windows Mobile Hotspot Setup

At the launch site where internet connectivity is unavailable, the host ground station laptop acts as the local Wi-Fi router.

### Setup Instructions (Windows 10 / 11):
1. **Open Settings**: Press `Win + I` -> select **Network & internet** -> **Mobile hotspot**.
2. **Configure Hotspot**:
   - Click **Edit**.
   - **Network name (SSID)**: `TMIT-GROUND-STATION` (or team preference).
   - **Network password**: Use a simple alphanumeric key (e.g., `thrustmit2026`).
   - **Network band**: Select **Any available** or **2.4 GHz**.
     > **Tip**: 2.4 GHz penetrates trailer walls and launch stands significantly better than 5 GHz over long pad distances.
3. **Turn Hotspot On**: Toggle **Mobile hotspot** to **On**.
4. **Note Default IP Range**:
   - Windows automatically assigns the host laptop the IP `192.168.137.1` on the virtual Wi-Fi adapter.
   - Connected teammates will receive DHCP leases in `192.168.137.2` – `192.168.137.254`.

### macOS / Linux Hotspot Alternatives:
- **macOS**: System Settings -> General -> Sharing -> **Internet Sharing** -> Share Wi-Fi to other devices.
- **Linux**: `nmcli device wifi hotspot ssid TMIT-HOTSPOT password thrustmit2026`.

---

## 3. Windows Firewall Prompt & Network Binding

When `tmit.exe` runs for the first time with `public = true` (default), Windows Defender Firewall intercepts the socket bind on port 3000:

1. A popup appears: *"Windows Defender Firewall has blocked some features of this app"*.
2. **Required Action**:
   - Check the box for **Private networks, such as my home or work network**.
   - Check the box for **Public networks, such as those in airports or coffee shops** (Windows classifies Mobile Hotspots as Public networks by default).
   - Click **Allow access**.
3. **If Accidentally Cancelled / Blocked**:
   - Press `Win + R` -> type `firewall.cpl` -> press Enter.
   - Click *Allow an app or feature through Windows Defender Firewall*.
   - Click *Change settings* -> Find `tmit.exe` (or click *Allow another app...*).
   - Ensure both **Private** and **Public** columns are checked.

---

## 4. Port Conflict Resolution & Dynamic Binding

- Default port is **3000**.
- If port 3000 is occupied by another application (e.g., an existing web server, dev tool, or Docker container), TMIT **automatically detects the conflict and increments to the next available port** (3001, 3002, up to 3020).
- The actual bound port is automatically logged in the terminal banner, rendered into the host LAN URLs, and encoded into the dynamic QR code.
- Teammates scanning the QR code will connect to the correct active port automatically.

---

## 5. Security & Access Control Model

| Operation | Localhost (Host Laptop) | Remote Teammate (Guest) | Remote Operator (With Token) |
|:---|:---:|:---:|:---:|
| **View 60 FPS Live Telemetry** | Granted | Granted (Read-Only) | Granted |
| **View Dual Maps & Tracks** | Granted | Granted (Read-Only) | Granted |
| **Scrub & Playback Past Flights**| Granted | Granted (Read-Only) | Granted |
| **Download CSV Log** | Granted | Granted | Granted |
| **Connect / Disconnect Serial Radio**| Granted | **Denied (401)** | **Granted** |
| **Toggle Direct State Tracker** | Granted | **Denied (401)** | **Granted** |
| **Shut Down Daemon Server** | Granted | **Denied (401)** | **Granted** |

### WebSocket Origin Validation:
- WebSocket upgrade requests (`/ws/live`, `/ws/playback`) validate the HTTP `Origin` header.
- Cross-Site WebSocket Hijacking (CSWSH) attempts from external internet domains (e.g., malicious scripts on the web) are rejected with HTTP 403.
- Same-origin, localhost, and RFC 1918 private network origins (`192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`) are authorized.

---

## 6. Field Operations & Session Folder Layout

The executable maintains an isolated folder layout relative to its location:

```
tmit-directory/
├── tmit.exe                  # Single release binary
├── tmit.toml                 # Commented configuration file (auto-generated)
├── README.txt                # Quick start instructions
├── data/
│   ├── tmit.db               # SQLite database (downsampled telemetry pyramids)
│   ├── tmit.db-wal           # SQLite Write-Ahead Log
│   └── tmit.db-shm           # SQLite shared-memory index
├── sessions/
│   ├── session_20261016_143000_a1b2c3d4.bin   # Flight 1 raw byte log
│   └── session_20261016_161500_e5f6g7h8.bin   # Flight 2 raw byte log
└── logs/
    ├── tmit_20261016_142955.log               # Rotating operational log
    └── tmit_20261016_161450.log
```

### Key Operational Guarantees:
1. **Zero Data Loss on Abrupt Disconnect**:
   - The raw binary logger bypasses SQLite and streams bytes directly to disk with periodic flushing.
   - The SQLite database operates in `WAL` mode with `synchronous = NORMAL`, providing ACID crash durability.
2. **Graceful Shutdown**:
   - Clicking **Quit** in the UI or pressing `Ctrl+C` sends a shutdown signal that:
     1. Closes the serial receiver and flushes the in-memory write buffer.
     2. Finalizes the raw `.bin` file header and closes the file descriptor.
     3. Checkpoints and syncs the SQLite WAL journal to the main database file.
     4. Disconnects connected clients with code 1001 (Going Away).
3. **Rotating Operational Logs**:
   - Daily and size-based rotation prevents disk exhaustion during extended ground tests.
4. **Low Disk Space Warning**:
   - The daemon queries filesystem statistics via `statvfs` on startup and in the background.
   - If free disk space drops below **1000 MB**, an amber/red warning is raised in the UI header and self-check page.

---

## 7. Code Signing & Antivirus / SmartScreen Mitigations

Because internal aerospace and student rocketry software is typically distributed without an expensive Extended Validation (EV) code signing certificate, Windows Defender SmartScreen and third-party antivirus software may flag the executable.

### SmartScreen Mitigation Checklist:
1. **Windows SmartScreen Prompt**:
   - Message: *"Windows protected your PC. Microsoft Defender SmartScreen prevented an unrecognized app from starting."*
   - **Resolution**:
     - Click the subtle **"More info"** hyperlink.
     - Click the **"Run anyway"** button that appears.
2. **Browser Download Warning ("Untrusted Download")**:
   - If downloading `tmit.exe` from GitHub Releases in Edge or Chrome:
   - Click the three dots `...` next to the download -> Select **Keep** -> Click **Show more** -> **Keep anyway**.
3. **Zip Packaging Mitigation**:
   - Distribute the Windows release packaged inside a **`.zip` archive** (`tmit-v0.1.0-windows-x86_64.zip`).
   - Windows does not inspect executables inside zip archives until extracted, preventing preemptive quarantine during download.
4. **Static C Runtime (`+crt-static`)**:
   - The binary is built with `RUSTFLAGS="-C target-feature=+crt-static"`.
   - It statically links `msvcrt.lib` / `libcmt.lib`, eliminating all dependencies on external DLLs such as `VCRUNTIME140.dll` or `MSVCP140.dll`.
5. **Self-Check Smoke Test (`--headless --check`)**:
   - Verification of binary integrity can be run locally before the field:
     ```cmd
     tmit.exe --version
     tmit.exe --headless --check
     ```
   - Must output: `SMOKE TEST PASSED: v0.1.0 (Health: OK, Embedded UI: Verified)`.
