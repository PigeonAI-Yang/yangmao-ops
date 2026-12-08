import json, urllib.request
r = urllib.request.urlopen('http://127.0.0.1:8774/api/workbench-host', timeout=8)
d = json.loads(r.read())
print('host:', d['state'], 'pid', d['service_pid'])
