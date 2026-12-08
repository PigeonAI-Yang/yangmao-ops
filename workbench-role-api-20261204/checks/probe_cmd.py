import os
import json, urllib.request, sqlite3, io
from datetime import datetime, timezone

def post(url, payload, token=None, host=None):
    headers={"Content-Type":"application/json","Origin":"http://127.0.0.1:9998"}
    if token: headers["X-YM-Extension-Pairing"]=token
    if host: headers["Host"]=host
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

TOKEN=os.environ['YANGMAO_TEST_INVALID_PAIRING_TOKEN']
BASE="http://127.0.0.1:9998"
# control: does command work without custom Host header?
st, res = post(BASE+"/api/article-transport", {"action":"command","run_action":"read_legacy_draft",
    "day":"2026-11-28","task":8,"actor":"统筹",
    "command":{"step":"check_legacy_readback","operation":"x"}}, TOKEN)
print("command probe without Host override:", st, json.dumps(res, ensure_ascii=False)[:160])
