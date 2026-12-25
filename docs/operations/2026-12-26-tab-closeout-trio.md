# 标签用完即关三件套（2026-12-26）

- 日期：2026-12-26
- 触发：站长手动清 95 个 chrome 进程止血。根因=自动化开标签后不关闭，长期积压。
- 站长铁律：开资源必须配关闭机制——正常关闭 + 失败回收 + 孤儿扫描兜底三件套。
- 分支：`fix/tab-closeout-trio`

## 一、全量开标签点审计（扩展侧）

| 开标签点 | 文件 | 正常关闭 | 失败回收（改前） | 孤儿兜底（改前） |
|---|---|---|---|---|
| 关注/取关工作标签 | relationship-follow.js `openFollowTab` | `finishFollowTab`→finishAuto/closeOwned | managed 必关（reconciliation_only 除外） | recoverTemporary 启动+领取前 |
| 取关夜审 | night-review.js | 同上（复用 follow 车道） | 同上 | 同上 |
| 发帖 compose 标签 | background.js execute | finishAuto/closeoutShortTab/closeTerminal | evidence/continuation 保留（证据面） | 无（evidence 只启动扫一次） |
| X 列表扫描窗 | x-list-transport.js | finishAuto + settleListBeforeClaim | server-terminal 证明关闭 | 每次 poll 前 settle |
| growth 采集页 | growth-chrome.js | closeOwned（growthCleanup） | cleanupPending 下拍重试 | sweepGrowthReader 每轮 |
| 帖子指标窗 | x-post-metrics-transport.js | finishAuto + waitForManagedWindowIdle | adoptExclusive/cleanupPending | recoverTemporary |
| B 站指标窗 | bilibili-transport.js | finishTab→finishAuto | finish 超时兜底 | 无独立兜底 |
| 长文排版 | article-shell.js | finally close 全部 owned | finishAuto | 无 |
| 长文传输 | article-transport.js | finishAuto | finishAuto | 无 |
| 读扫描 | x-read-transport.js | finishAuto（**未登记台账**） | 裸 chrome.tabs.remove 后备 | **无** |
| 桌面手动打开 | desktop-transport.js | **无（设计为留用户使用）** | **无** | **无** |
| 截图临时标签 | screenshot-transport.js | finally 裸 remove | **裸 remove 无登记** | **无** |

三处真洞（改前）：desktop-transport 开完永不关（unbounded 积压）、x-read 与 screenshot 无台账登记（SW 崩溃即失忆）、evidence 滞留只启动扫一次（运行期新产生的不收）。

## 二、本批改动

### 1. 登记补齐（开标签即进台账）

- **x-read-transport.js**：创建即 `ledger.open(lane=x-read)` + `use`，导航后 annotate 终态文档，finally `release` + finishAuto。SW 中途崩溃也留台账痕迹，孤儿扫描可收。
- **screenshot-transport.js**：创建即登记 `lane=x-screenshot`；正常关闭后 unregister；关不掉的留台账给孤儿扫描。
- **desktop-transport.js**：创建即登记 `lane=desktop-open` + `retention=continuation` + `active:false`（原来是 active 抢焦点）。这是手动开页给人用的通道——**被碰过（operator_seen）即交还用户，永不自动关**；从未被碰过的纯占位在 TTL（默认 2 小时）后收掉。

### 2. 孤儿扫描兜底（独立第三件套）

`tab-ledger.js` 新增 `sweepOrphanedTabs`，由 background.js 周期 alarm（`ym-tab-closeout-sweep`，默认 15 分钟）+ 启动一次接线：

1. **cleanup_pending 重试**：主流程判过「该关没关成」的 managed 登记，独立第二通道再收。
2. **无台账占位残渣**：reader-blank 标记页（ym-x-follow-/ym-x-unfollow-/ym-x-post-metrics-/ym-list-/ym-growth-reader-/bili-reader-）按 URL 唯一性+龄期（默认 30 分钟，按 lastAccessed 估算）+六重状态核验关闭。lane 锚（ym-lane-）显式排除——锚是车道窗口的永久居民。
3. **重复锚收割**：同 lane 多锚（会话绑定丢失+扫窗竞争产物）最老保留，其余超龄收掉，窗随末标签消失自然关闭。
4. **desktop-open TTL**：见上。
5. **僵尸 in_progress**：启用 sweepZombieInProgress（12-13 禁用的收割器），三件套齐——车道白名单 + 真实换装边界（BOOTED_AT）+ closeOwned 归属核验。**写单车道 short/x-article/x-quote 在台账层硬编码排除**，调用方误传白名单也不开门（SW 重启丢引用后按时间收割必误杀在途写单，12-13 实证）。
6. **evidence 孤儿重扫**：原只启动扫一次，现随周期走（12-13 三修单同款逻辑不变）。

### 3. 参数可配置（站长工程铁律）

`chrome.storage.local` 键 `ym_tab_closeout`，字段级合法范围校验，非法回落默认：

| 字段 | 默认 | 范围 | 语义 |
|---|---|---|---|
| enabled | true | bool | 周期扫描总开关（false 时只剩启动一次） |
| interval_minutes | 15 | 5-120 | chrome.alarms 周期 |
| marker_min_age_ms | 30min | 5min-6h | 无台账占位残渣最小龄 |
| zombie_min_age_ms | 2h | 30min-12h | 台账僵尸最小龄 |
| desktop_open_hold_ms | 2h | 30min-24h | 手动打开页未被碰的保留期 |
| lanes | 读车道全+bili+desktop-open | 数组 | 白名单（short 永远排除，台账层硬防线） |

### 4. 不动的部分（有意）

- **evidence/continuation 保留语义**：发帖 access_stop 现场、operator 预填页等人工处置面不自动收——它们是审计证据，不是残渣。
- **锚/车道窗口常态存在**：每车道一窗是 12-21 站长裁决的架构，不是泄漏。泄漏的是重复锚和业务残渣，这两点已收。
- **relationship reconciliation_only  retained tabs**：服务端 close_allowed 裁决面，不动。

## 三、验收

- `checks/orphan-sweep-check.cjs`：35/35 通过。覆盖残渣收割/龄期/六重状态闸/唯一性闸/车道白名单/写单车道硬排除/换装边界/operator_seen 交还/重复锚/非工作台 origin 拒收。
- 既有 harness 全绿：tab-pileup 91、closeout-paths 22、lane-window 54、x-list-shadow 46、night-ssr 19、growth-ssr 19。
- Rust 306 passed, 0 failed。
- CI extension-behavior 已接入 orphan-sweep-check。

## 四、部署注记

扩展换装走既有 stamp 流程（background-sw-rNN + manifest 版本递增 + BUILD_ID 戳印），由部署方按 request-to-release 流执行。本 PR 只含源码与测试；生产 browser-extension/ 目录的换装是独立授权步骤。
