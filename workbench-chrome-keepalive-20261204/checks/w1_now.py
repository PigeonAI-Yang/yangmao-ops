import json, urllib.request, datetime
print('probe at', datetime.datetime.now().strftime('%H:%M:%S'))
try:
    r = urllib.request.urlopen('http://127.0.0.1:8774/api/days/2026-11-30/morning-w1', timeout=10)
    d = json.loads(r.read())
    auto = d.get('automatic', {})
    print('state:', d.get('state'), 'exec_owner:', d.get('execution_owner'), 'auto_state:', auto.get('state'))
    print(json.dumps(d, ensure_ascii=False)[:1200])
except Exception as e:
    print('ERR', e)
