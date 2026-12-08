import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
lines=io.open(p,encoding='utf-8').read().splitlines()
print('=== 270-350 public media reading ===')
for i in range(269,350): print(f'{i+1}: {lines[i]}')
print()
print('=== directCall + claim payload 14-48 ===')
for i in range(13,48): print(f'{i+1}: {lines[i]}')
