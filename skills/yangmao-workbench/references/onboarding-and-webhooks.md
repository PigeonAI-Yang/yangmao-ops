# 入台自检与统一事件 Webhook 唤醒

本文回答三件事：我现在是不是连上了正确工作台、浏览器执行端是否可用、工作台事件如何唤醒正确 Agent。除非任务明确涉及，不要把本文当作晨采、写稿或发布流程说明。

## 1. 四个目录的角色

| 目录 | 角色 | AI 使用纪律 |
| --- | --- | --- |
| `J:/PigeonYang/yangmao-ops` | 工作台代码、技能、CLI、检查脚本真源 | 改代码和文档只在这里或对应 worktree 进行；不要在生产运行目录改源码 |
| `J:/PigeonYang/yangmao-workspace` | 业务数据、晨采原件、视频/品牌工作区 | 可读写业务产物；不要把它当代码仓 |
| `J:/PigeonYang/yangmao-ops-runtime` | 解耦生产运行物（exe、前端资产、扩展、watchdog） | 通过 `scripts/deploy-runtime.ps1` 部署；不要手改后当源码提交。部署脚本保留全部 `background-sw-r*.js` 戳名文件，因为 Chrome 已注册 service worker 可能仍引用旧戳，不能用“最新几个 inactive”推断可删；同时每次部署单调递增 runtime-only `manifest.version`、轮换 SW 文件名并写出 `extension-runtime-target.json` 换装目标快照——Chrome 只有在扩展版本变化时才会于浏览器装载时重注册 unpacked MV3 worker，不要把运行态版本改回源码版本 |
| `J:/PigeonYang/yangmao-web` | `ymtuan.live` 官网代码仓 | 只做官网/博客代码工作；工作台故障和业务台账不写回这里 |

当前宿主配置样例是 `scripts/workbench-host.example.json`：数据库为 `J:/PigeonYang/yangmao-ops/state/ops.sqlite3`，业务站点根为 `J:/PigeonYang/yangmao-workspace`，运行资产在 `state/runtime/workbench/assets`。以现场实际配置为准，不把样例当权限证明。


## 1.1 代码 PR 合并与 worktree 收尾

yangmao-ops 的 PR 合并唯一 canonical 入口是：

```powershell
pwsh -NoProfile -File scripts/pr-finish.ps1 -PrNumber <n>
```

该脚本顺序固定为： watch CI → squash merge → 删除远端/本地分支 → 移除当前、自动按 PR head branch 发现或由 `-WorktreePath` 指定的任务 worktree → fast-forward 主仓 `main` → 运行 `scripts/repo-hygiene-check.ps1`。从主仓/中性目录运行时优先显式传 `-WorktreePath`；未传时脚本也会按 PR head branch 在已登记 worktree 中查找。禁止只用裸 `gh pr merge --squash` 了事；它是脚本内部实现细节，不是完成路径。

Windows 上终端、Agent 或浏览器把任务 worktree 当 cwd 时，`git worktree remove --force` 可能无法清空目录。脚本会明确警告。若合并未执行、只是收尾中断，关闭占用进程后从主仓或中性目录补跑：

```powershell
pwsh -NoProfile -File scripts/pr-finish.ps1 -PrNumber <n> -WorktreePath J:/PigeonYang/yangmao-ops-wt-<task> -NoMerge
```

若脚本已经注销 worktree 但目录仍残留，`.git` 指针通常也已移除；此时不要再依赖 git 元数据，关闭占用进程后按脚本警告手工删除该残留目录。

`scripts/repo-hygiene-check.ps1` 是硬门禁的一部分：干净 worktree 的分支 PR 已 MERGED 时直接失败；worktree 总数超过 8 个也直接失败。`gh`/网络不可用时只退回执行本地数量硬上限，不伪造已合并判定；有未提交改动、PR 仍 OPEN 或尚未建 PR 的活跃 worktree 允许存在。Herdr 终端仍处 `working` 且 cwd 位于该 worktree 内时视为活跃租约；终端只是 `done`/退出后不豁免；执行检查所在的当前 Herdr 终端也不算租约，避免“挂着的 shell”或自检动作永久 masking 已合并残留。

## 2. API 访问前提

