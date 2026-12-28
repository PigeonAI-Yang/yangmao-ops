# 入台自检与写作交接 Webhook 唤醒

本文回答三件事：我现在是不是连上了正确工作台、浏览器执行端是否可用、写作交接如何唤醒正确角色。除非任务明确涉及，不要把本文当作晨采、写稿或发布流程说明。

## 1. 四个目录的角色

| 目录 | 角色 | AI 使用纪律 |
| --- | --- | --- |
| `J:/PigeonYang/yangmao-ops` | 工作台代码、技能、CLI、检查脚本真源 | 改代码和文档只在这里或对应 worktree 进行；不要在生产运行目录改源码 |
| `J:/PigeonYang/yangmao-workspace` | 业务数据、晨采原件、视频/品牌工作区 | 可读写业务产物；不要把它当代码仓 |
| `J:/PigeonYang/yangmao-ops-runtime` | 解耦生产运行物（exe、前端资产、扩展、watchdog） | 通过 `scripts/deploy-runtime.ps1` 部署；不要手改后当源码提交。部署脚本保留全部 `background-sw-r*.js` 戳名文件，因为 Chrome 已注册 service worker 可能仍引用旧戳，不能用“最新几个 inactive”推断可删；同时每次部署单调递增 runtime-only `manifest.version` 并轮换 SW 文件名——Chrome 只有在扩展版本变化时才会于浏览器装载时重注册 unpacked MV3 worker，不要把运行态版本改回源码版本 |
| `J:/PigeonYang/yangmao-web` | `ymtuan.live` 官网代码仓 | 只做官网/博客代码工作；工作台故障和业务台账不写回这里 |

当前宿主配置样例是 `scripts/workbench-host.example.json`：数据库为 `J:/PigeonYang/yangmao-ops/state/ops.sqlite3`，业务站点根为 `J:/PigeonYang/yangmao-workspace`，运行资产在 `state/runtime/workbench/assets`。以现场实际配置为准，不把样例当权限证明。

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

   顶层 `state` 与 `worker.state` 是机检结论：`healthy` 表示最新 worker 心跳在 `worker.freshness_threshold_seconds`（当前 120 秒）内，`stale` 表示有 worker 记录但心跳停摆或时间不可读，`absent` 表示没有任何 worker 上报。该结论优先取最新 `engine="chrome"` 上报（`worker.selection_basis` 会标明），不让其他引擎的新鲜心跳遮住受管 Chrome 停摆。`workers[]` 中可用 `booted_at`/`last_seen_at` 核对具体 boot。配对令牌本身等同密码：页面和 API 都不应回显，AI 不索要、不记录、不转发。若完全没有 worker 或状态持续 `stale/absent`，先确认部署后的受管 Chrome 已完整重启一次；仍无心跳时打开本机 `/browser-extension` 维护页，先点 `重新加载扩展` 强制重注册，再按页面提示执行 `pair` 配对动作。配对动作只接受同源页面，不接受持有旧令牌自举。

3. **窗口与车道健康（有异常时）**

   ```bash
   curl -sS http://127.0.0.1:8774/api/browser-extension/window-health
   ```

   重点看 `posting.status`、`heartbeat_age_min`、`queued/inflight`、采集/关注车道的 `status` 与 `reason`。这只是只读聚合，不替代具体任务回执。

4. **角色工作入口**

   ```bash
   curl -sS http://127.0.0.1:8774/api/role-work/open
   ```

   返回跨日未完成 `assigned/claimed/delivered` 任务。每条含 `day`、`id`、`kind`、`title`、`state`、`next_action`、`next_role`、`detail_url`。只处理 `next_role` 等于本岗的任务；`writing_handoff` 字段存在时按写作交接原单继续。

5. **业务日与时区**

   `/api/days/:date` 的 `:date` 是北京时间业务日 `YYYY-MM-DD`。数据库与 API 时间戳多是 UTC RFC3339；北京时间 = UTC+8。判断“今天/到点/过窗/跨班”先换算，不用本机wall clock猜业务日。

## 4. 写作交接 Webhook 唤醒

### 4.1 工作台配置接口

```text
GET /api/writing-handoff/notification-config
PUT /api/writing-handoff/notification-config
```

PUT 形状：

```json
{
  "enabled": true,
  "assigned_timeout_minutes": 30,
  "webhooks": {
    "校对": "<校对 webhook URL>",
    "哈基米": "<哈基米 webhook URL>",
    "CEO": "<CEO webhook URL>",
    "写手": "<写手 webhook URL>"
  }
}
```

规则：

