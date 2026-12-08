import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js',encoding='utf-8').read()
i=t.find('const collectOrderedTiles')
print('--- collectOrderedTiles ---')
print(t[i:i+1700])
i2=t.find('const orderedTiles=expected.orderedSha')
print('--- ready/act region ---')
print(t[i2:i2+1900])