- 所有工作台业务调用都打到 `http://127.0.0.1:8774`，不要用 `localhost`、局域网 IP、反向代理或浏览器以外的跨源页面地址；服务端校验 `Host` 必须是 `127.0.0.1:8774`。
- 写接口 Content-Type 为 `application/json`。返回非 2xx 时先读 `error` 原文；409 通常意味着版本、角色、状态、绑定或单号冲突，不是“服务坏了”。
- 写入后从新请求回读原对象。结果未知时只查原单、原队列、原回执，不用第二通道补做。

## 3. 开工自检顺序

1. **宿主状态**

   ```bash
   curl -sS http://127.0.0.1:8774/api/workbench-host
   ```

   期望能返回 JSON。受管宿主下 `managed:true`、`state:"serving"`；`manual_instance` 表示它是手动启动实例，不一定是故障，但要知道它不是受管宿主。

2. **扩展心跳与配对事实**

   ```bash
   curl -sS http://127.0.0.1:8774/api/browser-extension/health
   ```

   顶层 `state` 与 `worker.state` 是机检结论：`healthy` 表示最新 worker 心跳在 `worker.freshness_threshold_seconds`（当前 120 秒）内，`stale` 表示有 worker 记录但心跳停摆或时间不可读，`absent` 表示没有任何 worker 上报。该结论优先取最新 `engine="chrome"` 上报（`worker.selection_basis` 会标明），不让其他引擎的新鲜心跳遮住受管 Chrome 停摆。`workers[]` 中可用 `booted_at`/`last_seen_at` 核对具体 boot。配对令牌本身等同密码：页面和 API 都不应回显，AI 不索要、不记录、不转发。若 worker 陈旧但磁盘已有更新运行物，先走下文“受管扩展换装激活”的官方 CLI；只有配对事实本身丢失时，才打开本机 `/browser-extension` 维护页按提示执行 `pair` 配对动作。配对动作只接受同源页面，不接受持有旧令牌自举。

### 3.1 受管扩展换装激活

**唯一 canonical 入口**是本机官方 CLI：

```powershell
pwsh -NoProfile -NonInteractive -File J:/PigeonYang/yangmao-ops/scripts/activate-extension-runtime.ps1
```

CLI 底层调用 `POST /api/browser-extension/runtime-activation`，请求体只需 `{}` 或 `{"actor":"岗位/脚本名"}`；只读状态用 `GET /api/browser-extension/runtime-activation`。202 表示激活闸已落下且受管 Chrome 停止回执已读回，200 `already_on_target:true` 表示目标 worker 已健康在跑，409 一律是 fail-closed 拒绝或停止失败。GET 返回 `{readonly,target,status}`；`status.state/outcome`、`status.activation.prior_worker/prior_jobs`、`status.latest_worker` 与 `status.target_match` 是机检字段。这不是 GUI 流程，不需要也不允许点 `chrome://extensions`、维护页“重新加载扩展”按钮或用户日常浏览器。`PUT /api/workbench-host/chrome-watchdog {"restart":true}` 只重置 watchdog 记忆，不是换装激活入口。

部署维护另有预检口 `POST /api/browser-extension/runtime-activation/preflight`（同源本机调用，正文可为 `{"actor":"deploy-preflight"}`）。它复用正式激活的同一组 blocker 与同一 canonical 过窗/孤儿结算，返回 `{preflight:true,clear,now,blockers}`，但不会创建 activation gate、不会停止 Chrome。`scripts/deploy-runtime.ps1` 在改动 live host 或进入维护停启前必须先看到 `clear:true`；被 blocker 按住时直接非零退出且不交换 exe。旧版服务器尚无该端点时会临时回退到 jobs 探测；只有 loopback 监听端口已经关闭才可按「host 已停」修复性部署，端口仍开但预检/jobs 无响应属于结果不明，同样推迟维护。`scripts/auto-update-runtime.ps1` 在 merge/deploy 前做同一预检，被按住时本轮 `SKIP activation-preflight-blocked`；若部署已经成功而激活失败，运行目录的 `pending-activation.json` 会让下一轮换为 `activation-resume`，只重试激活与健康核验，不再重新 deploy、不再进入维护停启循环。不要把 409 或 preflight blocker 当成可绕过错误。

