#!/usr/bin/env python3
"""Build the Nifty Total Market price database and its manifest.

Ported from momentum-screen-builder `engine/daily_pipeline.py`. Starts from the previously
published database when --seed is given, otherwise backfills two years. Writes
<out>/nifty-total-market-2y.sqlite.gz and <out>/manifest.json only if the checks pass.

    python3 pipeline/build_price_db.py --out dist [--seed previous.sqlite.gz]
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import shutil
import sqlite3
import sys
from datetime import UTC, date, datetime
from pathlib import Path

from engine import adjusted_db as db
from engine.metrics_store import compute_universe_metrics
from engine.universe import fetch_index_symbols

INDEX = "is_nifty_total_market"
YEARS = 2.0
NAME = "nifty-total-market-2y.sqlite"
TABLES = ["eod_raw", "eod_adjusted", "ca_cache", "symbol_metrics", "build_meta"]


def check(conn: sqlite3.Connection, universe: int, ca: dict, today: date) -> list[str]:
    """Reasons not to publish. An empty list means the database is good."""
    one = lambda q, *a: conn.execute(q, a).fetchone()[0]
    problems: list[str] = []
    latest = one("SELECT MAX(trade_date) FROM eod_adjusted")
    if not latest:
        return ["eod_adjusted is empty"]
    age = (today - date.fromisoformat(latest)).days
    if age > 6:
        problems.append(f"newest price is {latest}, {age} days old")
    on_latest = one("SELECT COUNT(*) FROM eod_adjusted WHERE trade_date = ?", latest)
    if on_latest < universe * 0.95:
        problems.append(f"only {on_latest}/{universe} symbols have a price on {latest}")
    days = one("SELECT COUNT(DISTINCT trade_date) FROM eod_adjusted")
    if days < 440:
        problems.append(f"only {days} trading days of history")
    metrics = one("SELECT COUNT(*) FROM symbol_metrics")
    if metrics < universe * 0.9:
        problems.append(f"only {metrics}/{universe} symbols have metrics")
    if ca["errors"] > universe * 0.02:
        problems.append(f"corporate actions failed for {ca['errors']}/{universe} symbols")
    cached = one("SELECT COUNT(*) FROM ca_cache")
    if cached < universe * 0.98:
        problems.append(f"corporate actions known for only {cached}/{universe} symbols")
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--seed", type=Path, help="previously published .sqlite.gz")
    args = parser.parse_args()

    db.DATA_DIR.mkdir(parents=True, exist_ok=True)
    if args.seed:
        with gzip.open(args.seed, "rb") as src, open(db.DB_PATH, "wb") as dst:
            shutil.copyfileobj(src, dst)

    symbols = fetch_index_symbols(INDEX)
    if len(symbols) < 700:
        print(f"index list looks wrong: {len(symbols)} symbols", file=sys.stderr)
        return 1
    print(f"universe: {len(symbols)} symbols", flush=True)

    db._conn().close()
    if db.latest_raw_date() is None:
        print("no history yet: backfilling two years", flush=True)
        raw = db.sync_raw_bhavcopy(symbols, lookback_trading_days=int(YEARS * 261) + 5)
    else:
        raw = db.sync_incremental_raw(symbols)
    print(f"prices: {raw}", flush=True)

    ca = db.refresh_corporate_actions(symbols)
    print(f"corporate actions: {ca}", flush=True)
    db.build_adjusted_universe(symbols)
    db.trim_history(years=YEARS)

    conn = db._conn()
    # symbol_metrics is replaced per symbol, so drop names that left the index.
    conn.execute("DELETE FROM symbol_metrics")
    compute_universe_metrics(conn, symbols)
    marks = ",".join("?" for _ in symbols)
    for table in ("eod_raw", "eod_adjusted", "ca_cache"):
        conn.execute(f"DELETE FROM {table} WHERE symbol NOT IN ({marks})", symbols)
    conn.commit()

    problems = check(conn, len(symbols), ca, date.today())
    latest = conn.execute("SELECT MAX(trade_date) FROM eod_adjusted").fetchone()[0]
    conn.execute("VACUUM")
    conn.close()
    if problems:
        print("NOT publishing:\n  " + "\n  ".join(problems), file=sys.stderr)
        return 1

    args.out.mkdir(parents=True, exist_ok=True)
    gz = args.out / f"{NAME}.gz"
    with open(db.DB_PATH, "rb") as src, gzip.open(gz, "wb") as dst:
        shutil.copyfileobj(src, dst)
    with open(db.DB_PATH, "rb") as f:
        sha = hashlib.file_digest(f, "sha256").hexdigest()
    manifest = {
        "version": 1,
        "universe": INDEX,
        "built_at": datetime.now(UTC).isoformat(),
        "latest_trade_date": latest,
        "sha256": sha,
        "size_bytes": db.DB_PATH.stat().st_size,
        "gzip_size_bytes": gz.stat().st_size,
        "file": gz.name,
        "tables": TABLES,
    }
    (args.out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"built {gz} (prices to {latest})", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
