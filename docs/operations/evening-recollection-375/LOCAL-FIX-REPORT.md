# 晚间回采恢复：本地修复与隔离验证报告（item 375）

## 范围与统计口径

本报告只记录本地隔离修复与定向验证。生产库、平台、浏览器、业务补跑、合并、发行部署均未触碰。

截至生产只读复核的第 380 号回采单，94 单按互斥原因修正为：

- 主页定位 48：含 profile 扫描未命中、候选未核实、窗口未达与 profile_reload_incomplete。
- 媒体未确认 32。
- 正文不符 2。
- 本地读写失败 10。
- 掉线与超时 2。

该口径取代此前按 reason 文本初分的 32/32/12/2/12/2；两种统计不可相加。

## 改动

### `src/x_post_metrics.rs`

1. `freeze_packet` 增加 `media_expectation`。授单时从发布包冻结已审媒体数：单图 v1 记 1，有序多图 v2 记实际图片数，纯文本记 0。
2. `valid_capture_media` 在正式 `finish(capture)` 入口核对 `capture.readback.image_count/image_loaded`。缺图、图数不符或有图未完整加载均拒绝落 `received`。
3. `received` 回执保存 `media_expectation` 与 `readback`，便于后续巡检读回与审计，不改变后台曝光的既有来源纪律。
4. 正确样本写入读回、错帖/缺图拒绝、限流失败如实落账已用临时隔离夹具完成验证；夹具未入库，避免在 PR 中绑定单仓迁移前后的两套 App 结构。

### `src/video_bili_chrome.rs`

在现有 BV 发现测试中补两条断言：不同标题的最新作品不得替代旧期次目标；未映射成功前不得写入 BV。验证仍沿用账号 UID、BV、公开链接、发布时间和交付标题的既有核身标准。

## 隔离验证

命令：

- `cargo test --bin yangmao-ops x_post_metrics:: -- --nocapture`：在带临时隔离夹具的本地工作副本 7 passed；提交版本不含该夹具，CI 运行提交版本的 x_post_metrics 测试组。
- `cargo test --bin yangmao-ops finish_entry_ -- --nocapture`：6 passed。
- `cargo test --bin yangmao-ops bv_discovery_and_public_zero -- --nocapture`：1 passed。

未执行全量测试。测试夹具使用临时 SQLite 或内存库，无生产数据、正文凭据或真实平台回执。

正确样本演示沿正式入口完成：发布单种子 → 已领取回采单 → `finish(capture)` → `x_post_metrics` 读回，读回状态为 `received`，媒体数为 1。错帖、缺图分别被身份闸和媒体闸拒绝；重复交回只保留首次 `received`；限流以 `failed/rate_limit` 落账，不生成指标。

## 决策边界

- 9368 仅服务资料员 Edge 时间线采集，没有实证支持退出或迁移，本次不改。
- 8774 变慢无本次实证，不改连接池、写闸门或时钟路径。
- B站 `source_day=12-01` 是 `creator_list` 旧期次选择，不等同于未映射；本次只确保未映射时不能拿不同标题的最新作品替代。
- `browser.close` 出现在 B站回执的标签生命周期，但时间上晚于 `work_unconfirmed`，本次不把它当根因。
- 登录壳、限流、迟到与重复回执均按失败/幂等处理，不造样本。

## 交叉文件清单

### PR #17 / item274 发布核验（r54）

保留历史入口，不改这些文件：

- `browser-extension/background-sw-r54.js`
- `browser-extension/background.js`
- `browser-extension/postverify-core.js`
- `browser-extension/manifest.json`
- `checks/verify-item274-actual-entry.cjs`
- `checks/verify-item274-postverify-core.cjs`
- `checks/verify-item274-settled-path.cjs`
- `src/extension_jobs.rs`
- `src/x_read_scan.rs`

本任务共享的运行时概念是发布核验产生的 `settled_by=read_scan_verify` 存执和状态 ID；回采侧只把它作为定位身份的辅助证据，不覆写发布回执。

### 单仓迁移

保留历史版本，不改这些交叉文件：

- `src/main.rs`
- `src/browser_routing.rs`
- `src/x_edge.rs`
- `src/task_admin.rs`
- `src/update.rs`、`src/update/tests.rs`、`src/update/windows.rs`
- `src/installed.rs`、`src/installed_version.rs`、`src/rollback.rs`
- `src/plugin_host.rs`、`src/plugin_host/*`
- `desktop/Cargo.toml`、`desktop/src/main.rs`、`desktop/src/installed.rs`
- `package-lock.json`、`Cargo.toml`
- `workbench-next/*`、`reader/*`、`plugins/*`、`desktop-packaging/*`

