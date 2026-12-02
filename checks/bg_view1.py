import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
lines=io.open(p,encoding='utf-8').read().splitlines()
# inspect the inspect() media/upload phases and execute() — print 89-260 first
for i in range(88,270):
    print(f'{i+1}: {lines[i]}')
