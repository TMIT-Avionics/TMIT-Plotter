#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# TMIT Single-Binary Build & Package Script
# Builds Next.js static export into out/, then embeds into release binary.
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "=== [1/4] Checking Node.js and Rust environments ==="
node --version
cargo --version

cd "${ROOT_DIR}"

echo "=== [2/4] Building Next.js Static Export to out/ ==="
npm run build

if [ ! -f "out/index.html" ]; then
    echo "ERROR: out/index.html missing after export build!" >&2
    exit 1
fi

echo "=== [3/4] Building Cargo Release Binary (with embedded UI) ==="
cd "${ROOT_DIR}/daemon"
cargo build --release --bin daemon

VERSION=$(cargo metadata --no-deps --format-version 1 | grep -o '"version":"[^"]*"' | head -n 1 | cut -d'"' -f4)
echo "Stamped Version: ${VERSION}"

TARGET_EXE="${ROOT_DIR}/daemon/target/release/daemon"
if [ -f "${ROOT_DIR}/daemon/target/release/daemon.exe" ]; then
    TARGET_EXE="${ROOT_DIR}/daemon/target/release/daemon.exe"
fi

echo "=== [4/4] Running Field Readiness Smoke Test ==="
"${TARGET_EXE}" --version
"${TARGET_EXE}" --headless --check

echo "=============================================================================="
echo "SUCCESS: Single binary built and smoke-tested successfully!"
echo "Binary location: ${TARGET_EXE}"
echo "=============================================================================="
