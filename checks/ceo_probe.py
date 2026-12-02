import json, urllib.request, datetime
r = urllib.request.urlopen('http://127.0.0.1:8774/api/browser-extension/jobs', timeout=5)
data = json.loads(r.read())
print('now:', datetime.datetime.now().strftime('%H:%M:%S'))
print('jobs:')
for j in data.get('jobs', []):
    print(' ', j['id'], j['task'], j['purpose'], j['state'], 'intent:', j.get('intent_at'))
print('grantable:')
for g in data.get('grantable', []):
    auth = g.get('schedule_authorization') or {}
    print(' ', g['task'], g['title'][:24], 'granted:', g['already_granted'], 'elapsed:', g['target_elapsed_unqueued'], 'auth:', auth.get('state'), auth.get('target_at'))
