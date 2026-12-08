#!/usr/bin/env bash
# Install the latest published Nifty Total Market price database.
#
# This must never fail an environment build. If anything goes wrong the previous copy is
# kept, the problem is written to PRICES_DB_STATUS, and the script exits 0.
set -uo pipefail

DATA_DIR="${PRICES_DATA_DIR:-$HOME/.local/share/equity-research/prices}"
BASE_URL="${PRICES_BASE_URL:-https://github.com/subscriptionmanager26-png/equity-research/releases/download/prices-latest}"
DB_FILE="$DATA_DIR/nifty-total-market-2y.sqlite"
PATH_FILE="$DATA_DIR/PRICES_DB_PATH"
STATUS_FILE="$DATA_DIR/PRICES_DB_STATUS"
INSTALLED_MANIFEST="$DATA_DIR/manifest.json"

mkdir -p "$DATA_DIR" || exit 0
TMP="$(mktemp -d "$DATA_DIR/.download.XXXXXX")" || exit 0
trap 'rm -rf "$TMP"' EXIT

field() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2],""))' "$1" "$2" 2>/dev/null; }
sha() { python3 -c 'import hashlib,sys; h=hashlib.sha256(); f=open(sys.argv[1],"rb"); [h.update(c) for c in iter(lambda: f.read(1<<20), b"")]; print(h.hexdigest())' "$1" 2>/dev/null; }
fetch() { curl -fsSL --retry 3 --retry-delay 5 --connect-timeout 20 --max-time 600 -o "$2" "$1"; }

status() {
  printf '%s\n' "$1" > "$STATUS_FILE"
  echo "[prices-db] $1"
}

keep_previous() {
  if [[ -f "$DB_FILE" ]]; then
    printf '%s\n' "$DB_FILE" > "$PATH_FILE"
    status "STALE: $1. Using the previous copy, prices up to $(field "$INSTALLED_MANIFEST" latest_trade_date)."
  else
    rm -f "$PATH_FILE"
    status "UNAVAILABLE: $1. There is no local price database."
  fi
  exit 0
}

# One retry covers reading the manifest while a new release is being uploaded.
for attempt in 1 2; do
  fetch "$BASE_URL/manifest.json" "$TMP/manifest.json" || keep_previous "could not download the manifest"
  EXPECTED="$(field "$TMP/manifest.json" sha256)"
  FILE="$(field "$TMP/manifest.json" file)"
  LATEST="$(field "$TMP/manifest.json" latest_trade_date)"
  [[ -n "$EXPECTED" && -n "$FILE" ]] || keep_previous "the manifest is not readable"

  if [[ -f "$DB_FILE" && "$(sha "$DB_FILE")" == "$EXPECTED" ]]; then
    break
  fi

  PROBLEM=""
  if ! fetch "$BASE_URL/$FILE" "$TMP/db.gz"; then
    PROBLEM="could not download the database"
  elif ! gunzip -c "$TMP/db.gz" > "$TMP/db.sqlite"; then
    PROBLEM="the downloaded file is damaged"
  elif [[ "$(sha "$TMP/db.sqlite")" != "$EXPECTED" ]]; then
    PROBLEM="the download does not match the published checksum"
  else
    mv -f "$TMP/db.sqlite" "$DB_FILE" || keep_previous "could not save the database"
    break
  fi
  [[ $attempt -eq 2 ]] && keep_previous "$PROBLEM"
  sleep "${PRICES_RETRY_SECONDS:-20}"
done

cp "$TMP/manifest.json" "$INSTALLED_MANIFEST"
printf '%s\n' "$DB_FILE" > "$PATH_FILE"
# A good download can still be old if the daily publisher has stopped.
AGE="$(python3 -c 'import datetime,sys; print((datetime.date.today()-datetime.date.fromisoformat(sys.argv[1])).days)' "$LATEST" 2>/dev/null)"
if [[ -z "$AGE" || "$AGE" -gt "${PRICES_MAX_AGE_DAYS:-6}" ]]; then
  status "STALE: no newer prices have been published. Prices up to $LATEST."
else
  status "OK: prices up to $LATEST."
fi
