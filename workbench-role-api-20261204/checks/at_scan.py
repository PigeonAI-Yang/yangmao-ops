import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension\article-transport.js',encoding='utf-8').read()
lines=t.splitlines()
print('article-transport lines:',len(lines))
# find window/tab lifecycle
import re
for i,l in enumerate(lines):
    if re.search(r'windows\.create|tabs\.create|tabs\.remove|tabs\.update|windowId|workTab|ownedTab',l):
        print(f'{i+1}: {l.strip()[:140]}')
