# 回读修复契约文档
content = @"
# 短帖回读修复候选 —— 契约与验收说明

状态:独立增量,与业务标签生命周期同一候选树 browser-extension-tabs/,
未装载,未动正式目录与实例。背景:正式 #6(Qoder,public 相位
original_link_unconfirmed)与 #8/#9(Raycast/Dreamina,published_profile
相位 profile_post_not_verified)三起回读失败。共同点是三篇正文都含
行中裸域名(经正式包核对:#6 两个 docs.qoder.cn/.com、#8 raycast.com/...、
#9 dreamina.capcut.com/...,均不在结尾,卡片吞链形态不成立)。

## 根因定位(代码与原记录对照)

1. linkTarget 可见标签路径结构性地读不到任何裸域名:X 把截断链接的
   完整 URL 放在隐藏 span 里,textContent 虽含全文但末尾带 aria-hidden
   装饰性省略号,精确 URL 解析必失败;即便剥掉省略号,裸域名标签没有
   scheme,webUrl 的 /^https?:\/\//i 门又把它全部挡掉。这是 #6 在 public
   相位 original_link_unconfirmed 的直接原因(若 X 未给 data-expanded-url)。
2. 主页候选扫描用 innerText 与 typed 正文精确相等——innerText 里含可见
   截断省略号,任何含被截断链接的帖子永远不等。折叠(显示更多)是另一条
   独立分支,非截断帖子没有折叠控制,前缀路径进不去。#8/#9 扫描因此
   永远找不到候选。旧系统同一代码形态(TIMELINE_POSTS_JS 同样用
   innerText)意味着这个错配在移植时从第一版就存在,不是近期回归。

## 移植来源(逐字)

正文语义重建与比对逐字移植已验证旧系统:
- pyaireader/scripts/x_executor_firefox.py 的 permalink_snapshot
  (约 432-470 行,隐藏 span 全文 + 装饰省略号剥除 + range 分节)与
  rendered_text_matches(约 415-420 行,scheme 可选 + re.fullmatch),
- x_executor_publish.py 的 normalize(''.join(text.split()),全空白剥离)。
此系统按该逻辑发过数百条含链接帖,渲染形态证据以它为准。

scheme 语义的必要修补:已验证逻辑假设 schemed typed 链接的隐藏全文
保留 scheme(scheme 组才能被可选消费)。X 展示剥 scheme 时标签无 scheme,
组不会出现,schemed 帖无法匹配。修补:裸标签锚边界用 \"bare\" 哨兵,
比对时展开为通用可选 scheme 组 (?:https?://)?——schemed 被剥 scheme 展示
与 typed 裸域名两种渲染收敛到同一语义;非锚文本边界不受影响,无放松。

## 改动清单(全部在 inspect/execute 内部,接口不变)

1. linkTarget:装饰省略号剥除(仅当末尾子是 aria-hidden 且恰为「…」的单
   元素)+裸域名补 https:// 进原精确核验。标签必须逐字等于某个放行原文
   链接,否则不予承认——截断或相似度一律拒绝。
2. semanticBodyParts/semanticBodyMatches:上述移植实现。
3. 主页候选扫描:innerText 精确命中照旧立即采用;否则按隐藏 span 全文
   重建做全空白剥离比对。折叠前缀路径、时间窗、三轮一致、唯一性全部
   原样保留。
4. 行级诊断:扫描逐行标记失败点(author/time/text_missing/body/
   match_exact/match_semantic/match_clipped),随回执上交,「时间/文本/
   折叠/链接核对何处失败」可分辨。
5. 唯一候选落账:有一致候选但轮次不足或末轮页面未证实时,
   candidate_url + candidate_consistent_reads + scan 随 unknown 回执落账,
   供人工只读核对;候选绝不当作 permalink 使用,不导航、不补发。
   hint 观察如实记录(hint_observed:false 表示 toast/URL 未捕获到
   permalink,扫描是设计内退路而非异常掩盖)。

## 离线验证(readback-semantics-readback.json,9/9 通过)

从候选文件抽取真实函数源码 eval + 假 DOM 复刻渲染结构:
裸域名截断/未截断命中、正文篡改不符、链接标签篡改不符、schemed
剥 scheme 命中、schemed 换路径不符、空白差异容忍(已验证 normalize
语义)、状态链接标签异常整体不确认、非自动链接锚(提及)直流通。
另以正式 #6/#8/#9 真实正文过 approvedLinks 正则 + 标签核验链路,
三个样本全部按预期 match=true。

## DOM 观察缺口(需现场核,交 CTO)

X 当前(2026-11-30)渲染是否仍在锚内嵌隐藏 span 全文 + 装饰省略号,
是已验证时代证据,离线不能确认。若现今渲染截断且不含隐藏全文,
扫描语义匹配失败——保守无候选(不落错误链接,不误报发出),但回读
依旧不通。具体观察项(只读,不点击):
- #9 保留的本人主页标签 1816571959:在那条 Dreamina 帖的
  [data-testid=\"tweetText\"] 里,(a) t.co 锚的 outerHTML 是否含隐藏
  span 全文与 aria-hidden 省略号;(b) 锚有无 data-expanded-url/title
  属性;(c) 该帖有无 show-more 控件。
- #6 permalink 页(若仍开着):permalink 页锚结构与时间线是否一致。
任何一项为否,需要把对应读取路径的处置告诉我再定。

## 已知边界

- hint 相位 #8/#9 为何没拿到 permalink(toast 未捕获/URL 未跳转)无证据
  定论,不在本次修复内;扫描是设计内退路,修复后覆盖该路径。
- 尾随 URL 被卡片吞掉的形态三个样本均不涉及,未做适配;遇到时按
  现有 link_card 证据链核,失败时保守不确认。
- 新字段 candidate_url/candidate_consistent_reads/scan/hint_observed
  仅随 unknown 回执落账,服务端 receipt 为 JSON 透传,无形状校验阻塞。
"@ 
content | Out-File -Encoding utf8 J:\PigeonYang\yangmao-ops\browser-extension-tabs\READBACK-FIX.md
Write-Host "doc written"
