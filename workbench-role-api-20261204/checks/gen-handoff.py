doc = """# 移交文档：Swe2.1 会话收拢交接（2026-12-02）
# 接手人：Sol 代码实施会话。站主指示：发帖全线及本会话全部未完成事项移交 Sol 办理。

## 零、当前现役状态（核验时间 2026-12-02 05:00 北京时间）

- 后端：state/runtime/workbench/yangmao-ops.exe SHA256 CB32C8FACCA2F36484FEE0B4E6841B58B3F42EEC2114B0E993474FF5E18A73F7，serving 正常（pid 32460，12/1 22:19 起）。
  - 血缘实证：与 target/cto-article-media-on-067/source/src 逐字一致（article_workbench 7 条独有中文字符串 + article_transport 2 条 ASCII 指纹在 exe 中全部对号）。它不是 cto-x-coverage 树（871 行带 auto_reconcile）、也不是 pacing 树（853 行带 ver4/article_precedes）——那两棵树上盘但都没部署。
- 扩展：0.3.69 在线，paired=true，投递开关开启。browser-extension/ 目录（worktree）= 线上装载目录，background.js SHA256 以 4B6725BE 开头（全值在 state 或重新算）。
- 队列：browser_extension_jobs 当前无 queued；#26 已销账待重排（见下）。
- 静态：现役 index-BUiJUGzp.js，血缘=介乎 nav-accept 与 batch3 之间的合并，【精确血缘未最终定案】——部署静态前必须解决，见第三节。

## 一、销账功能（writeoff）——已完成开发+副本闭环验证，未部署

CEO 验收口径：办理人平台侧核实未发出后，unknown 单可人工销账→结转 not_submitted、授权退回可重排；防重不削弱；只对 unknown 开放；#26 为第一笔实战。

### 代码位置与散列

候选树 target/writeoff-20261202/（底=现役血缘 cto-article-media-on-067，仅三个后端文件有增量）：
- src/extension_jobs.rs SHA256 0FB2573D4BB42B9ABDC29D6B79EF691BE1E7B6EC693255EA4A18D081FA13F8BE
  1. writeoff 动作（apply 内 reconcile 分支前）：same_host 强制、确认语必须逐字「已在平台核实未发出」、actor 必须=单上原办理人+active_role 核验、只对 purpose=publish+state=unknown+intent 非空开放、platform_evidence 已落账的拒、原子事务退回授权(extension_dispatch→authorized)+落 not_submitted+写 writeoff 事件（prior_receipt 全量存档）。
  2. enqueue_publish 重排臂：销账单视为可重排（writeoff 事件存在时 intent 非空也走重排分支），且 UPDATE 清 intent_at=NULL——原意图时间已在 writeoff 事件+重排台账 prior_receipt 完整存档；不清会让新尝试永远被 intent 守卫拒绝（修复前实测确认此缺陷）。
- src/manual_x.rs SHA256 49788D2DD5F1A915F51CED53508387E5A5ECB428F18ABAAB8E8D4D667DC87DB3（注意：打印值以实际 Get-FileHash 为准，我记录的是 49788D2DD5F1A915F51CED53508387E5A5ECB428F18ABAAB8E8D4D667DC87DB3）
  active 检查豁免：NOT (j.state='not_submitted' AND writeoff 事件存在)——销账未投出终态不再挡重排；但新尝试若再失败(unknown/confirmed/queued 等非 not_submitted 态)自动恢复拦截，防循环。
- release exe target/writeoff-20261202/build/release/yangmao-ops.exe SHA256 59445FA19D9B916FE25AF14E3EE4D7DB19EFA706A20197F01EC874FC45B9F867（含全部修复）

UI（worktree ui/ 已改两文件）：
- ui/short-reconcile.tsx SHA256 84862B5B8945EC793018BCB6DEDDC8C93B5E8BF1E3B8854B28A2ACF907F06559 —— 新增 ShortWriteoff 组件：details 折叠、「办理人」输入框（预填统筹）、确认语输入（必须逐字「已在平台核实未发出」否则按钮禁用）、核实说明（≤200 字可空）、POST /api/browser-extension/jobs {action:writeoff}。
- ui/short-queue-panel.tsx SHA256 AD04B6B24DCBFF5A7FC91FFE8775051046CD5809DE74BF9E375740EF913AF765 —— 在 unknown+intent+publish 行渲染 ShortWriteoff（与 ShortReconcile 并列）。

### 副本闭环验证结果（checks/writeoff-copy.sqlite3 为母本，测试在 target/writeoff-20261202/state/ops.sqlite3）

- 负路径 7/7 过：错误确认语/缺确认语/错误 actor/confirmed 单/migration 单/不存在单/超长说明 全部 409 拒绝，台账不变。
- #26 销账：200，state→not_submitted，receipt 含 writeoff_at/actor/confirmation/prior_intent_at/prior_reason，授权 rowid 26 → authorized+platform_evidence 空，writeoff 事件含完整 prior_receipt。
- 幂等：重复销账 409；销账后 reconcile 409（原单不在待对账状态）。
- 重排（修复后二进制复验）：authorize_schedule 200 → job 26 回 queued、intent_at=NULL、claimed/receipt 清、due/deadline 更新，事件链 atomic_release→tab→attachment→writeoff→reschedule→atomic_release 完整，授权回 extension_dispatch 新 target。
- 重排后再授权被拒（queued 中不可重复）：PASS。
- 未验证项（如实）：真实扩展领取重排后的单跑一次完整投递——部署后由第一个自然单验证。

### 部署步骤（站主已授权我执行切换，现转 Sol）

1. exe：备份现役 CB32C8FA → 拷入 59445FA1（停 host、Wait-Drain、换、Resume、读回 SHA+心跳——照 target/cto-x-coverage-20261201/switch-backend.ps1 的流程抄，别自己发明）。
2. 静态：【先解决第三节的血缘问题再动！】把写off UI 增量合进正确血缘树构建，不能直接上我 dist/ 里那份（它是旧基线构建，会回退折叠等已上线功能）。
3. 上线后第一笔实战：#26 销账（在生产）→ 授权退回 → 通知排期岗重排 CapCut（时效今日内有效）。CEO 口径：销账后重排归排期岗，他会通知 COO。

## 二、其他未完成事项（按优先级）

1. 串帖传输通道：候选树 target/x-thread-transport-20261201/，exe 已构建（SHA256 9CE02A3D8FB327DABA9609567BBD6FEF2EA0AEEFED599B783390DF4F30C4211C），副本闭环 80/80（46 主链+22 负路径+5 多图边界+7 停点）。接线说明（background.js 五处增量 + x-post-forms.js 318 行替换 + capability='x-thread-transport-v1'）已在 CTO 手里也存于候选树。未做：rebase 到现役血缘（候选底是旧 836 行版，缺 multi-image 合并后的部分）+ 整合验证 + 部署。注意串帖是多窗口并行时代的大件，重新评估是否仍按原设计整合。
2. 长文 #8：attempt3 仍 article_workbench_refused_409（裸细节无冒号）。四个候选根因已记录（url 形态/时间序/封面媒体 ID 二次编码/正文图计数含 hero），细节提取机制失效（全库历史零条带冒号细节回执）。等重新授权续核。落账修复方案已提 CTO。
3. 多图移植：rev4 在 target/ordered-media-058/ 曾交 CTO 验收过（上轮口径）；cto-multi-ordered 树 845 行带 article_precedes。现役已是 836 行合并版，多图服务端已在里面（有序多图能力门在 next/claim 都有），扩展侧 ordered-proof.js 已在 browser-extension/ 线上目录。这条线状态需要重新对齐——可能已实质完成。
4. X 后台指标回采：CTO 说他自己整合（x_post_metrics.rs 封存），不接。

## 三、必须解决的未决问题：UI 静态血缘

- 现役 index-BUiJUGzp.js（587982 字节，12/1 09:50 落盘）：含 nav-accept 系 50/61 特征串、batch3 social 部分串，但【不含 ledger-page】（batch3 10:27 才加）。推断是 09:50 前后某中间态构建。cto-nav-accept-20261201/with-article/ui 是目前盘上最接近的完整树（role-work 88477 字节含折叠+核对正文差异+全部展开，nav-accept main.tsx 5319e7d7）。
- worktree ui/ 与现役差异巨大（role-work 缺折叠和核对正文差异、social-overview 是 narrow 老版 38921 vs live 59467 batch3 版等 21 个文件不同）——【worktree 不可作为静态构建基线】，设计师此前已警告过同类污染。
- 建议：以 target/cto-nav-accept-20261201/with-article/ui（或 batch3-social-src 去掉 ledger 状态=最接近 live 的完整树）为底，先构建比对 bundle 内容特征与现役 BUiJUGzp 吻合度，吻合后叠加我的 short-reconcile/short-queue-panel 两个文件增量（注意：这两个文件在 nav-accept/batch3 树里也可能是新版——short-queue-panel 在 batch3 树与工作树不同！我的改动基于工作树旧版，需要把那两处增量（import + ShortWriteoff 渲染行 + 组件本体）移植到正确树的对应文件里，不是整文件覆盖）。
- 静态切换的备份惯例：assets 目录有 index-*.next/.original/.before-* 备份文件先例。

## 四、纪律与协作要点

- 生产 8774 进程绝不能直接杀；切换走 workbench-host.ps1 Pause/Drain/Resume 流程。发布窗口前后 15 分钟禁止切换。
- 生产库只读探针用 file:...?mode=ro；副本验证用 backup 拷贝 + 候选树内 state/ops.sqlite3 路径（daily_database 闸门按 CARGO_MANIFEST_DIR/state/ops.sqlite3 判路径）。
- PowerShell 内联 python 中文必炸：@'...'@ | Out-File -Encoding utf8 checks\\x.py; python checks\\x.py。.NET API 要绝对路径。node 跑 .js 拷贝成 .cjs。
- 副本服务端口 8899；pairing token （从本机环境读取，不写入交接文档）。
- CUA 浏览器控制：playwright.evaluate 是只读作用域（postMessage/click 等被剥）；postMessage 类操作要走页面原生 UI 真点击；tabs.new() 无参然后 goto。
- 扩展 busy 时绝不硬重载（会打断 Sol 关注线在跑的任务）。
- 铁律不变：正文逐字、单次提交、公开回读、不自动重试、不补发过窗稿、不回写历史。
"""
open("target/HANDOFF-SWE-TO-SOL-20261202.md", "w", encoding="utf8", newline="\n").write(doc)
print("handoff doc written:", len(doc))