服务端激活顺序固定为：

1. 读取部署脚本同步到 `state/runtime/workbench/host/chrome-watchdog/extension-runtime-target.json` 的目标快照（`build_id`、`manifest_version`、active SW 文件名），并逐项对照磁盘 runtime `manifest.json` 与 stamped SW 内的 `BUILD_ID`；快照缺失、畸形或与磁盘运行物不一致都直接 409。
2. 确认受管 Chrome watchdog `enabled` 且当前 `state="running"`。
3. 在同一个 SQLite `Immediate` 写事务里 fail-closed 检查提交风险并落下最长 120 秒的领取闸。检查前先走 canonical 结算：过窗且从未产生提交意图的 `queued/preparing` 结 `not_submitted` 并退回授权；`preparing` 若已领取至少 90 秒、所有带服务端 `_recorded_at` 且仍新鲜的 Chrome telemetry 快照汇总后均不含该单且最新快照时间晚于领取时间，说明持有 lease 的旧 service worker 已灭失，按 `receipt.reason:"orphaned_preparing_worker_absent"` 结 `not_submitted` 并写 `browser_extension_preparation_events` 的 `orphan_settled`；receipt 同时带 `settled_at` 供机检结算延迟。任一 fresh worker 仍明确列出该单绝不能按孤儿结算；过期 jobs 快照或没有快照时刻的 runtime 行不构成证词。随后任一条件存在都返回 409，且不触碰浏览器：`preparing` 在途单、最近产生提交意图且尚无回执的 `unknown` 风险单、截止时刻落在激活窗口内的 `queued` 单、未收尾的受管打开/截图请求、新鲜 worker telemetry 明示的短帖或发布/点击/未知车道 busy。X 名单仍未失活结算的 `claimed/capturing` 采集单与只读扫描/采集车道 busy 不冻结例行修复部署，统一列入 `blockers.interruptible_read_only` 审计；这些只读工作可能被换装打断，随后按服务端租约/失活结算与既有 continue/retry 链诚实恢复。409 响应带 `blockers`、`prior_worker`、`prior_jobs`；其中 `worker_telemetry_busy` 只含硬阻断车道，`interruptible_read_only.x_list_active_captures` 与 `interruptible_read_only.worker_telemetry_busy` 是只读审计证据。
4. 闸落下后，服务端调用受管 Chrome launcher 的 `Stop` 动作。该动作只关闭命令行与专用 profile 精确匹配的原受管 PID；占用关系不明、受管 PID 未退出或 profile 仍有浏览器进程时失败，绝不扫描或停止用户日常浏览器。
5. 既有 watchdog 按原启动路径恢复受管 Chrome。领取闸只拦短帖 `next/claim/reconcile`、X 名单 `next/claim`、受管打开请求与截图请求的新工作，不拦已经在协议上必须收尾的 `intent/finish/open-finish/shot-finish` 或 X 名单在途 `batch/heartbeat/finish`；但由于激活前置检查已拒绝写单与发布/点击风险，正常路径不存在被激活打断的写单；只读采集/扫描可能被中断并按租约或既有重试链恢复。
6. 新 worker 心跳自报的 `build_id` 与目标快照逐字符一致且 `booted_at` 是激活后的新 boot 时，单行激活状态从 `pending` 结转为 `completed`。过期未读到目标 boot 为 `expired`；launcher 失败为 `failed`。错误 build 重启不会解除领取闸。

CLI 成功输出一行机器可读 JSON：`ok:true`、目标快照、激活状态、`health`、`window_health` 与 `job_integrity`。成功判据是最新 Chrome worker `build_id` 等于目标、`manifest_version` 不低于目标、`worker.heartbeat_fresh=true`，默认要求 `window-health.posting.status="ok"`，并对比激活前快照确认没有原有工作单因换装新落入 `unknown/not_submitted`。非 2xx/409 或超时都原样带出服务端响应；不要把 409 当成可绕过错误。

