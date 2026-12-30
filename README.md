# TMIT Ground Station & Flight Telemetry Plotter

Real-time rocket telemetry ground station, playback console, and post-flight analysis suite developed for the **thrustMIT Avionics Team**.

The system pairs a **Next.js + TypeScript** visualization frontend (uPlot charts, MapLibre GL + Deck.gl trajectory maps, Three.js attitude rendering) with a **Rust (`axum` / `tokio` / `rusqlite`) daemon** that embeds the static frontend via `rust-embed` into a single cross-platform executable.

---

## Architecture

- **Frontend (`app/`):** Static-exported Next.js 16 application (`output: 'export'` -> `out/`) supporting live telemetry (`FLIGHT`), motor test stand (`MOTOR`), CSV/database replay (`ANALYZE`), and dual-GNSS tracking (`GPS`).
- **Daemon (`daemon/`):** Single-binary Rust backend handling USB/serial radio ingestion, raw `.bin` flight logging, SQLite WAL downsampled pyramid storage, kinematic state tracking, LAN WebSocket broadcasting, and embedded static asset serving.
- **Configuration (`tmit.toml`):** Runtime settings for server port/binding, serial defaults, logging, and telemetry calibration.
- **Documentation (`docs/`):**
  - [Deployment, Hotspot & Field Operations](docs/deployment-and-hotspot.md)
  - [Pre-Launch Field Checklist](docs/field-checklist.md)
  - [Telemetry Contract](docs/contract.md) and [Field Dictionary](docs/field-dictionary.md)
  - [Tracking & Kinematics Design](docs/tracking-design.md)

---

## Project Structure

```text
tmit-plotter-2025-26/
├── app/                # Next.js frontend (UI modes, sources, hooks, utils)
├── daemon/             # Rust ground-station daemon (Axum, SQLite, serial, tracker)
├── docs/               # Operational guides, telemetry schema, and design specs
├── fixtures/           # Sample binary/CSV flight fixtures and reference oracles
├── public/             # Static assets, worker bundles, and offline map tiles
├── scripts/            # Build, dependency patching, and verification scripts
├── arduino_test/       # Hardware bench-test sketches
├── download_tiles.py   # Offline raster map tile downloader
├── tmit.toml           # Default daemon configuration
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
npm run verify:patches
npm run typecheck
npm run lint
npm test
npm run build
```

> Note: `npm install` runs `scripts/patch-luma.js` via `postinstall` to apply WebGL/MapLibre compatibility guards and sync `public/maplibre-gl-worker.mjs`.

### 2. Rust Daemon Development

Build the frontend static export first (required by `rust-embed` unless `out/` already exists), then run the daemon:

```bash
npm run build
cd daemon
cargo run --bin daemon
```

### 3. Single-Binary Field Release Build

Builds `out/`, compiles the release `daemon` binary with embedded UI assets, and runs `--version` and `--headless --check`:

```bash
./scripts/build_release.sh
```

---

## Offline Map Tiles

To cache raster map tiles locally under `public/tiles/` for launch-site operation without internet access:

```bash
python3 download_tiles.py
```

---

## License

MIT License. See repository metadata for details.
