import io,hashlib
def h(p): return hashlib.sha256(io.open(p,'rb').read()).hexdigest().upper()
pre=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia'
src=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\source\src'
for n in ('extension_jobs.rs','manual_x.rs'):
    print(n,'pre :',h(pre+'\\\\'+n))
    print(n,'src :',h(src+'\\\\'+n))
    a=io.open(pre+'\\\\'+n,'rb').read(); b=io.open(src+'\\\\'+n,'rb').read()
    print('  identical:',a==b,' len diff:',len(a)-len(b))
