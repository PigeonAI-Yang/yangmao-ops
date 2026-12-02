import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\TAB-LIFECYCLE.md'
t=io.open(p,encoding='utf-8').read()

old='''### 2. 保留与理由
reuse(预填续用)路径的正原帖页沿用 0.3.24.4 已验证语义保持打开
(short reused draft remains open — closed 0):它出自用户可见的预填
草稿,台账不登记、不追踪、不关闭。'''
new='''### 2. 保留与关闭的分界(验收修订后)
只有有实际后续用途的页才保留:
- 落了提交意图的(unknown,含 access_stop 有意图)——对账凭证,
  办结(对账确认或结案关闭)时收回;
- 预填续用(prepare_only)——continuation,留给用户的草稿页;
- 采集停点单(登录/挑战/账号不符/限流/拒绝)——取证现场,
  沿用已验证矩阵保留。
其余一概关闭:无意图的未提交、意图前的停点与中断、已确认终态的
failed——它们没有继续办理或取证用途,保留只会重新堆积。关闭一律
走归属核验(六重一致),核验不过即解除登记交还用户,绝不冒领。
reuse(预填续用)路径的正原帖页沿用 0.3.24.4 已验证语义保持打开
(short reused draft remains open — closed 0):它出自用户可见的预填
草稿,台账不登记、不追踪、不关闭。

归属地址的来源纪律(验收修订):台账地址只来自业务导航的逐步登记
——新开标签登记 about:blank,导航首页、撰写层就位、我们导航到原帖,
每一步由业务动作本身证明;绝不拿标签当前任意位置覆盖归属。操作者
中途导航走的页面核验不过,解除登记,那是用户的页面。'''
assert t.count(old)==1
t=t.replace(old,new)

t=t.replace('- background.js 269752BE04905C4A50B8CD292065C819820DC487CBD01A3F7A76F56ECF149646',
            '- background.js 4EB673C8F0355502FB1DDF2BA467345DD9C8C319885D7B34FF847A47F10B4C9D')
t=t.replace('- x-list-transport.js 166E5083EF39B3100168DC4D373423DDC864122B4285DD8DD67309D82CC0D91A',
            '- x-list-transport.js 343FA596252162D6E8D1A1CC9403AD61D462FEDBDC6582BA55EEC853DD032D1B')
t=t.replace('- tab-ledger.js(新增) 1A22F7C4D2AEBD943E5453E7CD1699206061C564282349871C15DB590BFC0DF3',
            '- tab-ledger.js(新增) 03C79C274FB0BAEB9C2B36EA905157A33FA77BD51A463989D6748C53650A9BB6')
t=t.replace('- manifest.json(version 0.3.29.1) 0772E786196C4568908BB18F5E2F218744D78F00B3CAF513A7E8886A87CF5E15',
            '- manifest.json(三段式 0.3.29,定号归 CTO 合版) 5A9BD78D673FBA22951888BF8AC3A0DC2B960D64AB25DD87D96D997D11F02CCB')
t=t.replace('离线决策验证(tab-ledger-readback.json,10/10 通过)','离线决策验证(tab-ledger-readback.json,13/13 通过)')
t=t.replace('桩 Chrome API 隔离验证:结案关闭、漂移不关且解除、在途导航不关、\n活跃引用阻止关闭、同单复用命中、异单/漂移不复用、关闭失败可追踪、\n清扫只清消失登记、处置 close 带空窗/release 交还、同 URL 不同文档不关。',
            '桩 Chrome API 隔离验证:结案关闭、漂移不关且解除、在途导航不关、\n活跃引用阻止关闭、同单复用命中、异单/漂移不复用、关闭失败可追踪、\n清扫只清消失登记、处置 close 带空窗/release 交还、同 URL 不同文档不关、\n无继续用途终态归属关闭、关闭路径漂移解除不冒领、幂等重登记保归属。')
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('doc updated')
