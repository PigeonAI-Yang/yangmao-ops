import io
# manifest back to three-part 0.3.29 — CTO assigns final number after merge
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\manifest.json'
t=io.open(p,encoding='utf-8').read()
assert t.count('"version": "0.3.29.1"')==1
t=t.replace('"version": "0.3.29.1"','"version": "0.3.29"')
io.open(p,'w',encoding='utf-8',newline='').write(t)

# align the comment block with actual stop policy
p2=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\x-list-transport.js'
t=io.open(p2,encoding='utf-8').read()
old='''      // 收尾判定:回执被服务端真实记账(非幂等重放)的单已确认,同单
      // 没有继续办理的必要——除账号级停点留证外一概按归属核验关闭。
      // capture 结案沿用 0.3.24.4 已验证原件的判定与关闭原语(逐字);
      // 其他已确认终态(失败、非账号级停点)走台账归属关闭,不保留。
      // 回执未确认的(记账请求失败/异常)结果未知,保留等人工,
      // 不视为可丢弃。账号级停点(登录/挑战/账号不符/主文档拒绝)是
      // 取证现场,同样保留——它们是唯一有实际后续用途的未结页。'''
new='''      // 收尾判定:回执被服务端真实记账(非幂等重放)的单已确认,同单
      // 没有继续办理的必要——capture/failed 按归属核验关闭;停点单
      // (登录/挑战/账号不符/限流/拒绝)是取证现场,沿用已验证矩阵
      // 保留。capture 结案沿用 0.3.24.4 已验证原件的判定与关闭原语
      // (逐字)。回执未确认的(记账请求失败/异常)结果未知,保留等
      // 人工,不视为可丢弃。'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p2,'w',encoding='utf-8',newline='').write(t)
print('manifest + comments aligned')
