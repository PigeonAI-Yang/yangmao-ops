import json, urllib.request
r = urllib.request.urlopen('http://127.0.0.1:8774/api/browser-extension/jobs?terminal_after=99', timeout=5)
data = json.loads(r.read())
for j in data.get('terminal', []):
    if j['id'] == 3:
        print(json.dumps(j, ensure_ascii=False, indent=1)[:2600])
