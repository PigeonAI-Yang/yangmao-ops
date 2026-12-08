import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
lines=io.open(p,encoding='utf-8').read().splitlines()
for i,l in enumerate(lines):
    if any(k in l for k in ('media','Media','image','Image','upload','Upload','photo','Photo','tile','attachment','Attachment','blob','pbs.twimg','DataTransfer','input[type','fileInput','twimg')):
        print(f'{i+1}: {l.strip()[:150]}')