3. **窗口与车道健康（有异常时）**

   ```bash
   curl -sS http://127.0.0.1:8774/api/browser-extension/window-health
   ```

   重点看 `posting.status`、`heartbeat_age_min`、`queued/inflight/preparing/readback`、采集/关注车道的 `status` 与 `reason`。`posting.inflight` 统计当前占住执行车道的 `preparing` 单；`readback` 是已产生 intent、仍 `unknown` 的对账挂账总数，不代表仍在执行也不阻断后续领单。`preparing_jobs` 是服务端权威在途投影（最多 8 条），`claim_age_seconds` 与 `preparation.next_allowed_at/reasons/upload_finalize_ready` 可直接分辨真实预算等待和未装版停摆。`worker_jobs_recorded_at` 是带 jobs 形状的 worker 快照落证时刻，`worker_jobs_snapshot_age_seconds/fresh` 标明快照是否仍新鲜；`worker_short_post_jobs` 汇总所有新鲜 Chrome worker 正在执行的短帖 `last_mark/last_progress_at/stall_ms`（截断到 8 条，并带 `worker_build_id/snapshot_recorded_at`），例如 `budget_wait_tick` 表示预算等待仍在推进，不是上传死锁。过期 jobs 快照或没有 jobs 形状的 telemetry 不会被当成当前进展。这只是只读聚合，不替代具体任务回执。

4. **角色工作入口**

   ```bash
   curl -sS http://127.0.0.1:8774/api/role-work/open
   ```

   返回跨日未完成 `assigned/claimed/delivered` 任务。每条含 `day`、`id`、`kind`、`title`、`state`、`next_action`、`next_role`、`detail_url`。只处理 `next_role` 等于本岗的任务；`writing_handoff` 字段存在时按写作交接原单继续。

5. **业务日与时区**

   `/api/days/:date` 的 `:date` 是北京时间业务日 `YYYY-MM-DD`。数据库与 API 时间戳多是 UTC RFC3339；北京时间 = UTC+8。判断“今天/到点/过窗/跨班”先换算，不用本机wall clock猜业务日。

## 4. 统一事件 Webhook 订阅中心

工作台事件中心把「有事情发生」作为轻量门铃推给订阅端；Webhook 不是业务状态真相，接收端必须按 `pull_hint` 回读权威 API 后再办理。

### 4.1 订阅管理接口

```text
GET    /api/webhooks/subscriptions
POST   /api/webhooks/subscriptions
PUT    /api/webhooks/subscriptions/:id
DELETE /api/webhooks/subscriptions/:id
POST   /api/webhooks/subscriptions/:id/ping
GET    /api/webhooks/deliveries?limit=30
```

创建/更新字段：

```json
{
  "name": "COO 哈基米-采集与终审",
  "delivery_type": "orca_cli",
  "orca_target": "bot:COO 哈基米",
  "enabled": true,
  "events": ["intake.closed", "writing.proofed"],
  "debounce_seconds": 20,
  "channel": "x",
  "recipient": "哈基米"
}
```

- `delivery_type` 可选 `"orca_cli"`（本机团队首选）或 `"http"`（外部系统通用）；省略时按旧契约默认 `"http"`。
- `delivery_type:"orca_cli"` 时不传 `url`，必须传 `orca_target`。受控格式只有三种：`bot:<name>`（如 `bot:CEO SWE`）、`automation:<uuid>`（标准 UUID）、`session:<orca_session_id>`（也接受裸 UUID）。目标最长 80 字符，空值、控制字符、换行、非法前缀或非 UUID 一律 400。
- `delivery_type:"http"` 时沿用旧契约提交完整 `url`；不能同时携带 `orca_target`。`url` 密钥级保管：GET 永不回显完整路径，只返回 `configured:true` 与主机级 `target`。`https://` 可配置远端；`http://` 只允许 `127.0.0.1`/`localhost`。URL 不能带用户名密码或 fragment。**完整 webhook URL 等同密码，不复制到聊天、Issue、日志或本文档。**
- 编辑时切换投递方式会清除不再使用的一侧配置：切到 `orca_cli` 清除已存 HTTP URL 密钥，切回 `http` 清除 `orca_target`；从 Orca 切回 HTTP 必须同时提交新 `url`。
- `events` 必填，可精确多选，也可用 `["*"]` 订阅全部标准事件。
- `debounce_seconds` 范围 `0–300`，默认 `20`。同一 `(subscription_id,event_type,day)` 在窗口内合并为一次投递。
- `channel`/`recipient` 是可选轻量过滤；留空或省略表示不过滤。更新时把字段传空字符串可清除过滤。
- `POST /api/webhooks/subscriptions/:id/ping` 写入 `webhook.ping` 并立即尝试投递；这是显式连通性测试，不受订阅事件多选、轻量过滤或停用状态影响。HTTP 订阅仍真实 POST；`orca_cli` 订阅默认只做只读连通校验（`orca status` + 目标存在性核对），不向 Bot 发测试消息、不消耗 AI Token。只有请求体显式传 `{"live":true}` 才发送一次真实测试门铃。
- 推送失败按 5s、15s、60s、300s 退避重试；接收端必须用 `delivery_id` 幂等去重。`/api/webhooks/deliveries` 的 `last_status` 对 HTTP 是响应状态码，对 Orca CLI 是进程退出码；`error` 是截断后的 stderr/stdout 摘要。

