# TMIT Ground Station & Flight Telemetry Plotter

Real-time rocket telemetry ground station, playback console, and post-flight analysis suite developed for the **thrustMIT Avionics Team**.

The system pairs a **Next.js 16 + TypeScript** visualization frontend (uPlot charts, MapLibre GL + Deck.gl trajectory maps, Three.js attitude rendering) with a **Rust (`axum` / `tokio` / `rusqlite`) daemon** that embeds the static frontend via `rust-embed` into a single cross-platform executable.

---

## What's New (In Plain English)

If you are new to the repo or coming back after recent updates, here is what each new feature does and why it exists:

- **Automatic Web Mode vs. Daemon Mode:** The website now checks automatically whether the Rust background app (`daemon`) is running on your computer. On **Vercel** (cloud hosting), it switches to **`WEB MODE`** and hides hardware-only buttons so you never hit broken `404` errors — while still letting you view CSV logs, run simulations, and connect a USB radio in Chrome.
- **Built-in Versions & Desktop Releases Hub:** Click the version badge (`v0.1.0` or `WEB · v0.1.0`) in the header to see which version of the web UI and desktop daemon you are running. If they don't match, you get a warning. From the same window, teammates can download the right app for Windows, macOS, or Linux — or grab an older version if you ever need to roll back.
- **One Offline-Ready Map Stack:** We removed the old Leaflet map (which needed internet just to load marker icons) and unused packages. All maps now use MapLibre GL + Deck.gl so launches without cell signal work reliably and installs stay leaner.
- **Cleaner Layout & Jitter-Free Numbers:** Live flight values now use a fixed-width monospace font (`JetBrains Mono` with `tabular-nums`), so numbers don't wobble left and right while updating quickly. Icons and browser error messages are now consistent and OS-neutral, and panel dragging/resizing lives in its own clean helper (`useFlightWorkspaceLayout.ts`).
- **Smarter QR Codes & Safer LAN Sharing:** When running the desktop app at the launch site, it automatically ignores fake/virtual network adapters (like Docker, VPNs, or dead links) and picks your real Wi-Fi or Windows Mobile Hotspot IP first. The QR code displays the exact URL it encodes, scales cleanly on screen, warns clearly if the daemon isn't running, and hides the host operator password from read-only guest phones.
- **Single-Source Version Sync:** Both `package.json` and `daemon/Cargo.toml` must match before a GitHub Release can publish. Use `./scripts/bump_version.sh <X.Y.Z>` to update everything together in one step, and the daemon's `/health` endpoint reports the real built version instead of a hardcoded string.
- **Automatic Quality & Patch Checks (CI/CD):** Every pull request and push to `main` automatically runs TypeScript checks, ESLint, 723 parser/fixture tests, a Next.js build, Rust tests, and a daemon startup check. We also verify our WebGL/MapLibre compatibility patches (`verify:patches`) so a package update can never silently break 3D rendering.

---

## Architecture

- **Frontend (`app/`):** Static-exported Next.js 16 application (`output: 'export'` -> `out/`) supporting live telemetry (`FLIGHT`), motor test stand (`MOTOR`), CSV/database replay (`ANALYZE`), and dual-GNSS tracking (`GPS`).
- **Daemon (`daemon/`):** Single-binary Rust backend handling USB/serial radio ingestion, raw `.bin` flight logging, SQLite WAL downsampled pyramid storage, kinematic state tracking, LAN WebSocket broadcasting, QR/LAN discovery, and embedded static asset serving.
- **Configuration (`tmit.toml`):** Runtime settings for server port/binding (`public = true` for LAN access), serial defaults, storage paths, and telemetry calibration.
- **Documentation (`docs/`):**
  - [Deployment, Hotspot & Field Operations](docs/deployment-and-hotspot.md)
  - [Pre-Launch Field Checklist](docs/field-checklist.md)
  - [Telemetry Contract](docs/contract.md) and [Field Dictionary](docs/field-dictionary.md)
  - [Tracking & Kinematics Design](docs/tracking-design.md)

---

## Operating Modes & Hosting

The same frontend (`out/`) powers both the **cloud-hosted website** and the **standalone desktop executable**. The UI probes `/health` on load to switch automatically between **Web Mode** and **Daemon Mode**.

