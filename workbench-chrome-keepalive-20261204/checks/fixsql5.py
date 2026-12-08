import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-copy-check.py'
s=io.open(p,encoding='utf-8').read()
s=s.replace("stderr=open(r'J:\\PigeonYang\\yangmao-ops\\checks\\ordered-serve-err.log','wb')",
    "stderr=open(r'J:\\PigeonYang\\yangmao-ops\\checks\\ordered-serve-err.log','wb'))")
io.open(p,'w',encoding='utf-8').write(s)
# quick syntax check
import py_compile
py_compile.compile(p,doraise=True)
print('syntax ok')
