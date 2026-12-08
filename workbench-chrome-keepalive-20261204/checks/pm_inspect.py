import io
p=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia\extension_jobs.rs'
lines=io.open(p,encoding='utf-8').read().splitlines()
print('total lines:',len(lines))
# print regions of interest
regions=[(390,440,'next single-row query + grant area'),(480,500,'fingerprint check 1'),(538,560,'fingerprint check 2'),(570,600,'fingerprint check 3 / intent area'),(600,684,'finish confirmed tail')]
for a,b,label in regions:
    print('='*20,label,f'lines {a}-{b}')
    for i in range(a-1,min(b,len(lines))):
        print(f'{i+1}: {lines[i]}')