| Aspect | Vercel Website (`WEB MODE`) | Local Dev (`npm run dev`) | Desktop Binary (`tmit` / `tmit.exe`) |
| :--- | :--- | :--- | :--- |
| **Runtime** | Cloud static hosting (HTTPS) | `next dev` on `:3000` (optional daemon on `:3001`) | Embedded `out/` + Rust Axum server on `:3000` |
| **UI modes (`FLIGHT`, `MOTOR`, `ANALYZE`, `GPS`)** | Full | Full | Full |
| **Web Serial (`SERIAL`) & `RUN SIM`** | Full (Chromium HTTPS) | Full | Full |
| **Versions & Desktop Releases modal** | Full | Full | Full (with offline link fallback) |
| **QR / Host LAN URLs (`/api/network`)** | Binary only | Requires daemon on `:3001` | Built-in |
| **SQLite WAL history & raw `.bin` logging** | Binary only | Requires daemon on `:3001` | Built-in |
| **Multi-client live WS & self-check** | Binary only | Requires daemon on `:3001` | Built-in |
| **Offline launch-site operation** | No | No | Yes |

### Cross-Platform Release Binaries

`tmit.exe` is Windows-only; each desktop OS gets its own native single binary built by `.github/workflows/release.yml`:

| Platform | Binary | Archive |
| :--- | :--- | :--- |
| Windows (x86_64) | `tmit.exe` | `tmit-{VERSION}-windows-x86_64.zip` |
| macOS Apple Silicon (M1–M4) | `tmit` | `tmit-{VERSION}-macos-arm64.tar.gz` |
| macOS Intel (x86_64) | `tmit` | `tmit-{VERSION}-macos-x86_64.tar.gz` |
| Linux (x86_64) | `tmit` | `tmit-{VERSION}-linux-x86_64.tar.gz` |

Only the **host laptop** connected to the USB transceiver runs the executable. Teammates on any OS (Windows, macOS, Linux, iOS, Android) connect through their browser using the QR code or LAN URL.

---

## Telemetry Sources: `SERIAL` vs. `DAEMON (WS)`

| Feature | `SERIAL` (`LegacySerialSource`) | `DAEMON (WS)` (`DaemonSource`) |
| :--- | :--- | :--- |
| **Transport** | Browser Web Serial API (direct USB) | WebSocket (`/ws/live`) to Rust daemon |
| **Daemon required** | No (works on Vercel) | Yes |
| **Browser support** | Chromium only (Chrome, Edge, Brave) | Any browser (desktop & mobile) |
| **Logging & durability** | In-memory (manual CSV export) | Continuous raw `.bin` + SQLite WAL |
| **Multi-viewer fan-out** | Single tab only | Host + unlimited LAN viewers |
| **Tracking & gap detection** | Client-side parsing + custom packet config | Streaming parser, gap counters, `DirectTracker` ENU |
| **Reconnect** | Manual | Automatic exponential backoff (`100ms`–`5s`) |
| **Simulation & TX console** | Built-in (`RUN SIM` + commands) | Use `SERIAL` for simulation/TX |

---

## Project Structure

```text
tmit-plotter-2025-26/
├── .github/workflows/  # PR CI (ci.yml) and cross-platform release pipeline (release.yml)
├── app/                # Next.js frontend (UI modes, sources, hooks, modals, utils)
├── daemon/             # Rust ground-station daemon (Axum, SQLite, serial, tracker)
├── docs/               # Operational guides, telemetry schema, and design specs
├── fixtures/           # Sample binary/CSV flight fixtures and reference oracles
├── public/             # Static assets, worker bundles, and offline map tiles
├── scripts/            # Build, version bump, patch-luma, and verification scripts
├── arduino_test/       # Hardware bench-test sketches
├── download_tiles.py   # Offline raster map tile downloader
├── tmit.toml           # Default daemon configuration
├── vercel.json         # Vercel install/build configuration
└── package.json        # Frontend dependencies and build scripts
```

---

## Development Setup

### Prerequisites

- **Node.js 20+** and **npm**
- **Rust (stable)** and **Cargo** (on Linux, also `libudev-dev` and `pkg-config`)

### 1. Frontend Development

```bash
npm install --legacy-peer-deps
npm run dev
```

For verification, linting, and production static export:

```bash
npm run verify:patches   # Verifies @luma.gl/@deck.gl/@vis.gl/react-maplibre patches & MapLibre worker
npm run typecheck        # tsc --noEmit
npm run lint             # ESLint (flat config) on app/
npm test                 # Deterministic fixture oracle & parser stress tests (jiti)
npm run build            # Next.js static export to out/
```

