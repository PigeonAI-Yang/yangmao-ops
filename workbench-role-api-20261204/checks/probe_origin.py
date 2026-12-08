import os
import json, urllib.request

def post(payload, origin=True, token=True):
    headers={"Content-Type":"application/json"}
    if origin: headers["Origin"]="http://127.0.0.1:9998"
    if token: headers["X-YM-Extension-Pairing"]=os.environ['YANGMAO_TEST_INVALID_PAIRING_TOKEN']
    req = urllib.request.Request("http://127.0.0.1:9998/api/article-transport",
        data=json.dumps(payload).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

for origin in (True, False):
    st, res = post({"action":"command","run_action":"read_legacy_draft",
        "day":"2026-11-28","task":8,"actor":"统筹",
        "command":{"step":"check_legacy_readback","operation":"x"}}, origin=origin)
    print("origin=%s:" % origin, st, json.dumps(res, ensure_ascii=False)[:150])
st, res = post({"action":"next","engine":"chrome","capability":"article-transport-v1","version":"0.3.46","legacy_readback":True})
print("next control:", st, "job:", bool(res.get("job")))
