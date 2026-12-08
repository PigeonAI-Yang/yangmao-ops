import io
doc='''# 业务标签生命周期候选 0.3.29.1 —— 契约与验收说明

状态:独立候选,未装载,未动正式目录与实例。基线:现役 0.3.29
(background.js 7B3F7DAFA29635180F47B42BCE9B7EAD6E8ADCB6A63DFFACC6650FB49B69F4A6),
集成 0.3.24.4 已验证原件(closeFinishedWorkTab 与采集结案判定,逐字沿用)。

## 覆盖的业务线

- 短帖发布与只读对账(background.js execute)
- X 六名单采集(x-list-transport.js)
- 不在范围:growth-chrome.js(增长,原负责人 Sol 持有)、relationship-follow.js
  (Sol 关注线)、article-transport.js(现役 0.3.29 的 importScripts 并未加载它,
  不是已上线业务;接线后按同一台账模式接入即可,模式已就绪)。

## 机制

### 1. 结案关闭(沿用 0.3.24.4 已验证原件)
- 回执被服务端真实记账(非幂等重放)才触发关闭。
- closeFinishedWorkTab 六重核验:标签 ID、窗口、非隐身、当前 URL、
  无在途导航、文档级 location 一致。任何不符返回 false → 保留路径。
- 采集结案判定逐字沿用:file + source_sha256 + stop_scope 非 account +
  非访问停点,四者齐备才关;部分原件已安全落库同样可关(名单 readback
  第 17 项)。

### 2. 保留与理由
成功结案关闭;其余结局(未提交、未知、停点、中断、结案关闭核验不过)
一律保留原标签,理由落台账(short_not_submitted / short_unknown /
short_access_stop / interrupted_before_finish / list_capture / list_stop /
list_failed / list_interrupted)。保留前先登记最终停留 URL——这是对账
复用与审计归属的共同前提。预填单(prepare_only)的标签归类
continuation(留给用户续用),与 evidence(失败现场)分开,处置时不会误关。

### 3. 同单复用
只读对账按「单号 + 原帖永久链」在台账查找:归属核验通过即复用,
不再开同一功能页;登记漂移(用户导航走、换文档、换窗口)的自动解除
登记交还用户,正常新开。重复对账第一轮中断留下的原帖页就是第二轮的
入口,不再每轮新开一页。

### 4. 归属核验与引用保护(台账核心 tab-ledger.js)
- 只登记扩展自己打开/登记接管的标签;用户手动开的页面永远不在台账里。
- 关闭前逐项核验:ID、窗口、隐身、URL、在途导航、文档级位置。
  核验不过即解除登记(漂移=交还用户),绝不碰。
- 在办引用计数(use/release):有活跃引用的标签任何路径都关不掉。
- 关闭失败可追踪:错误写进台账(close_error),标签原样保留。
- 引用计数在 worker 内存;worker 重启即清零,彼时动作上下文也不存在,
  台账保留记录原样可见,由审计处置——重启不是关闭的理由。

### 5. 积存标签审计与处置入口(工作台消息契约)
从工作台页(127.0.0.1:8774 任意路径,frameId 0,非隐身)chrome.tabs.sendMessage:
- {type:"tab-ledger",op:"audit"} → {audited_at,rows:[{tab_id,lane,key,url,
  retention,reason,opened_at,close_error,live_state,active_references}]}
  逐条归属核验结果:registered_present / tab_gone / url_drifted /
  document_changed / window_changed / incognito / navigation_in_flight。
- {type:"tab-ledger",op:"dispose",tab_id,action:"close"} → 归属核验关闭,
  空窗自动带上;{...action:"release"} → 解除登记交还用户,不动页面。
- {type:"tab-ledger",op:"sweep"} → 只清掉标签已消失的登记。

已积存标签的归属说明:台账从本候选装载起登记;装载前遗留的旧标签
没有登记,审计看不到它们,也不会被任何路径关闭(结构性安全)。
逐个人工处置旧标签就是普通的手动关闭,不需要扩展代劳。

## 离线决策验证(tab-ledger-readback.json,10/10 通过)
桩 Chrome API 隔离验证:结案关闭、漂移不关且解除、在途导航不关、
活跃引用阻止关闭、同单复用命中、异单/漂移不复用、关闭失败可追踪、
清扫只清消失登记、处置 close 带空窗/release 交还、同 URL 不同文档不关。

## 文件散列
- background.js 09809EA9A8296A4FC8E073F9177E49D73344EB08C64AAC868FA934B48D7D103B
- x-list-transport.js 166E5083EF39B3100168DC4D373423DDC864122B4285DD8DD67309D82CC0D91A
- tab-ledger.js(新增) 1A22F7C4D2AEBD943E5453E7CD1699206061C564282349871C15DB590BFC0DF3
- manifest.json(version 0.3.29.1) 0772E786196C4568908BB18F5E2F218744D78F00B3CAF513A7E8886A87CF5E15

## 合版注意
多图候选(browser-extension-shortmedia/)在 execute() 的 confirmed 尾部有
自己的分支,与本候选的结案关闭块位置重叠;两者结构相容(本候选把
return finish 拆为 booked=await finish + 关闭 + return booked),
合并时多图的 confirmed 分支替换 finish 参数即可,无逻辑冲突。
'''
io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\TAB-LIFECYCLE.md','w',encoding='utf-8').write(doc)
print('doc written')