### 4.2 标准事件目录

| event_type | 含义 | pull_hint |
| --- | --- | --- |
| `intake.closed` | 业务日采集收口确认落账；幂等重读不重复发 | `/api/days/{day}/morning-overview` |
| `plan.updated` | 创作清单新增、编辑、撤题或替代定稿；批量填单借合并窗口聚合 | `/api/days/{day}/creative-plan` |
| `writing.submitted_for_review` | 草稿送校（含更正重送） | `/api/role-work/open` |
| `writing.proofed` | 校对完成，进入哈基米终审 | `/api/role-work/open` |
| `writing.approved` | 终审签发或 approve 自动桥接完成签发 | `/api/role-work/open` |
| `writing.assignment_overdue` | 已分配未领取任务跨过 `assigned_timeout_minutes`；每任务每阈值只发一次 | `/api/role-work/open` |
| `ops.incident` | 发布/采集可行动异常，例如长文 `awaiting_reconciliation`、发布任务 `failed`、采集车道停点或采集租约失效未交回 | `/api/role-work/open` |
| `video.delivery_ready` | 日报 `publish.json` 首次登记并自动创建至少一个四平台发布单；按业务日稳定键去重 | `/api/publisher/overview` |
| `website.sync_required` | X 长文确认发布、`web` 原创签发或日报视频首个平台 `published` 后，官网同步/发布台账新建；幂等重放不重复发 | `/api/website-blog` |
| `website.published` | 官网博客中英 canonical URL 登记并核验完成，关联任务签收 | `/api/website-blog` |
| `shop.price_changed` | 商城价格或库存发生真实变动（涨跌价、新上架、售罄/补货、下架）；首次基线不发 | `/api/shop-price-sentinel/daily-brief` |
| `webhook.ping` | 订阅连通性测试 | `/api/webhooks/deliveries` |

### 4.3 统一 POST payload

类型固定为 `yangmao.workbench.event`，`version:1`：

```json
{
  "type": "yangmao.workbench.event",
  "version": 1,
  "delivery_id": "whd-...",
  "event": "writing.submitted_for_review",
  "day": "YYYY-MM-DD",
  "subject": "writing.submitted_for_review:YYYY-MM-DD",
  "count": 10,
  "first_at": "<UTC RFC3339>",
  "latest_at": "<UTC RFC3339>",
  "entities": [
    {"id": "WH-...", "title": "稿件标题", "at": "<UTC RFC3339>", "body": {"handoff_id": "WH-..."}}
  ],
  "truncated": false,
  "pull_hint": "/api/role-work/open",
  "text": "草稿送校：YYYY-MM-DD 合并 10 条事件。"
}
```

`entities` 最多 20 条摘要，超出时 `truncated:true`；完整状态必须按 `pull_hint` 拉取。`subject` 是稳定折叠键，适配 Orca 的 `subject-from=body.subject`。

### 4.4 本机 Orca CLI 投递（本机团队首选）

`delivery_type:"orca_cli"` 让工作台在投递线程里直接调用本机官方 `orca` CLI，不经过 webhook URL，也不需要 Owner 手工 Copy URL。服务端使用 `std::process::Command::new` 逐参数执行，不经过 `cmd /c`、PowerShell 或 shell 拼接；可用 `YANGMAO_ORCA_CLI` 覆盖 CLI 路径（默认 `orca`），每次调用 15 秒超时强杀并进入既有 Outbox 重试。

