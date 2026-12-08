src = open(r'J:\PigeonYang\yangmao-ops\browser-extension\background.js', encoding='utf-8').read()
i = src.find('async function composerRead')
seg_start = src.find('const normalized', i)
seg_end = src.find('\n', seg_start)
print('before:', repr(src[seg_start:seg_end]))
fixed = 'const normalized=s=>s.replace(/[\\u00a0\\u202f]/g," ").replace(/\\u200b/g,"").replace(/\\n+$/,"");'
src = src[:seg_start] + fixed + src[seg_end:]
open(r'J:\PigeonYang\yangmao-ops\browser-extension\background.js','w',encoding='utf-8').write(src)
src2 = open(r'J:\PigeonYang\yangmao-ops\browser-extension\background.js', encoding='utf-8').read()
j = src2.find('async function composerRead')
k = src2.find('const normalized', j)
print('after:', repr(src2[k:k+110]))
