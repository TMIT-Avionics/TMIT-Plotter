#!/usr/bin/env bash
set -euo pipefail

# Bump frontend (package.json) and Rust daemon (daemon/Cargo.toml) versions together.
# Usage: ./scripts/bump_version.sh 0.2.0

if [ $# -ne 1 ]; then
  echo "Usage: $0 <X.Y.Z>" >&2
  exit 1
fi

VERSION="${1#v}"
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Error: invalid semver version '$VERSION' (expected X.Y.Z)" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

node -e "
const fs = require('fs');
const p = '${ROOT_DIR}/package.json';
const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
pkg.version = '${VERSION}';
fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n');
"

node -e "
const fs = require('fs');
const p = '${ROOT_DIR}/daemon/Cargo.toml';
const toml = fs.readFileSync(p, 'utf8');
const updated = toml.replace(/^version = \"[^\"]+\"/m, 'version = \"${VERSION}\"');
if (toml === updated) {
  console.error('Failed to update version in daemon/Cargo.toml');
  process.exit(1);
}
fs.writeFileSync(p, updated);
"

if command -v cargo >/dev/null 2>&1; then
  (cd "${ROOT_DIR}/daemon" && cargo check --quiet) || true
fi

echo "Updated package.json and daemon/Cargo.toml to ${VERSION}."
echo "Next steps:"
echo "  git add package.json daemon/Cargo.toml daemon/Cargo.lock"
echo "  git commit -m \"chore(release): v${VERSION}\""
echo "  git tag v${VERSION}"
echo "  git push origin main --tags"