适用范围边界：`orca_cli` 仅适用于本机 Orca，投递线程只能在本机调用官方 `orca` CLI 唤醒 Orca 可解析的 `bot:<name>`、`automation:<uuid>` 或 `session:<id>`；它不是通用 agent 通道。其他本机 agent 或外部系统继续使用 §4.6 通用 HTTP Webhook。以后若要接别的本机 agent（如 Alma、herdr 会话等），照同样模式新增一种 `delivery_type` 并在投递线程适配其 CLI；当前版本只实现 `http` 与 `orca_cli`。

目标与执行映射：

| `orca_target` | 投递命令 | 适用 |
| --- | --- | --- |
| `bot:<name>` | 先 `orca bot chats --bot <name> --json` 找到唯一 `home:true` 的 Home Chat id，再 `orca agent send orca_session_id:<home_chat_id> <text> --json` | 首选：直接唤醒本机岗位 Bot 的 Home Chat；独立服务进程不需要 `ORCA_TERMINAL_HANDLE` |
| `automation:<uuid>` | `orca automations run <uuid> --json` | 触发一张已配置好的 Orca 自动化卡；事件详情不在命令中传递，自动化应自行回读权威 API |
| `session:<orca_session_id>` | `orca agent send <id> <text> --json` | 精确投递到既有会话；裸 UUID 会补成 `orca_session_id:<uuid>` |

发给 Bot/Session 的门铃正文是简洁中文摘要，包含 `event`、`day`、`count`、`delivery_id`、`pull_hint`、摘要和前 5 个实体提示，并明确要求接收端回读权威 API。首次 `orca agent send` 一律不传 `--retry-request`；只有上一次超时或结果不明但 Orca 已返回 request UUID 时，后续重试才把那个 Orca UUID 传给 `--retry-request`。`--retry-request` 不是工作台的 `delivery_id`；若响应明确 `ok:false` 且 `error.data.effectsApplied:false`，说明没有生效，正常退避重试且不携带旧 request UUID。

AI 自助创建 4 岗本机订阅的推荐配置（按现场 Bot 名；只在 Owner/lead 授权配置生产订阅时执行）：

```bash
curl -sS -X POST http://127.0.0.1:8774/api/webhooks/subscriptions \
  -H 'Content-Type: application/json' \
  --data-binary '{"name":"工作台事件·校对","delivery_type":"orca_cli","orca_target":"bot:校对","enabled":true,"events":["writing.submitted_for_review"],"debounce_seconds":20}'

curl -sS -X POST http://127.0.0.1:8774/api/webhooks/subscriptions \
  -H 'Content-Type: application/json' \
  --data-binary '{"name":"工作台事件·写手","delivery_type":"orca_cli","orca_target":"bot:写手","enabled":true,"events":["plan.updated"],"debounce_seconds":20}'

curl -sS -X POST http://127.0.0.1:8774/api/webhooks/subscriptions \
  -H 'Content-Type: application/json' \
  --data-binary '{"name":"工作台事件·COO 哈基米","delivery_type":"orca_cli","orca_target":"bot:COO 哈基米","enabled":true,"events":["intake.closed","writing.proofed"],"debounce_seconds":20}'

curl -sS -X POST http://127.0.0.1:8774/api/webhooks/subscriptions \
  -H 'Content-Type: application/json' \
  --data-binary '{"name":"工作台事件·CEO SWE","delivery_type":"orca_cli","orca_target":"bot:CEO SWE","enabled":true,"events":["writing.approved","writing.assignment_overdue","ops.incident"],"debounce_seconds":20}'
```

验收口径：

```bash
curl -sS http://127.0.0.1:8774/api/webhooks/subscriptions
curl -sS -X POST http://127.0.0.1:8774/api/webhooks/subscriptions/<id>/ping
curl -sS 'http://127.0.0.1:8774/api/webhooks/deliveries?limit=30'
```

