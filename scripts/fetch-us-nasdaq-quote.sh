#!/usr/bin/env bash
# Fetch end-of-day OHLCV for a US stock from the Nasdaq Data Link API (listing exchange).
# Skill: financial-analysis — use for US quote/valuation context; SEC EDGAR for fundamentals.
set -euo pipefail

TICKER="${1:-}"
FROM="${2:-}"
TO="${3:-}"

if [[ -z "$TICKER" || -z "$FROM" || -z "$TO" ]]; then
  echo "Usage: $0 TICKER YYYY-MM-DD YYYY-MM-DD" >&2
  echo "Example: $0 NVDA 2026-11-01 2026-12-05" >&2
  exit 1
fi

UA="${SEC_USER_AGENT:-equity-research relay@cursor.com}"
URL="https://api.nasdaq.com/api/quote/${TICKER}/historical?assetclass=stocks&limit=9999&fromdate=${FROM}&todate=${TO}"

curl -fsSL -H "User-Agent: ${UA}" -H "Accept: application/json" "$URL" \
  | python3 -c "
import json, sys
raw = json.load(sys.stdin)
rows = raw.get('data', {}).get('tradesTable', {}).get('rows') or []
if not rows:
    print('No rows returned', file=sys.stderr)
    sys.exit(2)
print('date,open,high,low,close,volume')
for r in rows:
    print(','.join([
        r.get('date',''),
        r.get('open','').replace(',',''),
        r.get('high','').replace(',',''),
        r.get('low','').replace(',',''),
        r.get('close','').replace(',',''),
        r.get('volume','').replace(',',''),
    ]))
"