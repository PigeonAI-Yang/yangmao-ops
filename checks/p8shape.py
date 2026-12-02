import json, urllib.request, urllib.error
req = urllib.request.Request('http://127.0.0.1:8774/api/article-transport',
    data=json.dumps({'action':'next','engine':'chrome','version':'0.3.68','capability':'article-transport-v1'}).encode(),
    headers={'Content-Type':'application/json'}, method='POST')
try:
    r = urllib.request.urlopen(req, timeout=10)
    print('OK', r.status, r.read()[:300])
except urllib.error.HTTPError as e:
    body = e.read()
    print('HTTP', e.code)
    print('headers content-type:', e.headers.get('content-type'))
    print('body repr:', repr(body[:400]))
except Exception as e:
    print('ERR', type(e).__name__, e)
