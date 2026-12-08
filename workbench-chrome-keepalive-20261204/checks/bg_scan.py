import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
t=io.open(p,encoding='utf-8').read()
lines=t.splitlines()
print('total lines:',len(lines))
# structural scan: functions, importScripts, media/upload/composer related anchors
import re
for i,l in enumerate(lines):
    if re.match(r'^(async )?function |^const \w+ ?= ?(async )?[\(\w]',l) or 'importScripts' in l:
        print(f'{i+1}: {l.strip()[:130]}')
