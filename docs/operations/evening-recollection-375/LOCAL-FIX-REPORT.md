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