本次只改当前工作树的 `src/x_post_metrics.rs` 与 `src/video_bili_chrome.rs`，不加版本文件、不动历史快照或 worktree。

## 剩余缺口

- 生产 94 单没有被补跑，也未回写任何生产记录。
- 主页定位与媒体读取的执行端选择器修复不在本轮后端改动范围内；后端已把期望媒体数冻结并设闸，执行端仍需按正式发版流程处理。
- 合并、同步主线、内部发行与部署按交接窗口另行处理。

## 续修复核（原 PR 70ab6c0 之后）

### ① 媒体闸三态与真实回执形状

生产只读核查 46 条历史 `state=received/outcome=capture` 回执：没有任何一条含 `readback.image_count` 或 `media_expectation`。历史 capture 只有 `metrics`、`evidence` 与部分顶层 `permalink/status_id/public_status/author_status`。因此 70ab6c0 的 `unwrap_or(0)` 会把查询失败和旧回执缺字段误判为纯文字，本次改为三态：

- 两侧已知且匹配：verified，可入账。
- 两侧已知但不符，或有图未完整加载：mismatch，拒收。
- 任一侧未知：unverified，保留待核，不按零图处理。

生产发布包形状：94 单对应 80 个单图 `media{}` 旧包、14 个两图 `x_short_media_v2/images[]` 包，没有纯文字包。旧发布包和新有序多图包均由 `expected_media` 识别；无法识别时保持未知。

### ② X 主页失败与原帖 ID

按派单时刻的证据重查 48 个 profile 类失败：20 个在首次 finish 或原回执的 mutation 里有唯一 `tweet_rest_id`，代表 job288/post157 为 `2131247823077446015`；28 个没有可用编号，代表 job287/post133。job288 的自动读页面单 48 在 12-13 16:02 下单时仍是 `timeline_scan https://x.com/ymtuanlive`，说明当时编号没有进入直读单；job287 两次都只能扫主页，不能事后补号。

本次修复把首次可见的唯一状态 ID 冻结进指标回采 `packet.direct_status_id/permalink/status_id`；多个候选或无候选保持未知，不用当前状态倒推历史身份。扩展读取端优先核对该 ID，媒体证据从原帖卡片的 `tweetPhoto img` 按 `complete/naturalWidth/naturalHeight` 读取，放到 `capture.readback`；旧读取端没有该字段时服务端按 unverified 保留，不误拒。

job380/post352 对照：同一状态 ID `2133118811200979417` 在 08:37 的 status_verify 123 读到 `image_count=1/image_loaded=true`；16:18 的指标回采记成 `image_count=0/image_loaded=false`。本次扩展媒体读取与三态闸针对这个断点；引用帖图片仍因只取目标 `article[data-testid=tweet]` 内图片而不被计入。

### ③ B站实际路径与待补观察

按 run→租约→首回调→截止→落库排时间线：

- 超时代表 run100/106/112：19:00 派单，19:01 进入 waiting，`work_id` 为空，15 分钟窗到点后 `lease_expired_result_unknown`，落库 samples=0。
- work_unconfirmed 代表 run101/113：约 3 秒内收到回调，但 `work_id` 仍空、work_list 未确认，analysis 未尝试，落库 samples=0。

六班 `source_day=12-01` 均来自 `creator_list` 旧期次选择，cannot_map 与 source_day 本身是两件事。现有证据证明上游断点是“没有把交付标题映射到唯一 BV/UID”；现有两条测试只能证明错稿不得替代，不能证明采集已恢复。

最小只读观察已回：12-16 两班 source_day 与 delivery.episode 均为 2026-12-01、creator_list、work_id 空、work_list NULL；当日 video_bili_targets 为 0 行，video_works 无 12-01 或 12-16 映射。112 领取后 lease_expired_result_unknown，113 领取后 callback_received/work_unconfirmed。Orca Computer 只读看到当前受管 Chrome 仅 X/关注等待页，未见到 B站车道、URL 或 park 状态；这不证明历史未开过。历史 11-27 的 UID/BV 不能替代这两班 expected account 或目标，领取也不能证明 park 成功。据此本轮不猜改 B站采集路径，也不宣称恢复。