- `assigned_timeout_minutes` 只允许 1–480；默认 30，用于工作台 `assigned` 待领取高亮，不影响 webhook 推送。
- `webhooks` 以接收角色为键。PUT 中省略某角色表示保持不变；值为 `null` 表示清除；填入新 URL 表示轮换。
- 只支持 `http/https`。明文 `http` 仅允许本机回环地址；URL 不得带用户名、片段或控制字符。
- GET 不回显完整 URL，只返回 `configured` 与主机级 `target`。**完整 webhook URL 等同密码，不复制到聊天、Issue、日志或本文档。**
- 保存配置且 `enabled:true`、至少一个 webhook 已配置时，之前标记为 `disabled/unconfigured` 的待唤醒通知会重新排队；推送失败只影响通知行，不回滚已落库的写作交接。

配置文件由服务端保存在数据库旁的 `runtime/workbench/host/<db-stem>.writing-handoff-webhooks.json`。AI 不手改这个文件，统一走 PUT。

### 4.2 服务端实际 POST payload

类型固定为 `yangmao.writing_handoff_notification`，`version:1`：

```json
{
  "type": "yangmao.writing_handoff_notification",
  "version": 1,
  "id": "WH-...:submit_for_review",
  "text": "写作交接提醒：...",
  "action": "submit_for_review",
  "action_label": "送校校对",
  "recipient": "校对",
  "created_at": "<UTC RFC3339>",
  "request_key": "<写作原单编号>",
  "handoff": {
    "id": "WH-...",
    "day": "YYYY-MM-DD",
    "fact": "D-... 或素材卡号",
    "channel": "x",
    "review_revision": 1
  },
  "task": {"id": 123, "title": "... · 送校校对"}
}
```

动作标签映射：`submit_for_review=送校校对`、`record_proof=终审签发`、`sign_off=CEO 登记`、`ceo_register=正式交付`。接收端必须按顶层 `recipient` 分流，不按自由文本 `text` 猜。

### 4.3 Orca 自动化卡（推荐宿主）

每个角色创建一张 bot automation；不要把四个角色塞进一张无过滤卡。事件规则必须：

- 事件：`webhook.call`
- 精确过滤：`where="body.recipient = <角色>"`（角色逐字为 `校对`、`哈基米`、`CEO` 或 `写手`）
- 折叠主题：`subject-from=body.recipient`
- 固定在 bot 的 Home Chat（CLI 的 `chat`）串行办理：`--runs-in chat`
- 可加 `pick=body.text,body.action,body.handoff.day,body.handoff.fact` 让唤醒 prompt 只引用关键字段；完整调用仍在 bot 文件夹/调用记录里
- 不用裸 `webhook.call`，不用 `where="body.recipient exists"`，更不要用 `--runs-in new` 让每条通知开新会话

CLI 形状（按实际 bot 名替换；注意 shell 引号）：

```bash
orca automations create \
  --bot <角色bot> \
  --name "写作交接唤醒·校对" \
  --on 'webhook.call where="body.recipient = 校对" pick=body.text,body.action,body.handoff.day,body.handoff.fact subject-from=body.recipient' \
  --runs-in chat \
  --enabled \
  --prompt '你是羊毛团写作交接链的校对。被 webhook 唤醒时，只处理 recipient=校对 的事件；先读取事件中的 handoff/task，再从 http://127.0.0.1:8774/api/role-work/open 回读原任务，按 yangmao-workbench skill 的校对步骤办理。重复唤醒先对账，不重复交付。' \
  --json
```

对其他角色把 `--on` 中的角色、`--name` 和 prompt 同步替换。Orca 不提供打印 webhook URL 的命令；创建后让 Owner 在 Orca 卡上点 **Copy URL**，再由本人粘贴到工作台设置；若 Owner 选择 PUT，也应由本人在本机自行执行。AI 不根据 hook id 拼 URL，不要求、不代收、不转发 webhook URL。

### 4.4 通用 HTTP webhook 宿主

非 Orca 接收端也必须满足同一契约：

1. 收到 POST 后立刻持久化或入队，快速返回 2xx；不要在请求内同步跑长任务。
2. 只处理 `type`/`version` 匹配且 `recipient` 属于本端角色的事件；其他角色丢弃或转交，不办理。
3. 用 `id` 去重。工作台推送失败会按 5s、15s、60s、300s 退避重试；重复投递必须幂等。
4. 唤醒后用 `GET /api/role-work/open` 和 `handoff.id`/`task.id` 回读原单，按当前状态决定动作；webhook 只是提醒，不是业务授权或状态真相。
5. webhook URL 不外传；跨机器接收优先 HTTPS，本机回环才可 HTTP。

## 5. 何时提 Issue

自检发现 API 缺失、契约不回读、配对/唤醒机制缺陷或发布链不能幂等恢复时，用 `scripts/report-issue.ps1` 提交自包含 Issue：工作台/扩展/视频/技能投 `ops`，官网/博客投 `web`。Issue 写清模块、角色、输入、实际响应、期望响应和证据；不得贴 webhook URL、Cookie、Token 或账号密钥。
