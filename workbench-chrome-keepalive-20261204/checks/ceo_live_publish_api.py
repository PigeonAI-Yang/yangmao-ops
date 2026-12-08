import json
import urllib.request

urls = {
    "jobs": "http://127.0.0.1:8774/api/browser-extension/jobs",
    "work36": "http://127.0.0.1:8774/api/days/2026-11-30/role-work/36",
    "work37": "http://127.0.0.1:8774/api/days/2026-11-30/role-work/37",
    "work38": "http://127.0.0.1:8774/api/days/2026-11-30/role-work/38",
}

for name, url in urls.items():
    print(f"\n## {name}")
    try:
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            raw = resp.read().decode("utf-8", "replace")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            print(raw[:4000])
            continue
        if name == "jobs":
            print(json.dumps({
                "channel_enabled": data.get("channel_enabled"),
                "extension_protocol": data.get("extension_protocol"),
                "grantable_count": len(data.get("grantable") or []),
                "grantable": [
                    {
                        "task": x.get("task"),
                        "revision": x.get("revision"),
                        "already_granted": x.get("already_granted"),
                        "has_media": x.get("has_media"),
                        "schedule_authorization": x.get("schedule_authorization"),
                    }
                    for x in (data.get("grantable") or [])
                ],
                "jobs": [
                    {
                        "id": x.get("id"),
                        "task": x.get("task"),
                        "state": x.get("state"),
                        "due_at": x.get("due_at"),
                        "claimed_at": x.get("claimed_at"),
                        "intent_at": x.get("intent_at"),
                        "receipt": json.dumps(x.get("receipt"), ensure_ascii=False)[:350],
                    }
                    for x in (data.get("jobs") or [])[-12:]
                ],
            }, ensure_ascii=False, indent=2))
        else:
            print(json.dumps(data, ensure_ascii=False, indent=2)[:5000])
    except Exception as e:
        print("ERR", repr(e))