### ④ 本次能恢复 / 尚未恢复 / 缺证据

能恢复：旧回执缺媒体字段不再误判为纯文字；明确缺图或错图继续拒收；有唯一 mutation ID 的新授单走原帖直读；新读取端能把目标帖图片证据写入 capture；B站错稿替代断言继续保留。

尚未恢复：48 个历史 profile 失败不会被补跑或回填；20 个有编号历史单能否由新直读路径恢复，需在隔离回放中按当时可见证据逐单验证；28 个无编号单没有可恢复身份，不能编号。B站六班的 samples=0 不被两条测试修复；9368 退出与 8774 变慢仍无实证。

缺证据：B站历史执行现场是否收到 park 单、首回调具体内容、来源清单为何未生成可映射 BV，以及 377 的浏览器选择接口如何与 bilibili-metrics 车道对齐。当前只能确认目标映射缺失与执行现场不可追；不能在无证据时补造 BV、账号或浏览器原因。

### 真正装载路径补正与 B站缺映射收口

已核在役心跳 r53：`browser-extension/manifest.json` 的 `service_worker` 为 `background-sw-r53.js`，该文件第 5 行 `importScripts("x-post-metrics-transport.js")`，transport 第 136 行注入同目录 `x-post-metrics-reader.js`；r54 同路径。此前 34f7ee8 只改 `browser-extension-xmetrics/`，Git 中不是同一文件，对在役读取端无效。本次把媒体证据读取与 `direct_status_id` 一致性检查接到 `browser-extension/x-post-metrics-reader.js` 和 `browser-extension/x-post-metrics-transport.js`，保留在役的主页查找、滚动、分析面板读取与窗口生命周期功能，不改 `background-sw-r53.js/r54.js`。

`src/video_bili_chrome.rs::prepare` 的 `creator_list` 分支原先只用标题建 `work_id=''` 租约单，让扩展靠标题发现；当素材库没有同版可信发布记录时，会形成 112 的租约到点与 113 的 `work_unconfirmed`。本次改为 `creator_list_unmapped` 终局：没有同一期、同账号、可信发布记录映射出的 BV 时不建租约单，不拿 11-27 旧 BV 或 12-15/16 新片代替；标题仍在 `target_resolution.titles` 留证。

离线核验：`x_post_metrics` 6 项、`x_read_scan` 5 项、B站 BV 核身 1 项通过；在役两个扩展文件 `node --check` 通过。生产读取与落账的隔离回放沿正式入口运行，错误字段、缺图、冲突、错期/错账号仍按失败处理，不造数。

尚未恢复：历史 94 单不补跑；48 个 profile 失败中无编号 28 个不能补造身份，有编号 20 个需实机按冻结 ID 直读；B站历史六班不因本修复回填样本。当前缺实机项只有：在役扩展换装后按冻结 ID 读原帖的真实页面形态，以及有可信同版发布登记时 B站 `create` 到样本的端到端实采。

## 真实恢复复核（4b48691 后续）

4b48691 的三处断点已按实证修正并纳入同一 PR：

- `first_status_id` 改为按长度保留唯一值，零 ID 与多 ID 都返回未知，空 Vec 不再执行 `remove(0)`。
- `freeze_packet_with_status` 同时写入 `direct_status_id/permalink/status_id`，与在役 transport 第 175-181 行的三字段一致性条件相同；冲突 ID 或非 confirmed 的 mutation 不会覆盖原链接。
- B站 `creator_list` 无 prior 时仍建标题租约单，保留原账号和唯一同版标题的受管首次发现；多个可信映射则报 `creator_list_ambiguous`，错期、错账号、错标题依旧拒收。没有可信同版发布记录时不造 BV。

`video_delivery_lookup` 只读交付目录的 `delivery/*/publish.json`，取平台字段中的标题；当期目录没有对应提交时返回空，不能把 11-27 旧 BV 或最新作品补成 12-01 目标。该路径继续作为来源清单，扩展的受管投稿列表只在账号、标题、BV、发布时间同时一致时写入映射。

