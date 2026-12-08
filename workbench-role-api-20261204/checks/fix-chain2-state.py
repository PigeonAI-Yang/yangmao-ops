import os
import requests
TOKEN = os.environ['YANGMAO_TEST_PAIRING_TOKEN']
r = requests.post('http://127.0.0.1:8899/api/x-thread-transport', json={
  "action":"report","operation":"x-thread:2:1","run_action":"thread_observe","task":118,
  "attempt":4,"result":{"status":"not_completed","reason":"wrong_account"}},
  headers={'Content-Type':'application/json','X-YM-Extension-Pairing':TOKEN}, timeout=10)
print('finish attempt4:', r.status_code, r.text[:120])
r = requests.post('http://127.0.0.1:8899/api/days/2026-12-01/role-work/118/x-thread', json={"action":"plan_reconcile","actor":"发布","release_id":2,"index":1}, timeout=10)
print('re-plan:', r.status_code, r.text[:200])
