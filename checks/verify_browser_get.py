import sqlite3, json, urllib.request

print("=== A. 启动迁移:副本派发表应已补 task 列 ===")
db = sqlite3.connect("target/article-line-3d2f0f28-candidate/verify/formal-copy.sqlite3")
cols = [r[0] for r in db.execute("SELECT name FROM pragma_table_info('article_transport_runs')")]
print("cols:", cols)
assert "task" in cols, "migration failed"
print("迁移已生效(正式库 5 列 -> 副本 6 列)")
print("登记表:", [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='article_public_readback_requests'")])
db.close()

print()
print("=== B. 原 GET /browser(22:34 报错的路径) ===")
req = urllib.request.Request("http://127.0.0.1:9999/api/days/2026-11-28/role-work/8/browser")
try:
    with urllib.request.urlopen(req, timeout=8) as resp:
        body = json.loads(resp.read())
    print("HTTP 200,GET 不再报错")
    wb = body.get("article_workbench", {})
    print("phase:", wb.get("phase"))
    print("carrier:", wb.get("carrier"))
    print("editor:", wb.get("editor"))
    lr = wb.get("legacy_resume") or {}
    print("legacy_resume.state:", lr.get("state"))
    print("legacy_resume.operation:", (lr.get("operation") or "")[:16])
    print("legacy_resume.recovery:", "有" if lr.get("recovery") else "无")
    t = wb.get("transport") or {}
    print("transport.capability:", t.get("capability"))
    print("transport.channel_enabled:", t.get("channel_enabled"))
    print("transport.online:", t.get("online"))
    print("transport.runs:", t.get("runs"))
    print("transport.public_readback_request_supported:", t.get("public_readback_request_supported"))
    print("transport.public_readback_request:", t.get("public_readback_request"))
except urllib.error.HTTPError as e:
    print("HTTP", e.code, e.read().decode()[:400])
except Exception as e:
    print("ERR:", e)
