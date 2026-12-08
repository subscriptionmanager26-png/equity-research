#!/usr/bin/env bash
# Offline test: the installer updates when it can and never fails when it cannot.
set -euo pipefail

SCRIPT="$(cd "$(dirname "$0")" && pwd)/install-price-database.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export PRICES_DATA_DIR="$T/installed" PRICES_BASE_URL="file://$T/release" PRICES_RETRY_SECONDS=0 PRICES_MAX_AGE_DAYS=1000000

publish() { # content date
  mkdir -p "$T/release"
  printf '%s' "$1" | gzip -c > "$T/release/db.sqlite.gz"
  python3 -c 'import hashlib,json,sys; print(json.dumps({"sha256":hashlib.sha256(sys.argv[1].encode()).hexdigest(),"file":"db.sqlite.gz","latest_trade_date":sys.argv[2]}))' "$1" "$2" > "$T/release/manifest.json"
}
expect() { # label status-prefix content
  bash "$SCRIPT" >/dev/null 2>&1 || { echo "FAIL $1: non-zero exit"; exit 1; }
  grep -q "^$2" "$PRICES_DATA_DIR/PRICES_DB_STATUS" || { echo "FAIL $1: $(cat "$PRICES_DATA_DIR/PRICES_DB_STATUS")"; exit 1; }
  local got=""
  [[ -f "$PRICES_DATA_DIR/nifty-total-market-2y.sqlite" ]] && got="$(cat "$PRICES_DATA_DIR/nifty-total-market-2y.sqlite")"
  [[ "$got" == "$3" ]] || { echo "FAIL $1: database holds '$got', wanted '$3'"; exit 1; }
  echo "ok $1"
}

expect "nothing published yet" UNAVAILABLE ""
publish one 2026-01-01
expect "first install" OK one
expect "already current" OK one
publish two 2026-01-02
expect "new release" OK two
publish three 2026-01-03
printf 'other' | gzip -c > "$T/release/db.sqlite.gz"
expect "checksum mismatch keeps old copy" STALE two
printf 'junk' > "$T/release/db.sqlite.gz"
expect "damaged download keeps old copy" STALE two
publish old 2020-01-01
PRICES_MAX_AGE_DAYS=6 expect "old data is flagged" STALE old
publish two 2026-01-02
expect "recovers" OK two
rm -rf "$T/release"
expect "host unreachable keeps old copy" STALE two
