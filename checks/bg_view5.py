import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
lines=io.open(p,encoding='utf-8').read().splitlines()
print('=== composer phase 350-522 ===')
for i in range(349,522): print(f'{i+1}: {lines[i]}')
