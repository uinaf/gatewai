#!/usr/bin/env bash
# Rebuild the embedded model catalog: upstream's current models plus our overlay.
set -euo pipefail

cd "$(dirname "$0")/.."
upstream=$(mktemp -d)
trap 'rm -rf "$upstream"' EXIT
git clone --quiet --depth=1 https://github.com/router-for-me/models.git "$upstream"
node catalog/apply-overlay.mjs --upstream "$upstream" --overlay catalog/overlay --out internal/registry/models
