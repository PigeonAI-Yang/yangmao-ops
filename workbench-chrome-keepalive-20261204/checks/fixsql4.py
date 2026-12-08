import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-copy-check.py'
s=io.open(p,encoding='utf-8').read()
s=s.replace("stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)",
    "stdout=open(r'J:\\PigeonYang\\yangmao-ops\\checks\\ordered-serve-out.log','wb'),stderr=open(r'J:\\PigeonYang\\yangmao-ops\\checks\\ordered-serve-err.log','wb')")
io.open(p,'w',encoding='utf-8').write(s)
print('patched4')
