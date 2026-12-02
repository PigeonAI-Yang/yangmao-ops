import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-copy-check.py'
s=io.open(p,encoding='utf-8').read()
# published_at must be at finish time (a post cannot precede its submit intent);
# using script-start `now` tripped the correct server guard in the first run.
s=s.replace("def iso(dt): return dt.strftime('%Y-%m-%dT%H:%M:%S+00:00')",
    "def iso(dt): return dt.strftime('%Y-%m-%dT%H:%M:%S+00:00')\ndef isonow(): return iso(datetime.datetime.now(datetime.timezone.utc))")
s=s.replace("'permalink':permalink,'published_at':iso(now)}","'permalink':permalink,'published_at':isonow()}")
s=s.replace("'permalink':permalink_u,'published_at':iso(now)}","'permalink':permalink_u,'published_at':isonow()}")
s=s.replace("'permalink':permalink_p,'published_at':iso(now)}","'permalink':permalink_p,'published_at':isonow()}")
io.open(p,'w',encoding='utf-8').write(s)
import py_compile; py_compile.compile(p,doraise=True)
print('patched7, published_at occurrences of isonow:',s.count('isonow()'))
