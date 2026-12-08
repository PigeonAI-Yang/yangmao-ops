import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js',encoding='utf-8').read()
lines=t.splitlines()
print('total lines:',len(lines))
# brace/paren balance rough check
print('brace balance:',t.count('{')-t.count('}'),'paren:',t.count('(')-t.count(')'))
# dump the ordered flow regions
i=t.find('let orderedState=null,orderedVerdict=null')
print('--- ordered flow worker ---')
print(t[i:i+2600])
