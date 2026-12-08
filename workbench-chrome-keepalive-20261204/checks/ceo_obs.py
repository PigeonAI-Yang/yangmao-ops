import urllib.request, json
for url in [
  'http://127.0.0.1:8774/api/days/2026-11-29/role-work/16/browser/desktop-observations',
  'http://127.0.0.1:8774/api/days/2026-11-28/role-work/12/browser/desktop-observations',
]:
    try:
        r = urllib.request.urlopen(url, timeout=5)
        data = json.loads(r.read())
        print(url[-60:], '->', json.dumps(data, ensure_ascii=False)[:400])
    except Exception as e:
        print(url[-60:], '->', 'ERR', e)
