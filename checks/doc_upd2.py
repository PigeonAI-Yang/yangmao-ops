import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\TAB-LIFECYCLE.md'
t=io.open(p,encoding='utf-8').read()
t=t.replace('- background.js 09809EA9A8296A4FC8E073F9177E49D73344EB08C64AAC868FA934B48D7D103B',
            '- background.js 269752BE04905C4A50B8CD292065C819820DC487CBD01A3F7A76F56ECF149646')
old='### 2. 保留与理由'
new='''### 2. 保留与理由
reuse(预填续用)路径的正原帖页沿用 0.3.24.4 已验证语义保持打开
(short reused draft remains open — closed 0):它出自用户可见的预填
草稿,台账不登记、不追踪、不关闭。'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('doc updated')
