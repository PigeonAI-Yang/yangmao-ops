import json, urllib.request, time, datetime
time.sleep(37*60)
print('probe at', datetime.datetime.now().strftime('%H:%M:%S'))
try:
    r = urllib.request.urlopen('http://127.0.0.1:8774/api/days/2026-11-30/morning-w1', timeout=10)
    d = json.loads(r.read())
    print(json.dumps(d, ensure_ascii=False)[:1500])
except Exception as e:
    print('ERR', e)
