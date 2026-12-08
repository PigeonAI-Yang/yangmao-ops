import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js',encoding='utf-8').read()
import re
for m in re.finditer(r'(?:YangmaoListTransport|YangmaoArticleTransport)\.create\([^)]*\)',t):
    print(m.group(0)[:300])
    print()
# also check importScripts mentions of article-transport
i=t.find('importScripts')
print(t[i:i+260])
for line in t.splitlines():
    if 'articleTransport' in line or 'article-transport' in line:
        print('LINE:',line[:160])
