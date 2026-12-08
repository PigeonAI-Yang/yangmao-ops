import requests, json
r = requests.post('http://127.0.0.1:8899/api/days/2026-12-01/role-work/118/x-thread', json={"action":"plan_reconcile","actor":"发布","release_id":2,"index":1}, timeout=10)
print(r.status_code, r.text[:300])
