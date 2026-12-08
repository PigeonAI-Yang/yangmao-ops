import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
for jid in (24, 26, 23, 15):
    r = db.execute("SELECT receipt FROM browser_extension_jobs WHERE id=?", (jid,)).fetchone()
    j = json.loads(r[0])
    print(f'=== job {jid} receipt keys ===')
    print(list(j.keys()))
    if j.get('scan'):
        print('scan:', json.dumps(j['scan'], ensure_ascii=False)[:600])
    for k in ('candidate_url','candidate_consistent_reads','reason','stage','hint_observed','tab_observation','detail','narrow_stops'):
        if j.get(k) is not None:
            v = j[k]
            print(f'{k}:', json.dumps(v, ensure_ascii=False)[:400])
    print()
db.close()
