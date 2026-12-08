import io
doc = """# 短帖回读修复候选 —— 契约与验收说明

状态:独立增量,基线现役 0.3.35 background.js SHA256 前缀 25AC765D
(0.3.36 仅变关注文件与 manifest,本基线不受影响),候选树
browser-extension-tabs/ 已重拷为现役全量后单点打入本增量,
生命周期修订已被 CTO 合入现役,不在本候选差异内。未装载,未动正式。

## 样本与根因(正式回执 + CTO 实核反例对照)

- #6 Qoder:public 相位 original_link_unconfirmed,permalink 已知,
  正文两个行中裸域名 docs.qoder.cn/.com/events/hungerg-free。
- #8 Raycast:先 profile_post_not_verified,人工一次只读核对后携
  permalink 2127369389976793373,收敛 public/original_link_unconfirmed。
  CTO 实核:末锚可见名 raycast.com/blog/black-fri(截断到词中间),
  href=t.co/rjcAruily6,审定目标 raycast.com/blog/black-friday-2026。
  裁示:截断显示不能充当完整目标。
- #9 Dreamina:同型,刷新主页后原帖实存(2127380258089578742,实发
  20:32),同样收敛 original_link_unconfirmed;可见短标签
  dreamina.capcut.com/resource/dream + FAQ 卡片 + 来源,三者同指
  t.co/COeWCZHLHj。
- 主页快照陈旧证据:刷新前 #9 与早已 confirmed 的 #10 同时不在,
  刷新后同显——扫描找不到候选不等于未发出,原 unknown 落账与人工
  对账路径行为正确,不改为自动重刷(设计问题已随报告上报)。

## 根因定位(代码与证据对照)

1. linkTarget 可见标签路径结构性地读不到裸域名:装饰性省略号不剥、
   无 scheme 不进 webUrl,两个独立硬失败叠加。
2. 主页候选扫描用 innerText 精确相等,截断省略号使任何含截断链接的
   帖子永远不等;折叠前缀是独立分支进不去。#8/#9 扫描找不到候选的
   一部分原因在此(另一部分就是快照陈旧,非代码缺陷)。

## 移植来源(逐字)

正文语义重建与比对逐字移植已验证旧系统
pyaireader/scripts/x_executor_firefox.py 的 permalink_snapshot +
rendered_text_matches 与 x_executor_publish.py 的 normalize。
scheme 语义修补:裸标签锚边界用 \"bare\" 哨兵展开为通用可选 scheme 组,
收敛 X 剥 scheme 展示与 typed 裸域名两种渲染,非锚文本边界不放松。

## 改动清单(inspect/execute 内部,接口不变)

1. linkTarget:装饰省略号剥除(仅 aria-hidden 且恰为「…」的末尾单子元素)
   + 裸域名补 https:// 进原精确核验;标签必须逐字等于放行原文链接,
   截断或相似度一律拒绝。
2. semanticBodyParts/semanticBodyMatches:上述移植实现。
3. 主页扫描:innerText 精确命中照旧;否则按隐藏 span 全文重建做
   全空白剥离比对。折叠、时间窗、三轮一致、唯一性原样保留。
4. 行级诊断:扫描逐行标记失败点(author/time/text_missing/body/
   match_exact/match_semantic/match_clipped)随回执上交。
5. 唯一候选落账:有一致候选但轮次不足时 candidate_url +
   candidate_consistent_reads + scan 随 unknown 回执落账供人工只读核对;
   候选绝不作 permalink 使用,不导航、不补发;hint_observed 如实记录。

## 离线验证(readback-semantics-readback.json,12/12 通过)

真实函数源码抽取 eval + 假 DOM:裸域名截断/未截断命中、正文/链接
篡改不符、schemed 剥 scheme 命中、换路径不符、空白差异容忍、状态
链接标签异常不确认、提及锚直流通;CTO #8 反例三则——截断到词中间
绝不匹配、带可见省略号的截断同样不匹配、同一视觉截断但 DOM 含
隐藏全文则匹配(证明的是 DOM 全文,不是可见截断)。
另以正式 #6/#8/#9 真实正文过 approvedLinks + 标签核验链路,全中。

## DOM 观察缺口(三单原帖标签均留存,只读核,交 CTO)

决定裸域名链接目标核验能否成立的唯一未知:X 当前渲染的锚/卡片 DOM
细节,AX 树不含 aria-hidden 节点,必须 outerHTML 级观察。请在任一
留存原帖标签(#9 最全,带卡片)只读执行:
1. tweetText 内 t.co 锚的 outerHTML:是否含隐藏 span 全文?有无
   data-expanded-url / title?省略号是 aria-hidden 元素还是可见文本?
2. 卡片 card.wrapper 的 outerHTML:展示的域名/标题文本是什么,目标
   URL 是否以任何形式(属性/文本/aria-label)出现;卡片与行内锚
   共享同一 t.co 是否可在此层证实。
3. 页面内任何脚本/数据节点是否携带 expanded_url 实体数据。
根据答案的处置分支已在报告中列明,候选当前按「隐藏全文存在」的
已验证形态实现,无隐藏全文时全部保守不确认——绝不误认。

## 已知边界

- 卡片证据链(行内锚与卡片同 t.co 的互证、卡片展示域名作为平台
  解析证据)是否纳入核验标准,属证据标准决策,候选未实现,待裁。
- 快照陈旧导致扫描假阴性:现状落 unknown + 人工对账是设计内正确
  行为;是否加「扫描全空且时间线头帖早于意图时允许一次原地刷新
  重扫」属设计决策,已上报,候选未实现。
- hint 相位未捕获 permalink 的原因无证据定论,扫描是设计内退路。
"""
io.open(r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\READBACK-FIX.md", "w", encoding="utf-8", newline="\n").write(doc)
print("doc written", len(doc))
