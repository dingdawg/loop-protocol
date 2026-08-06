#!/usr/bin/env bash
set -euo pipefail
STAGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; ROOT_DIR="$(cd "$STAGE_DIR/../.." && pwd)"
PACK_LIST="$(cd "$ROOT_DIR" && npm pack --dry-run --ignore-scripts 2>&1)"; printf '%s\n' "$PACK_LIST" | grep -q 'icm/010-public-contract/contract.json'
if rg -n -i --glob '!verify.sh' '(/home/|sk_(live|test)_|pk_(live|test)_|whsec_|api\.dingdawg\.com|DINGDAWG_API_KEY=|keyword.?weight|score.?threshold)' "$ROOT_DIR/icm"; then echo "FAIL: prohibited implementation disclosure" >&2; exit 1; fi
echo "PASS: packaged loop ICM contract is present and boundary scan is clean"
