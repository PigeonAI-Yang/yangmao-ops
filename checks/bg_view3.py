import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
lines=io.open(p,encoding='utf-8').read().splitlines()
for i in range(879,1028):
    print(f'{i+1}: {lines[i]}')
