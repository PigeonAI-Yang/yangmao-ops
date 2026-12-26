"""Save the selected Beijing day's aggregate entry counts for the local dashboard."""
import json
import subprocess
import sys
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TZ = timezone(timedelta(hours=8))
START = datetime.fromisoformat("2026-11-22T21:59:27+08:00")
SPLIT_START = datetime.fromisoformat("2026-11-22T22:38:43+08:00")
now = datetime.now(TZ)
day = date.fromisoformat(sys.argv[1])
if not START.date() <= day <= now.date():
    sys.exit("The date is outside the measured period.")
query = f"SELECT channel,entries FROM entry_channels WHERE day='{day.isoformat()}'"
raw = subprocess.check_output([
    "node", "node_modules/wrangler/bin/wrangler.js", "d1", "execute", "yangmao",
    "--remote", "--json", "--command", query
], cwd=ROOT, encoding="utf-8")
result, = json.loads(raw)
if not result["success"]:
    sys.exit("Channel query failed.")
counts = dict.fromkeys(("x", "bilibili", "google", "direct", "other"), 0)
if day >= SPLIT_START.date() and now >= SPLIT_START:
    counts.update(dict.fromkeys(("zhihu", "v2ex", "youtube"), 0))
for row in result["results"]:
    counts[row["channel"]] = row["entries"]
midnight = datetime.combine(day, time.min, TZ)
payload = {"date": str(day), "from": max(midnight, START).isoformat(),
           "until": min(now, midnight + timedelta(days=1)).isoformat(timespec="seconds"),
           "counts": counts}
if day == SPLIT_START.date() and now >= SPLIT_START:
    payload["splitFrom"] = SPLIT_START.isoformat()
path = ROOT / "docs/operations/runs" / str(day) / "entry-channels.json"
path.parent.mkdir(exist_ok=True, parents=True)
tmp = path.with_suffix(".tmp")
tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
tmp.replace(path)
print(json.dumps(payload))
