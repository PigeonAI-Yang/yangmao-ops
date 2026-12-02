import io
p=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia\extension_jobs.rs'
t=io.open(p,encoding='utf-8').read()
old='urrent["fingerprint"]!=p["fingerprint"])){\n                let state=if hold.is_some()'
new='urrent["fingerprint"]!=p["fingerprint"]){\n                let state=if hold.is_some()'
assert t.count(old)==1, t.count(old)
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
import hashlib
b=io.open(p,'rb').read()
print('fixed SHA256:',hashlib.sha256(b).hexdigest().upper())
print('len:',len(b))
t2=io.open(p,encoding='utf-8').read()
print('paren balance:',t2.count('(')-t2.count(')'),'brace:',t2.count('{')-t2.count('}'))
# compare against src copy
src=io.open(r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\source\src\extension_jobs.rs','rb').read()
print('matches CTO merged copy:',b==src)