> `npm install` runs `scripts/patch-luma.js` via `postinstall` to apply WebGL/MapLibre compatibility guards and sync `public/maplibre-gl-worker.mjs`. `npm run verify:patches` fails loudly if a dependency upgrade breaks any expected patch.

### 2. Rust Daemon Development

Build the frontend static export first (required by `rust-embed`), then run the daemon:

```bash
npm run build
cd daemon
cargo test
cargo run --bin daemon
```

To use daemon-backed features (QR/LAN URLs, self-check, SQLite) while running `next dev` on `:3000`, launch the daemon on `:3001` in a second terminal (`tmitFetch` falls back automatically from `:3000` to `:3001`):

```bash
./daemon/target/debug/daemon --headless --port 3001
```

### 3. Single-Binary Field Release Build

Builds `out/`, compiles the release `daemon` binary with embedded UI assets, and runs `--version` and `--headless --check`:

```bash
./scripts/build_release.sh
```

---

## QR Code & LAN Access

When running the Rust daemon with `public = true` in `tmit.toml`:

- **Interface filtering & priority:** `daemon/src/sys.rs` filters out loopback, link-local (`169.254.x.x`), CGNAT/Tailscale (`100.64.0.0/10`), and virtual/VPN/container adapters (`utun`, `tun`, `tap`, `wg`, `docker`, `br-`, `veth`, `vmnet`, `vboxnet`, `awdl`, `vEthernet`, `WSL`, etc.), prioritizing Windows Mobile Hotspot (`192.168.137.1`) and active RFC 1918 LAN interfaces.
- **QR rendering:** `/api/network` returns a clean `<svg>` (with `viewBox` and no XML prolog) rendered via an `<img>` data URI in the Wi-Fi / QR modal alongside the explicit `QR Target URL` and `Host LAN Access URLs`.
- **Guest token protection:** Unauthenticated remote clients hitting `/api/network` receive a redacted `auth_token: ""` (read-only access). Only localhost and authenticated remote operators (`X-TMIT-Token` / `Bearer`) see the host operator token.

---

## Versioning, Releases & CI/CD

### Version Management

- `next.config.mjs` injects `NEXT_PUBLIC_APP_VERSION` from `package.json`.
- `daemon/src/server.rs` exposes `env!("CARGO_PKG_VERSION")` from both `/health` and `/api/status`.
- The header displays the active version (and **`WEB · vX.Y.Z`** when no daemon is connected) and opens the **Versions & Desktop Releases** modal (`ReleasesModal.tsx`), which compares Web vs. Daemon versions, detects the user's OS download from GitHub Releases, and lists previous tags for rollback.

Bump `package.json`, `daemon/Cargo.toml`, and `daemon/Cargo.lock` together:

```bash
./scripts/bump_version.sh 0.2.0
git add package.json daemon/Cargo.toml daemon/Cargo.lock
git commit -m "chore(release): v0.2.0"
git tag v0.2.0
git push origin main --tags
```

### GitHub Actions Workflows

- **CI (`.github/workflows/ci.yml`):** Runs on pull requests and pushes to `main` with stale-run cancellation. Executes `verify:patches`, `typecheck`, `lint`, `test`, cached `next build`, Rust `clippy`, `cargo test`, `cargo build`, and `--headless --check`.
- **Release (`.github/workflows/release.yml`):** Runs on `v*` tags or manual `workflow_dispatch`. Enforces that the git tag, `package.json`, and `daemon/Cargo.toml` versions match, builds `out/` once as a shared artifact, compiles all 4 platform binaries with Cargo caching, generates `SHA256SUMS.txt`, and publishes the GitHub Release.

### Vercel Deployment

[vercel.json](vercel.json) configures `npm ci --legacy-peer-deps` and `npm run build` with `"framework": "nextjs"` (default `.next` directory so Vercel locates `routes-manifest.json` while serving the static export automatically). Do not override **Output Directory** to `out` in Vercel Project Settings.

---

## Offline Map Tiles

To cache raster map tiles locally under `public/tiles/` for launch-site operation without internet access:

```bash
python3 download_tiles.py
```

---

## Code Signing

Free code signing for Windows builds is provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

---

## License

MIT License. See [LICENSE](LICENSE) for details.