GET 应返回每条订阅的 `delivery_type:"orca_cli"`、`configured:true` 与完整 `orca_target`（无密钥）。不带请求体的 Ping 只验证 `orca status` 和目标可达性：Bot 通过 `orca bot chats --bot <name> --json` 核对能解析到唯一 `home:true` Home Chat，Automation 核对 `orca automations show <uuid>`，Session 核对 `orca agent show <id>`；它不会向岗位发消息。需要真实唤醒演练时必须显式 `POST {"live":true}`，并由 Owner/lead 授权，因为那会消耗 Bot Token。

### 4.5 Orca 自动化卡（HTTP Webhook 宿主）

已有的「工作台事件·岗位」Orca webhook automation 仍可作为 HTTP 接收宿主使用；它适合保留旧链路或比较投递语义，但创建/轮换 webhook URL 仍需要 Owner 在 Orca 卡上点 **Copy URL**。本机新接入优先使用上一节 `orca_cli` 直连，AI 不根据 hook id 拼 URL，不要求、不代收、不转发 webhook URL。

若确需新建 HTTP webhook 自动化卡，事件规则建议：

- 事件：`webhook.call`
- 精确过滤：`where="body.event = writing.submitted_for_review"`（或接收端实际订阅的事件）；不要用裸 `webhook.call`
- 折叠主题：`subject-from=body.subject`
- 固定在 bot 的 Home Chat（CLI 的 `chat`）串行办理：`--runs-in chat`
- 可加 `pick=body.text,body.event,body.day,body.count,body.pull_hint`；完整调用仍在 bot 文件夹/调用记录里

CLI 形状（按实际 bot 名替换；注意 shell 引号）：

```bash
orca automations create   --bot <岗位bot>   --name "工作台事件·送校校对"   --on 'webhook.call where="body.event = writing.submitted_for_review" pick=body.text,body.event,body.day,body.count,body.pull_hint subject-from=body.subject'   --runs-in chat   --enabled   --prompt '你是羊毛团写作交接链的校对。被 webhook 唤醒时，先按 pull_hint 或 http://127.0.0.1:8774/api/role-work/open 回读原任务，再按 yangmao-workbench skill 办理。delivery_id 只用于去重；重复唤醒先对账，不重复交付。'   --json
```

### 4.6 通用 HTTP webhook 宿主

非 Orca 的 agent 或外部系统一律走本通道；接收端也必须满足同一契约：

1. 收到 POST 后立刻持久化或入队，快速返回 2xx；不要在请求内同步跑长任务。
2. 只处理 `type`/`version` 匹配且 `event` 属于本端职责的事件。
3. 用 `delivery_id` 去重；失败重试与合并窗口会造成重复或批量投递，办理必须幂等。
4. 用 `pull_hint` 与 `entities` 回读原单，按当前状态决定动作；webhook 只是提醒，不是业务授权或状态真相。
5. webhook URL 不外传；跨机器接收优先 HTTPS，本机回环才可 HTTP。

### 4.7 旧写作交接 webhook 兼容

`GET/PUT /api/writing-handoff/notification-config` 仍保留，旧 payload 类型仍是 `yangmao.writing_handoff_notification`；旧链路仍按顶层 `recipient` 分流，既有 Orca 自动化可继续使用 `subject-from=body.recipient` 直到完成切换。`assigned_timeout_minutes` 仍控制看板未领取高亮，也作为 `writing.assignment_overdue` 的阈值。

已配置的旧角色 URL 会镜像成 `legacy-writing-handoff-<角色>` 订阅，**迁移副本默认停用**，避免旧推送与统一事件中心双发。确认统一事件订阅工作后，可在「设置 → 事件 Webhook」启用副本，并同时关闭旧推送或清除旧角色地址。旧配置中清除角色会删除尚未接管的停用迁移副本；已被用户显式启用的订阅不会被暗中删除。


## 5. 何时提 Issue

自检发现 API 缺失、契约不回读、配对/唤醒机制缺陷或发布链不能幂等恢复时，用 `scripts/report-issue.ps1` 提交自包含 Issue：工作台/扩展/视频/技能投 `ops`，官网/博客投 `web`。Issue 写清模块、角色、输入、实际响应、期望响应和证据；不得贴 webhook URL、Cookie、Token 或账号密钥。
