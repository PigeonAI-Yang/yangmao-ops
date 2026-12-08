import json, urllib.request
r = urllib.request.urlopen('http://127.0.0.1:8774/api/browser-extension/jobs', timeout=5)
data = json.loads(r.read())
print('== terminal ==')
for j in data.get('terminal', [])[:6]:
    rec = json.dumps(j.get('receipt'), ensure_ascii=False)[:400] if j.get('receipt') else None
    print(' job', j['id'], 'task', j['task'], j['purpose'], j['state'], 'intent:', j.get('intent_at'))
    print('   receipt:', rec)
print('== in-flight ==')
for j in data.get('jobs', []):
    rec = json.dumps(j.get('receipt'), ensure_ascii=False)[:300] if j.get('receipt') else None
    print(' job', j['id'], 'task', j['task'], j['purpose'], j['state'], 'claimed:', j.get('claimed_at'), 'intent:', j.get('intent_at'))
    if rec: print('   receipt:', rec)