隔离夹具写入 PR：正式 `grant -> next -> claim -> finish(capture) -> x_post_metrics` 路径可把唯一冻结 ID 与一张已加载图写入 `received/receipt`；无 ID 单维持 `lookup`；同一发布意图重复授单幂等返回已有单；冲突 ID、错期/错账号、最新作品替代均拒收；重复回执不新增记录。定向测试 5 passed，`x_post_metrics` 6 passed，`x_read_scan` 5 passed，在役扩展两个 JS 通过 `node --check`，`git diff --check` 通过。仍缺真实浏览器换装后的页面读取实况和有正式同版登记时的 B站端到端实采，本轮不访问平台或补跑业务。

## 交付目录遍历与发布回执收口（续）

本轮把 `video_delivery_lookup` 从「只读 `delivery/*/publish.json` 标题」收口为与 `auto_bili_target` 共用的同一目录遍历，并补上真实存在的两种交付文件形态。上文「只读交付目录的 `delivery/*/publish.json`」一句以本节为准。

### 两种已登记文件形态

- `publish.json` 签发清单：`origin=yangmao-daily`、`id`、`video` 加平台标题/文案字段。证明「该期有正式签发包」，不含 status/url/time，不得推定已发布。
- `发布记录.json` 发布回执：`updatedAt` 与 `platforms.<平台>.{status,url,time}` 实测字段，无 `origin`。bilibili 须 `status=已发布` 且 url/time 齐全才算 Confirmed；status 为其他值按未发布处理；url 有值但 time 缺失或非整数按 `receipt_invalid` 冲突拦截。

### 目录遍历

`candidates()` 以期次目录为根做深度≤4 的有界遍历，只收 `publish.json`/`发布记录.json` 文件名。已核实的真实布局全部落在界内：`delivery/<rev>/`、`<ver>/delivery[/<rev>]`、`<ver>/delivery-<suffix>/`；`fixed/`、`x-cover-refresh/` 等返修与预览嵌套在深度 5 以上，天然被截断，不再混入。`find()` 与 `auto_bili_target()` 共用 `candidates()`，期次按日期降序，`episode<=业务日`，exact 模式只取当日。

### 发布证据三态

`PublicationEvidence::{Confirmed,Missing,Conflict}`：Confirmed 携带 url/time/file/sha256；同 url+time 的重复回执去重，多份不同实发证据报 `conflicting_published_versions`；回执带 account 且与登记账号不符报 `account_mismatch`；清单-only 期次为 Missing，`auto_bili_target` 跳过继续找更早已证实期次，不把「已交付」当「已发布」。

### 随同修正

- `auto_bili_target` 改用 `candidates(root,day,false,"bilibili",Some(BILI_ACCOUNT))`，保留 published<=planned 期限跳过、期次降序、首个 Confirmed 命中；回执 url 无 BV 或时间戳越界改报 `receipt_invalid` 而不是静默跳过。
- `published_bili_receipt` 不再硬编码 `DELIVERY_ROOT/{episode}-daily/delivery` 收容（新布局与夹具根都会落空），改为 canonicalize + ≤128KB + 已登记形态识别 + `bili_publication` + BV 匹配 + 实发时间不晚于当前，语义不变。
- `video_bili_chrome` creator_list 的 prior 复用改为同一行 `(work_id,delivery)` 成对核身：账号、url、discovered_title 三者同值才复用，不再二次按 work_id 重查可能取错行；多条可信映射仍报 `creator_list_ambiguous`。
- `finish_entry` X 单测试把「有效租约上的冲突 ID 先拒」移到「正式 finish 接受」之前，原顺序在 lease 已消耗后测冲突无意义。

### 本轮隔离验证

- `cargo test --bin yangmao-ops video_`：9 passed（新增 `video_delivery_lookup` 4 项：新旧布局共用遍历、多版同标题去重与深层返修目录隔离、错账号/失败回执 fail-closed、坏回执阻断旧期回退；新增 `automatic_bili_target` 1 项：新目录清单+回执端到端、无回执清单跳过、错账号拦截、期限跳过）。
- `cargo test --bin yangmao-ops finish_entry -- --test-threads=1`：7 passed。并行默认线程下 `evening_x_metrics_official_gate` 在 `next["job"]["id"]` 断言偶发 Null——同进程测试共用 `ym-ops-test-{pid}/ops.sqlite3` 的既有隔离缺陷，与本次改动无关，单线程全过。
- `cargo test --bin yangmao-ops bili_chrome`：2 passed；`video_creator::metrics_profile_lookup_checks`：1 passed。

未执行全量测试，未推送（协调端通知 GitHub Actions 因账单/预算未获准启动，推送与 CI 暂缓）；提交仅在本地隔离克隆。
