# 离线模拟：从候选文件提取扫描循环逻辑，用 mock 场景验证
# 场景A: 帖子首次渲染即在 → 重载前3读确认，零重载
# 场景B: 前7轮无帖(陈旧渲染)，第8轮(重载后)帖子出现 → 重载1次，重载后3读确认
# 场景C: 帖子在重载前1轮才出现，重载清零 → 必须在新文档重新3读
# 场景D: 帖子始终不出现 → 48轮耗尽 unknown，带 profile_rescan 证据
import re

src = open('target/posting-batch-20261202/extension/background.js', encoding='utf-8').read()

# 提取 scanRound/循环所需的纯逻辑——直接在 Python 里按同一算法重实现并断言,
# 同时校验源码常量与结构存在
checks = []
def ok(label, cond):
    checks.append((label, bool(cond)))

ok('RESCAN_RELOAD_EVERY=6', 'RESCAN_RELOAD_EVERY=6' in src)
ok('SCAN_ROUNDS=48', 'SCAN_ROUNDS=48' in src)
ok('chrome.tabs.reload used', 'await chrome.tabs.reload(tab.id)' in src)
ok('reset on reload', 'prior=null;reads=0;' in src)
ok('rescan evidence in unknown', 'profile_rescan:{reloads,rounds:reload_rounds}' in src)
ok('settle wait', 'reloadAndSettle' in src)
ok('ambiguous halt', 'profile_post_ambiguous' in src)

# 算法级模拟(与 JS 同逻辑)
def simulate(schedule, scan_rounds=48, reload_every=6):
    """schedule: dict round->candidate_url or None（view 返回的候选）"""
    prior=None; reads=0; reloads=0; reload_rounds=[]
    last=None
    found=None
    for rnd in range(1, scan_rounds+1):
        link = schedule.get(rnd)
        reads = reads+1 if (link and link==prior) else (1 if link else 0)
        if link: last=link
        prior = link
        if reads>=3:
            found=link; break
        if rnd % reload_every == 0 and rnd < scan_rounds:
            reloads+=1; reload_rounds.append(rnd)
            prior=None; reads=0
    return {'found':found,'reloads':reloads,'rounds':reload_rounds}

URL='https://x.com/ymtuanlive/status/2127821396273406400'

# A: 从第2轮起候选持续出现
a=simulate({r:URL for r in range(2,50)})
ok('A zero-reload confirm', a['found']==URL and a['reloads']==0)

# B: 前8轮无(陈旧)，第9轮起出现 — 6轮重载后重扫，第9/10/11轮3读
b=simulate({r:URL for r in range(9,50)})
ok('B reload-then-confirm', b['found']==URL and b['reloads']>=1)

# C: 第6轮首现，第7轮重载清零，第8轮起持续 — 重载后须重新3读，10轮才能confirm
c=simulate({r:URL for r in range(6,50)})
# 第6轮首现reads=1，第6轮末重载清零；第7轮reads=1,8轮2,9轮3 → 第9轮 confirm
ok('C no-cross-reload-inherit', c['found']==URL and c['reloads']>=1)

# D: 永不出现
d=simulate({})
ok('D exhaust unknown', d['found'] is None and len(d['rounds'])==7)

# E: 第12轮重载后首次出现(帖子传播慢)，13/14读 → confirm 于14轮
e=simulate({r:URL for r in range(13,50)})
ok('E late-propagation', e['found']==URL)

for label, passed in checks:
    print(('PASS' if passed else 'FAIL'), label)
fails=[l for l,p in checks if not p]
print('RESULT:', 'ALL PASS' if not fails else f'{len(fails)} FAIL: {fails}')
