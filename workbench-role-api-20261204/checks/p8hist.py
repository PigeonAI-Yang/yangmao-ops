import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
rows = db.execute("SELECT operation, action, attempt, result FROM article_transport_runs WHERE result LIKE '%refused%'").fetchall()
print('=== transport runs with refused ===')
for op, act, att, res in rows:
    try:
        j = json.loads(res)
        print(act, att, repr(j.get('reason') or j.get('stop')))
    except Exception:
        print(act, att, res[:120])
print()
rows = db.execute("SELECT id, receipt FROM browser_extension_jobs WHERE receipt LIKE '%refused%' OR receipt LIKE '%409%'").fetchall()
print('=== short jobs with refused/409 (reason keys) ===')
for jid, res in rows[:15]:
    try:
        j = json.loads(res)
        print('job', jid, repr(str(j.get('reason'))[:160]))
    except Exception:
        print('job', jid, res[:120])
db.close()
