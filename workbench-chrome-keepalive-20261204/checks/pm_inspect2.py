import io,hashlib
base=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia'
# intent junction lines 560-576
lines=io.open(base+r'\extension_jobs.rs',encoding='utf-8').read().splitlines()
print('=== intent junction 560-576 ===')
for i in range(559,576): print(f'{i+1}: {lines[i]}')
ml=io.open(base+r'\manual_x.rs',encoding='utf-8').read().splitlines()
print('total manual_x lines:',len(ml))
# find the freeze branch region
for i,l in enumerate(ml):
    if 'short_package' in l or 'media' in l and 'href' in l:
        pass
# locate the authorize_schedule freeze area by searching for short_package(
idx=[i for i,l in enumerate(ml) if 'short_package' in l]
print('short_package occurrences at lines:',[i+1 for i in idx])
for j in idx:
    a=max(0,j-14); b=min(len(ml),j+14)
    print(f'=== manual_x around line {j+1} ===')
    for i in range(a,b): print(f'{i+1}: {ml[i]}')
# hashes
for name in ('extension_jobs.rs','manual_x.rs'):
    h=hashlib.sha256(io.open(base+'\\\\'+name,'rb').read()).hexdigest().upper()
    print(name,'SHA256',h)
