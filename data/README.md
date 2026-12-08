# Nifty Total Market price database

About two years of NSE bhavcopy for the Nifty Total Market, back-adjusted for corporate actions (not dividends).

The `daily-price-db` workflow builds it every weekday evening (IST) with `pipeline/build_price_db.py`, publishes it to the `prices-latest` GitHub release, then starts a Cursor environment build so new agents have it. It publishes nothing if the checks in the builder fail.

## Installed path

```
$HOME/.local/share/equity-research/prices/nifty-total-market-2y.sqlite
```

`scripts/install-price-database.sh` also writes, next to it:

- `PRICES_DB_PATH`: the database path
- `PRICES_DB_STATUS`: `OK`, `STALE` or `UNAVAILABLE`, with the newest price date when known
- `manifest.json`: build time, newest trade date and checksum

The installer never fails an environment build. It keeps the previous copy when a new one cannot be installed.

## Tables

- `eod_adjusted` — corporate-action adjusted closes (preferred for returns/screens)
- `eod_raw` — raw NSE bhavcopy closes
- `ca_cache` — corporate-action payloads per symbol
- `symbol_metrics` — per-symbol summary metrics
- `build_meta` — build timestamps and adjustment notes

## Rebuild by hand

Run the `daily-price-db` workflow from the Actions tab.

## Cursor snapshot secrets

The workflow needs the repository secrets `CURSOR_API_KEY` and `CURSOR_ENVIRONMENT_ID`. Without them it still publishes prices and logs a warning.
