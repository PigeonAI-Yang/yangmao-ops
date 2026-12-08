import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js',encoding='utf-8').read()
# raw snippets for anchoring: imgs line in matchesPost, images line in composer, upload phase, ready block, return of composer, act phase
for probe in ('const imgs=inRow','const images=attachments','if(phase==="upload"){','const ready=proof','return {account,accountBinding','if(phase==="act"){','media_verified:expectsImage','const portrait=img=>{'):
    i=t.find(probe)
    print('PROBE',probe,'at',i)
    print(repr(t[max(0,i-30):i+260]))
    print()
