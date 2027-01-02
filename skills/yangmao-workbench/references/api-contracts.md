# 工作台现行 API 合约

本文只记录 AI 常办的现行 API。路径中的 `:date` 都是北京时间业务日 `YYYY-MM-DD`；所有调用都打 `http://127.0.0.1:8774`，JSON 请求必须带 `Content-Type: application/json`。写完必须重新 GET 原对象核对。

## 晨采与总览

| 目的 | 调用 |
| --- | --- |
| 晨采一屏总览 | UI `http://127.0.0.1:8774/?view=morning`；API `GET /api/days/:date/morning-overview` |
| 读取晨采原件 | `GET /api/days/:date/morning-overview-artifact/:kind`；有效 `kind` 固定为 `hn-scan`、`nodeseek-info-scan`、`nodeseek-carpool-scan`、`v2ex-scan`、`linux-do-scan`、`reddit-w2`、`telegram` |
| X 六名单交接投影 | `GET /api/days/:date/morning-x-lists`；`POST` 同路径只供 `actor:"采集"` 签收本地原件并重投影，不是 AI 常规派单入口 |
| X 名单 intake | `POST /api/x-list-intake`；AI 常用 same-host 动作 `summary/grant/grant_reserved/continue`，`claim/batch/heartbeat/finish` 属已配对扩展执行端，不用 AI 手动重放 |
| W1 来源状态 | `GET /api/days/:date/morning-w1` |
| W1 漏班补缺 | `POST /api/days/:date/morning-w1`，body `{action:"catch_up"}`；仅当响应 `automatic.catchup_available:true` 且本日获 Native 接班许可时有效 |
| W1 修复重读 | `POST /api/days/:date/morning-w1`，body `{action:"repair","groups":["<w1_groups.id>"],"actor":"采集","reason":"<为什么原回执是读取器缺陷>","allow_access_stop_retry":false}`；`allow_access_stop_retry` 省略等同 false，只重排已结账的 `partial/not_read` 组。登录、拒绝、验证、401/403/407/429 证据不能用它绕过。仅当人工核对旧停点已失效时，才可对个别 `protected_stop` 组显式传 `allow_access_stop_retry:true`；每组重试仍由正式读取器重新取证 |
| W1 静态 JS shell 渲染补跑 | `POST /api/days/:date/morning-w1`，body `{action:"render","groups":["<w1_groups.id>"],"actor":"采集","reason":"<为什么要补跑渲染>"}`；只接受已结账、HTTP 200、静态正文不足且保存原件被服务端判定为 SPA/JS shell 的 `partial` 组。登录/验证、401/403/404/407/429、DNS/TLS/传输失败、非 shell 正文都不是候选；重复调用对在途渲染单幂等返回 `already_active`，终态单按同一组重排；该动作只复核已结账证据，可用于前一业务日补跑，不受“仅本日开班”限制 |
| W1 render intake | `POST /api/w1-render-intake`（大请求上限 8MB）；`next/claim/finish` 属已配对受管 Chrome 扩展执行端，AI 只可用 same-host `summary` 查看渲染单 |
| Forum / Reddit intake | `POST /api/forum-reddit-intake`（大请求上限 24MB）；AI 常用 same-host 动作 `summary/grant/repair/set_ownership`，`next/claim/finish` 属已配对扩展执行端 |

X 名单领取租约由服务端权威结算：claimed/capturing 超过 deadline、15 分钟无进展，或同一浏览器实例的新一代扩展 worker 在领取后启动，都会结算为 `undelivered`、写 `finished_at`、清空活动 lease 并释放串行位；提前失活/孤儿单的回执 reason 是 `lease_heartbeat_expired`。扩展的 `heartbeat` 只在 `progress` 前进时续租，同序号返回 `renewed:false`。操作岗撤销或租约失活后，只有在确认属于采集通道中断时才用 `continue` + `expected_receipt_sha256`（当前 undelivered 回执散列）显式补缺；服务端会把 `finished_at` 或回执 `revoked_at/settled_at` 转入 prior attempt，重排后由 `batch_base` 接着原断点批次编号继续上行。不要用 SQL 改单，也不要重新 `grant` 同日同名单。

`morning-overview` 响应按 `groups[].lanes[]` 给出 X 六名单、论坛/Linux DO/V2EX、W1、Reddit、GitHub 和其他来源；每条 lane 有 `status`、`items`、`updated_at`、`reason`、`receipt`、`control_href` 与 `action_available`。`receipt` 可能是上面的 artifact href，也可能是 `/api/days/:date/native-material/<sha>` 或 `null`；NodeSeek 的完整原件列表在 `extra_receipts[]`。不要用 SQLite 猜晨采状态。

W1 Native 读取器会直接跟随至多 4 次 HTTPS 跳转（不携带 Cookie/登录态），优先协商 gzip/deflate；压缩网络上限 1 MiB、解压后正文上限 4 MiB。旧页面标题只作为身份证据：标题完全匹配时 `reader_state:"captured"`；标题已变化但当前页是实质非错误 HTML 时记为 `captured_marker_unconfirmed`；新恢复/新登记来源无历史标题时记为 `captured_bootstrap`。后两者仍是透明实读证据，不是伪造的历史标记。静态正文不足、错误页、登录/验证/拒绝或超出上限仍保持 `partial`/`not_read`/停点，不放宽验收。静态读取确认为 SPA/JS shell 且无保护性停点的组，会自动或由 `render` 动作进入受管 Chrome 只读渲染车道；扩展交回标题、可见正文、最终 URL 与渲染后 HTML，服务端仍按同一 W1 标记/正文/错误页口径裁决。渲染后实质可读的组记 `outcome:"read"`、`mode:"managed_chrome"`，`original` 指向渲染 capture 原件；仍不足或失败时保留原 `partial`/停点，证据挂在 `result.render`，执行单状态挂在 `groups[].render_job`。渲染 capture 同样可用 `/api/days/:date/native-material/<sha>` 核验。个别页面图标/标识里 UTF-8 编码的 Latin-1/C1 mojibake 不再被误判为二进制原件；NUL 等 C0 控制字符仍会判为二进制控制字符。

W1 Native 读取器的传输层失败（TLS/DNS/连接不可达，如 OS Error 12029）按 `morning_w1_loss` 的 `transport_max_attempts` / `transport_retry_interval_ms` 有界重试，只重试 `transport_failed`，不重试登录墙、拒绝、404 等静态结果。重试耗尽仍失败时保留 `outcome:"transport_failed"`，并附 `failure_class:"external_site_unreachable"`、`failure_scope:"external_site"` 与 `transport_retry{policy_version,attempts,max_attempts,interval_ms,exhausted:true,recovered:false,errors[]}` 作为外部站点不可达证据（不记为执行体故障）；重试后在后续尝试成功时按原口径记 `read`/`partial`，仅在 `attempts>1` 时附 `transport_retry{...,exhausted:false,recovered:true,prior_errors[]}`；首次即成功不加重试注记。旧的无 `transport_retry` 证据的 `transport_failed` 不满足外部停点裁定，仍按未读 fail-closed。

`GET /api/days/:date/morning-round` 的 `native_production_complete` 与 `selection_allowed` 由同一业务日 `morning-overview` 的 21 条车道实况派生：21 条全部 `healthy` 时为 `true`；`production_completeness.incomplete_lanes[]` 列出仍未健康的 lane、状态和原因。唯一解耦路径是 W1 外部站点静态停点损耗裁定：当除 W1 外其余 20 条车道全部 `healthy`、W1 全部组已结账（`state='settled'`）且 `automatic_state='accepted'`、无 `partial` 组、非 read 组全部带可核外部站点停点证据且读覆盖与停点占比都在 `morning_w1_loss` 策略阈值内时，`complete`/`selection_allowed` 为 `true`：W1 从 `incomplete_lanes[]` 移入 `adjudicated_lanes[]`（保留原 `status`/`reason`、`external_stop_count`、`external_stop_kinds`、`external_stop_groups[]` 停点组清单、`outcomes` 原始计数与 `policy`），完整损耗报告在 `production_completeness.w1_attrition_adjudication`（`task:"morning_w1_loss"`、`eligible`、`applied`、`blocked_conditions[]`、阈值与 `policy.version`）。可核外部停点仅四类：`protected_stop`（`prior_hold.reason:"protected_stop"` 且有 401/403/407/429 或 blocked 证据）、`challenge`（HTTP 200 登录/验证页）、`not_read` 且 `http_not_read` 的 404/410、`transport_failed` 且 `failure_class:"external_site_unreachable"` 且重试已耗尽（`attempts == max_attempts`、`exhausted:true`）。任何未达条件——`enabled:false`、组未结账、有 `partial`、存在无证据/未知非 read 组、读覆盖低于 `min_read_permille`、停点占比高于 `max_external_stop_permille`、自动执行非 `accepted`、其他车道未健康或车道不足 21 条——都 fail-closed 保持 `complete:false`/`selection_allowed:false`。裁定只改整班可用素材判定，不改写 `w1_groups.result` 的原始 outcome、停点组或 `morning-overview` 的 W1 车道状态/原因。不要用旧字段常量或单一来源状态推断整班完成。

W1 损耗裁定与重试策略参数：`GET /api/task-admin/morning_w1_loss/parameters` 返回 `defaults`、`latest`、`history` 与 `limits`（默认版本 0）；同一路径 `PUT` 接受 `{"action":"save","expected_version":0,"actor":"实际办理人","reason":"依据","parameters":{...}}` 或 `{"action":"restore_defaults",...}`。`parameters` 字段与默认值：`enabled:true`、`min_read_permille:950`（允许 900–1000）、`max_external_stop_permille:50`（允许 0–100）、`transport_max_attempts:3`（允许 1–4）、`transport_retry_interval_ms:1500`（允许 0–5000）。`enabled:false` 恢复“21 条车道全部 healthy 才算完成”的严格判定；`min_read_permille` 越高越严，`max_external_stop_permille` 越低越严；阈值按精确比例比较（`read_groups*1000 >= groups_total*min_read_permille` 且 `external_stop_count*1000 <= groups_total*max_external_stop_permille`，报告里的 `read_permille`/`external_stop_permille` 只是向下取整展示值），边界外 fail-closed。修改即时生效：下一组 W1 读取使用最新重试次数/间隔，下一次 `morning-round` 读取使用最新裁定阈值。

Forum/Reddit 的 `grant` 只重授 `failed` 单；已经形成 `received` 捕获但覆盖证据本身证明执行体缺陷时，使用 `{action:"repair","day":"YYYY-MM-DD","source":"<source>","actor":"采集","reason":"<原回执缺陷证据>"}`。修复只有两类 fail-closed 入口：分页论坛来源必须由服务端按列表顺序复核出「原 capture 声称 `window_proven:true`，但最后一条带时间的列表行仍晚于窗口起点」；Reddit 来源必须满足原 capture `window_proven:false`，且每条带时间的 listing 帖都严格晚于窗口终点（说明滚动根本没有进入目标窗口，而不是目标窗口内只有部分证据）。修复清空的是执行单回执并重新排队，不改写或删除原 capture/材料，原 raw id 会写入 `repair_requeued` 事件与新 stage 的 `repair_of_raw`。健康捕获、已有窗内/窗前证据的真实部分覆盖、访问停点都不能用此动作洗成重采。Reddit listing 页可附带 `expansion{count,oldest,rounds,scrolls,stable,stop_reason}` 滚动诊断；它只是覆盖证据观测，不改变 `coverage` 判定。

Forum/Reddit 的持续归属用 `set_ownership` 登记，防止每天漏签单日 `native-forum-w2-release.json` 后整组车道静默不开班：

```json
{"action":"set_ownership","effective_day":"YYYY-MM-DD","owner":"workbench","confirmed_handoff":true,"actor":"实际办理人","reason":"唯一执行者与无在途请求的依据","expected_version":0}
```

`effective_day` 必须是尚未到 07:30 的未来班次；它不能追溯授权当天。`owner` 为 `workbench` 或 `legacy`；交回旧采集时用 `owner:"legacy"`。`confirmed_handoff:true` 是硬前置，表示统筹/原采集已确认唯一执行者且旧边或新边无未决请求。持续记录固定覆盖 9 条受管来源（Linux DO、4 个 V2EX 节点、4 个 Reddit 板块），不接管 HN 或 routine-search。`summary` 的 `ownership.current/latest/continuous_authority` 是读回口径；`GET /api/days/:date/morning-round` 的 `release_state.authority_kind` 会区分 `continuous` 与单日原件 `single_day`，单日签署文件始终优先。已有授权/采集单的生效班次禁止换人或覆盖版本。当天已开班后的恢复仍用逐源 `grant`，不要用 `set_ownership` 伪造本班授权。

## 商城行情哨兵与每日福利摘要

`shop_price_sentinel` 是商城 `shop.ymtuan.live` 的 0-Token 只读行情哨兵：服务端用 Rust HTTP 轮询公开无鉴权 JSON，不占浏览器、不用账号密钥、不消耗大模型 Token。首次冷启动只写入全量基线；从后续巡检起，价格涨跌达到阈值、新上架、售罄/补货、连续两次全量成功巡检均缺席的下架才落 `shop_price_changes` 并发射 `shop.price_changed` Webhook。`order_sold` 递增、`"充足" ↔ "一般"` 库存文案和低于阈值的价格抖动都不是业务变动。上游 401/403/429/Cloudflare/5xx/超时/网络失败会落 `blocked` 或 `error` 并保留旧快照，绝不清空商品或误报全站下架。

### 1. 状态与手动复查

```text
GET  /api/shop-price-sentinel
POST /api/shop-price-sentinel/check
GET  /api/shop-price-sentinel/daily-brief?day=YYYY-MM-DD
```

- 三个端点都遵守 same-host 保护；不要用它们代理外部访问。
- `GET` 返回 `running/running_detail`、`parameters`、`schedule.next_due_at`、`latest_run`、`counts`、近 7 天 `recent_changes` 与当前 `snapshot` 摘要。`latest_run.status` 只有 `ok/error/blocked`；`trigger` 为 `scheduled/manual`。
- `POST /check` 是异步手动复查：接受后立即返回当前状态和 `manual_check.accepted:true`；已有巡检时返回 `accepted:false/already_running:true`，不叠跑。完成后重新 `GET` 状态。
- 后台时钟按参数间隔触发；`enabled:false` 只关闭自动巡检，不禁止显式手动复查。

### 2. 运行参数

`GET/PUT /api/task-admin/shop_price_sentinel/parameters` 沿用统一任务参数信封（`defaults/latest/history/limits`，PUT 带 `action/expected_version/actor/reason`）。字段与默认值：

```json
{
  "enabled": true,
  "base_url": "https://shop.ymtuan.live",
  "interval_minutes": 60,
  "min_delta_cents": 100,
  "flagship_keywords": ["GPT Plus", "Claude pro", "Gemini", "Cursor", "Grok"]
}
```

约束：`interval_minutes` 15–1440；`min_delta_cents` 1–100000；`flagship_keywords` 1–10 个非空且大小写去重后的关键词；生产 `base_url` 必须是 HTTPS 域名，只有本地测试允许 `http://127.0.0.1[:port]`，不允许路径、查询、用户信息或 fragment。保存后下一巡检生效。

### 3. 每日福利摘要契约

`GET /api/shop-price-sentinel/daily-brief?day=YYYY-MM-DD` 的 `day` 是北京时间业务日；省略时取当前北京时间日期。

- 当日有真实变动：返回 `mode:"price_change"`、`changes_count`、按降价优先排序的 `changes[]` 和可直接复用的 `summary`。每条带精确分值 `old_price_cents/new_price_cents/delta_cents/delta_pct_bp` 与 `display_name/display_category/summary`。
- 当日无变动：返回 `mode:"flagship_rotation"`，按 `day` 对匹配 `flagship_keywords` 的真实在售快照做确定性轮播，输出 `rotation` 与一个 `item`（真实 `price_cents/price_text/stock_state/stock_label`）。优先选择有货商品；没有任何匹配快照时 `item:null`，摘要明确“不编造价格”。
- 所有买方摘要都会去除 `合租/拼车/代充/分销`、URL 和 QQ 群号；复用前仍按发布渠道自身风控复核，不要把原始商品名未经 `display_name` 直接贴到公开内容。
- 价格字符串如 `"135.85"` 已精确转为分值整数；比较、排序和前端显示都用 `price_cents`，不要自行用浮点重算。

## 清单、铸槽与存稿

### 1. 每日清单绑定是硬前置

- `GET /api/days/:date/creative-plan` 读清单行，`plan_item_id` 与 `plan_item_version` 以响应为准。
- `GET /api/days/:date/draft-slots?channel=<channel>&fact=<fact>` 返回某稿可绑定/已绑定的有效清单行。
- 保存草稿、送校、审核、排期都会验证清单绑定。不要用旧稿体只发 `title/body/expected_revision`。

### 2. 铸造独立稿槽

`PUT /api/days/:date/draft-slots` 有两种互斥模式。这个端点对 Content-Type 做精确检查，必须发送 `application/json`（不要加 charset 或其他参数）。

**素材卡模式（默认，建议显式写）**：

```json
{
  "channel": "x",
  "mode": "card",
  "source_day": "<YYYY-MM-DD>",
  "source_key": "P-<yyyymmdd>-01",
  "plan_item_id": "<清单行 id>",
  "plan_item_version": 1
}
```

- `source_key` 是真实 `P-` 事实卡或可写 `C-` 候选；不能传 `D-` 独立稿号，也不能传 `E-` 外部来源键。
- 卡号一律按去掉首尾空白的规范编号处理：`source_key` 与 `source_day` 两端的空白先归一再校验，落库的 `drafts.source_key`、`slot_source` 与冻结 `source` 都是规范编号；池文件写成 `### P-<日>-01 ｜ 标题` 时早先入台的快照把 ｜ 前的空格存进了卡号，这类存量脏快照也能按清单 `materials` 的无空格编号铸槽（`import` 重跑会把这批卡号洗成规范编号）。去空白后同一编号在同一份快照里出现两次即撞号，整单拒绝，绝不择一。
- `writable:false` 的来源是硬闸（例如仍处 watch、未 ready 或已不可领的候选）；跨日不是绕过闸门的办法。
- 返回 `key` 形如 `D-<yyyymmdd>-0001`。同来源同渠道已有零版本空槽时幂等复用；空槽写入首版后，再铸才会得到下一篇的独立稿号。

**外部/无卡直出模式**：

```json
{
  "channel": "x",
  "mode": "external",
  "source_kind": "x_raw",
  "source_ref": "https://x.com/example/status/1234567890123456789",
  "plan_item_id": "<materials 为空的清单行 id>",
  "plan_item_version": 1
}
```

- 必须显式 `mode:"external"`，且不能携带 `source_day/source_key`。
- `source_kind` 为 2–40 位小写字母/数字/下划线，须以字母开头；`source_ref` 是真实原始引用或 URL，最长 1500 字。
- 目标清单行 `materials` 必须为空；已列素材卡的选题必须回到原卡铸槽。
- 返回冻结 `source`/`slot_source`；同一来源下同渠道仍可写多篇，空槽幂等规则与素材卡一致。
- 无卡长文已有一键交付包导入入口 `python -X utf8 scripts/article-delivery-import.py`：它按上述两种模式铸槽或复用原稿，再把 `FINAL-TEXT.md` + `cover/cover-21x9.*` + `images/` + `hook-x.txt` 一次性送进 `POST /api/days/:date/drafts/:fact/x_article/markdown`，用法与旗标见 [publishing-and-video.md](publishing-and-video.md#x-长文发布链)。

### 3. 保存草稿

`PUT /api/days/:date/drafts/:fact/:channel`，`channel` 仅 `web`、`x`、`x_article`、`x_thread`、`social_card`。这个端点同样要求 Content-Type 精确为 `application/json`。

普通短帖/长文/网站稿：

```json
{
  "title": "稿标题",
  "body": "正文全文",
  "expected_revision": 0,
  "plan_item_id": "<清单行 id>",
  "plan_item_version": 1
}
```

- 新建 `expected_revision:0`；改稿填当前 rev。标题最长 300 字，正文最大 128KiB。
- X 短帖可加 `attachment_ids`（有序媒体 id 数组）或 `layout`；二者不能同时传。串帖不使用 `body`，改传：

```json
{
  "title": "串帖标题",
  "segments": [{"body": "第 1 段", "media_ids": []}],
  "expected_revision": 0,
  "plan_item_id": "<清单行 id>",
  "plan_item_version": 1
}
```

  串帖 2–25 段，每段最多 4000 字、最多 4 个不重复媒体 id；正文首尾不得空白，媒体 id 是上传内容的 64 位小写 SHA-256 hex；不能同时传 `body/layout`。
- 保存成功返回新 `revision`；版本冲突时重读，不覆盖。
- 媒体上传走 `POST /api/days/:date/media/:fact`，读取 `GET /api/days/:date/media/:fact/:id`。

## social_card 图文包与取件台

`social_card` 是小红书 + 抖音图文的统一手工交付渠道。工作台只管理文案、卡片图、ZIP 取件和人工发布状态；**严禁**对 `xiaohongshu.com`、`creator.xiaohongshu.com`、`douyin.com`、`creator.douyin.com` 做自动发帖、自动填表、模拟点击、模拟登录或定时发射器。

### 1. 写稿与审稿链

- 清单载体含「小红书」「抖音」或 `social_card` 时绑定 `social_card` 稿。保存仍走 `PUT /api/days/:date/drafts/:fact/social_card`，除 `title/body/expected_revision/plan_item_id/plan_item_version` 外可带 `tags`（字符串数组）与 `cards_meta`（P1–P6 卡片主标/副标/要点 JSON 数组）。保存同步落入 `social_card_packs`，`source_fact` 记录原稿事实键。
- 写作交接仍走统一 `writing-handoff`：图文写手 `submit_for_review` → 校对 `record_proof` → 哈基米 `sign_off`。签发后服务端复用统一事件 `writing.submitted_for_review` / `writing.proofed` / `writing.approved`，其中签发事件接收岗位为「平面设计师」，并派发 `kind=image` 的图文卡片设计任务；不会创建 X/web 自动发布单。
- `social_card` 不进入 publish/calendar 自动发布链。公开发布事实只能由站主手工完成后用 `manual-status` 或选题反馈登记。

### 2. 风控硬闸门

保存、送校、签发与 `POST/PUT /api/social-cards*` 都执行同一硬闸门；失败返回中文 `400/422`，错误文案包含字段名与命中词：

- `title` 非空且最多 40 字符；`body + tags` 按发布渲染合计最多 1000 字符。
- 标题、正文、标签、`cards_meta` 全部扫描：禁止 `http://`、`https://`、`www.`、`ymtuan.live` 和网址形态域名；但 `SOUL.md`、`MEMORY.md`、`Node.js`、`Qwen-Image-3.5`、`FLUX 3`、`$0.012`、`1.55 万星` 等技术文件名、版本号和数字必须放行。
- 禁止联系方式/导流词：`微信`、`微信号`、`VX/vx`、`QQ/qq群`、`绿泡泡`、`地球号`、`企鹅/企鹅号`、`进群领`、`加群`、`二维码`、`扫码`、`戳主页进站`。
- 禁止灰产/绝对化触发词：`薅羊毛`、`白嫖`、`薅秃`、`拼车`、`合租`、`代充`、`发卡`、`全网最低`、`100%赚钱`、`稳赚`、`必看神级`。
- 沿用 `validate_no_verification_tags`；内部核验标签只能放随稿 `verification-notes.md`，不能进标题、正文、标签或卡片文案。

### 3. 取件 API

```text
GET  /api/social-cards?day=YYYY-MM-DD
POST /api/social-cards
GET/PUT /api/social-cards/:id
POST /api/social-cards/import-dir
POST /api/social-cards/:id/attach-images
GET  /api/social-cards/:id/images/:index
GET  /api/social-cards/:id/download.zip
POST /api/social-cards/:id/manual-status
```

- `GET` 返回 `summary.total/ready_count/xhs_published_count/douyin_published_count/daily_target` 与 `items[]`；每个 item 含 `title_chars`、`rendered_chars`、`images[]`（有序、`width/height/mime/url`）和双平台状态。
- `POST /api/social-cards` 最小 body：`{"day":"YYYY-MM-DD","slug":"01-topic-slug","title":"...","body":"...","tags":["#AI工具"],"cards_meta":[]}`。`PUT` 可只传要改的字段，服务端先合并现状再整体校验；`status` 不能由文案接口直改，只能由写作交接与挂图流程流转。已进入送校/校毕/签发/可取件状态的包不能用文案接口直改，必须保存 `social_card` 草稿新版重新送校；这会把包状态安全退回 `draft`，避免绕过终审。
- `POST /api/social-cards/import-dir` 默认扫描 `J:\PigeonYang\yangmao-assets\social-cards\<day>\`；body 只需 `{"day":"YYYY-MM-DD"}`，调试时才显式传 `root`。每个子目录读取 `copy.md`（`**标题**` / `**正文**` / `**标签**`）并按 `p1.png`、`p2.png`…数字顺序挂图；导入成功即 `ready`，重复执行按 `(day,slug)` 幂等覆盖文案与图序，响应逐项列出无法导入目录的中文原因。
- `POST /api/social-cards/:id/attach-images` 支持本地路径绑定：`{"paths":["J:/…/p1.png","J:/…/p2.png"]}` 或 `{"images":[{"path":"…"}]}`；也支持 base64 上传：`{"files":[{"name":"p1.png","data_base64":"…"}]}`。文件必须存在、非空、PNG/JPEG/WebP 可识别、宽高比 `0.75 ± 0.04`（如 1080×1440）；任一不合格整批拒绝。已签发包挂满至少 1 张后进入 `ready`。
- `GET /api/social-cards/:id/download.zip` 实时打包：图片命名固定 `01-p1.png`、`02-p2.png`…（扩展名随真实 MIME），最后附 `copy.txt`（标题 + 空行 + 正文 + 空行 + 标签）。下载后必须抽核对文件顺序与字节，手机/电脑上传不得靠文件管理器猜顺序。
- `POST /api/social-cards/:id/manual-status`：`{"platform":"xhs","published":true,"url":"可选笔记 URL"}` 或 `{"platform":"douyin","published":false}`。`xhs` 与 `douyin` 独立写入/清空 `*_published_at` 与 `*_note_url`，可反复撤销，刷新不丢。`url` 只是人工备注，不触发任何平台访问。

### 4. 设计师挂图命令

设计师完成 `kind=image` 的图文卡片设计任务后，把 3:4 图落到当日目录，优先让服务端扫描纳管：

```powershell
curl.exe -sS -X POST "http://127.0.0.1:8774/api/social-cards/import-dir" `
  -H "Content-Type: application/json" `
  -d '{"day":"YYYY-MM-DD"}'
```

只需给已建包补图时，用真实 id 显式绑定有序路径（顺序即上传顺序）：

```powershell
curl.exe -sS -X POST "http://127.0.0.1:8774/api/social-cards/<id>/attach-images" `
  -H "Content-Type: application/json" `
  -d '{"paths":["J:/PigeonYang/yangmao-assets/social-cards/YYYY-MM-DD/01-slug/p1.png","J:/PigeonYang/yangmao-assets/social-cards/YYYY-MM-DD/01-slug/p2.png"]}'
```

站主取件只打开 `http://127.0.0.1:8774/?view=social-cards`：切日期、看 `今日可取件 X / 5 篇`、点缩略图灯箱检查、复制标题/正文+标签/全部、下载 ZIP，然后到小红书/抖音客户端手工发布；发布后只点对应「已发」按钮登记。

## 写作交接、审稿与签发

统一端点：

```text
GET/POST /api/days/:date/drafts/:fact/:channel/writing-handoff
GET     /api/days/:date/writing-handoff
GET     /api/days/:date/writing-handoff/:id
```

POST 的动作枚举为 `submit_saved`、`submit_for_review`、`resubmit_for_review`、`record_proof`、`sign_off`、`ceo_register`。action schema `deny_unknown_fields`；不要夹带额外字段。`actor` 必须与步骤角色完全一致，否则 409：写手/校对/哈基米/CEO。

### 1. 写手送校

通用动作：

```json
{
  "action": "submit_for_review",
  "actor": "写手",
  "request_key": "<唯一原单编号>",
  "revision": 1,
  "title": "<与已保存版本逐字一致>",
  "body": "<与已保存版本逐字一致>",
  "source_task": 123,
  "layout": null,
  "media_ids": ["<已保存图序>"],
  "material_refs": ["<材料引用>"]
}
```

`source_task` 是服务端链绑定使用的数值来源编号；从原写稿任务、送校入口或自动桥接给出的值照抄，不自行编造。硬校验：送校版本必须是最新版；标题/正文/图序必须与已保存版本一致；X 长文标题过内容闸；X 普通短帖按当前规则必须满足最少配图（引用/回复关系稿例外）；文本不得含内部核验标签。`request_key` 幂等：同键同版本同内容重发返回原单；同键换内容/版本会 409，改正稿用 `resubmit_for_review` 和新编号。

X 短帖另有 `submit_saved` 快捷动作，服务端直接读取已保存版本、清单绑定和图序：

```json
{"action":"submit_saved","actor":"写手","revision":1,"material_refs":["P-..."]}
```

它只适用于当前 X 短帖试点规则：渠道必须 `x`、业务日不早于 `2026-12-16`、`material_refs` 非空，且存在同版本有效清单绑定；不满足会 409。其他渠道仍用通用 `submit_for_review`。

### 2. 校对一步登记

```json
{
  "action": "record_proof",
  "actor": "校对",
  "handoff_id": "WH-...",
  "expected_revision": 1,
  "hard_errors": [],
  "fact_bottom_lines": ["事实底线…"],
  "scope": "全文、标题、配图与原始材料",
  "checked_media": ["<实际核过的媒体 id>"],
  "evidence_refs": ["<证据位置/链接/材料引用>"],
  "actual_result": "proofread",
  "reason": null,
  "repair_notification_only": false
}
```

服务端在同一事务内补齐送校任务领取/交付包并推进到哈基米终审；不需要先手工跑两遍 role-work 领单交包。`actual_result` 不能是 `not_proofread/unverified/unknown` 却登记成无硬错。已登记的同形状 proof 幂等返回；不同内容不能覆盖。`repair_notification_only:true` 只补发哈基米通知，不改校对事实。

### 3. 哈基米终审签发

```json
{
  "action": "sign_off",
  "actor": "哈基米",
  "handoff_id": "WH-...",
  "expected_revision": 1,
  "final_revision": 2,
  "title": "<最终版标题>",
  "body": "<最终版正文>",
  "change_category": "wording",
  "basis": "依据校对两栏复核定稿",
  "signed_scope": "X 短帖正文与配图",
  "audience": null,
  "cover_text": null
}
```

硬校验：终版必须是当前最新版且不早于送校版；标题/正文与已保存终版一致；X 短帖图序不得相对送校版变化；有硬错未修或新增实质事实未回核会被拒。成功后服务端在同一事务内完成终审任务交付、自动 approve（若该版尚无审定）、CEO 登记、正式交付闭环和发布单领取，链状态推进到 `registered/formal_handoff`，发布单通常为 CEO `claimed`。x_thread 的 canonical 正式交付单为 `kind="thread"`，publish 单保持 dispatcher=哈基米、assignee/publisher=CEO 的分离形状；x 与 x_article 仍走各自既有排期/发布闸。

`web` 渠道签发后的正式交付按官网原创闭环登记：`delivery_kind` 是 `web`，服务端同事务创建 `website_publish` 发布任务，并在 `website_publications` 建立 `pending_sync` 台账。任务与台账都不表示网页已经上线；公开链接仍须按下文官网博客台账人工登记并核验。

X 短帖签发有额外硬闸：`sign_off` 与 workflow `approve` 之前，终审必须先实质改稿并用 `PUT /api/days/:date/drafts/:fact/x` 落盘新版。`rev<=1` 一律 409 `x_short_rev1_approve_forbidden`；若已送校且签发/approve 版本不超过该稿最新 `writing_handoffs.review_revision`，也一律 409 `x_short_coo_rewrite_required`。没有 `override` 参数或例外身份；重复 PUT 相同标题、正文与附件不会空涨 `revision`，不能借此绕过。合法路径是保存 `rev > review_revision` 的真实终审新版后再签发/approve。

`POST /api/days/:date/drafts/:fact/:channel/workflow` 的 `approve` 是双入口之一（workflow 本身不按 writing-handoff 那样做角色硬校验，因此不要用匿名/错角色调用绕开签发纪律）：

```json
{"action":"approve","revision":2,"note":"终审签发覆盖审定实质","actor":"哈基米"}
```

如果终稿未经 `sign_off` 而直接 approve，后端会尝试自动补齐同一交接闭环；但 X 短帖同样先受上述两层硬闸约束，`rev<=1` 或未超过最新送校版会直接 409，不会写入 `draft_reviews`，也不会补建交付/发布单。操作者优先走 `sign_off`；approve 后必须回读 writing-handoff/role-work，发现自动桥接未成立时停在原单对账，不另造链。

### 4. CEO 登记（只作手动兜底）

自动交接失败时，系统会建 assigned 态 CEO 登记任务并通知 CEO。只有读到这个兜底状态才使用：

```json
{
  "action": "ceo_register",
  "actor": "CEO",
  "handoff_id": "WH-...",
  "expected_revision": 2,
  "target_platform": "X",
  "existing_authorization": "<既有授权依据>",
  "receipt_ref": "<签收/包证据>",
  "receive_package_owner": "CEO"
}
```

前置是签发版未变、正式包已由指定接收人签收。已 `registered` 或 publish 已 claimed 时不要再调它。

## 官网博客发布与同步台账

工作台只登记官网公开事实、任务闭环和只读核验结果；不向 `yangmao-web` 写文件、不执行官网部署。

```text
GET  /api/website-blog?day=<YYYY-MM-DD>&status=<pending_sync|zh_published|published|all>&limit=<1-500>
POST /api/website-blog/backfill-x-articles
POST /api/website-blog/:id/record
POST /api/days/:date/role-work/:id/website-publish
GET  /api/website-blog/freshness?refresh=1
```

### 1. 台账与任务来源

`website_publications` 一行表示一篇官网博客的双语公开闭环：

- `source_kind="web_original"`：`web` 渠道签发后自动登记，并关联 `role_work.kind="website_publish"`。
- `source_kind="x_article_sync"`：X 长文在 canonical 发布链确认已有公开原帖后自动登记，并关联 `role_work.kind="website_sync"`。canonical `outcome()`、薄壳 Python 直写后的 Rust 收口即时补派生、业务时钟近 30 个业务日漏账补扫共用同一幂等入口。这个派生不阻塞 X 发布；同一 `(day,fact,x_article)` 幂等，重复确认不会重复建单或重复发事件。
- 日报视频 `/videos` 使用独立的 `website_daily_video_syncs` + `website_daily_video_sync_platforms` 台账，不复用 `website_publications`：任一 `daily_video_publish_jobs` 带 `published_url` 转为 `published` 时按业务日建主行、按 `day+platform` 补平台链接，并首个平台即派一张 `role_work.kind="website_sync"` 给写手更新 `yangmao-web/src/data/published-videos.ts`；后续平台只更新同一台账与同一任务 brief，不重复派生。主行带 `title_zh/title_en/title_zh_hant`；英文标题优先取 publish.json 显式字段，其次在 X text 首行确为拉丁英文标题时使用该首行，当前多数中文 X 随帖不会满足该条件，缺失时写手按日报内容补译。
- 博客 `website_publications.status` 只有 `pending_sync`（未登记中文公开 URL）、`zh_published`（已登记中文 URL、英文仍缺，任务保持 open）、`published`（中英 canonical URL 齐全）。只有进入 `published` 才自动签收关联 role-work 并发出 `website.published`。

X 长文历史单回填用：

```json
POST /api/website-blog/backfill-x-articles
{"start_day":"<YYYY-MM-DD>","end_day":"<YYYY-MM-DD>"}
```

日期可省略：默认 `end_day` 为北京今天、`start_day` 为前 30 天。它只扫描工作台已有 `x_local_dispatch` / `firefox_article_work` 发布证据，按稳定事实键幂等补台账与任务；不会访问 X 或官网做写操作。响应 `result.scanned/created/existing/rows` 是审计口径。业务时钟会自动补扫近 30 个业务日内已落 `post` 但仍缺台账的 `x_local_dispatch` 行；更早历史单与 legacy `firefox_article_work` 仍只能由这个人工显式入口批量补账，后台不会扫描旧 X 长文。

### 2. 公开 URL 登记与核验

按台账 id 登记：

```json
POST /api/website-blog/123/record
{
  "actor":"写手",
  "zh_url":"https://ymtuan.live/blog/<slug>",
  "en_url":"https://ymtuan.live/en/blog/<slug>",
  "verify_live":true,
  "note":"官网后台已发布中英双语"
}
```

同义入口 `POST /api/days/:date/role-work/:id/website-publish` 使用同一 body；它按 role-work 反查台账，便于从 open work 原单办理。硬校验：

- 中文 URL 必须严格是 `https://ymtuan.live/blog/<slug>`；英文必须严格是 `https://ymtuan.live/en/blog/<slug>`。slug 是单段 canonical 路径，不能带 `/ ? # \`、空白或尾斜杠。
- 中英同时存在时 slug 必须一致，否则 409。
- 至少提交一个 URL。`verify_live` 默认 `true`；服务端对每个已登记 URL 做只读 HTTPS GET，要求 HTTP 200 且不像 Cloudflare 挑战、拒绝访问或错误页。任一核验失败都 409，且整次登记不入账。只有明确修复历史脏数据时才可显式 `verify_live:false`，此时 `verification_mode="recorded"`，不是在线证明。
- 只登记中文后状态是 `zh_published`，任务仍 open；补齐英文后才 `published`、任务自动 `received`。重复同内容登记幂等，不重复发 `website.published`。
- `website_sync` / `website_publish` 不能用通用 role-work deliver/receive 手工结案；唯一闭环通道是上面的公开 URL 回执登记。领取任务本身仍可用于标记正在处理。

### 3. 新鲜度只读视图

`GET /api/website-blog` 的 `summary` 与 `by_day` 是博客台账概览（`by_day[]` 每项含 `day/total/pending_sync/zh_published/published`）；`summary` 另含 `daily_video_total/daily_video_pending_sync`。`total_matching` 与 `items` 才按 `day/status/limit` 过滤。 `items[]` 除台账字段外还带 `role_assignee/role_recipient/role_state`，供看板直接露出负责岗位与回跳原单。`daily_video_syncs[]` 是日报视频 `/videos` 台账，字段含 `day/title_zh/title_en/title_zh_hant/status/role_work_id/platforms[]` 与写手任务状态；`day` 查询同样过滤这部分。

`GET /api/website-blog/freshness` 只读解析 `https://ymtuan.live/sitemap.xml`，并合并本库状态计数。成功时字段包括 `reachable:true`、`latest_blog_date`、`blog_stale_days`、`zh_blog_count`、`en_blog_count`、`en_gap_count`、`en_gap_slugs`（最多 20 个 slug）、`pending_sync_count/zh_only_count/published_count`。结果有 10 分钟内存 TTL；`refresh=1` 强制重新抓取。官网不可达时返回 `reachable:false` 与 `error`；若已有旧缓存则返回 `stale_cache:true` 的上次成功结果，同时 `reachable:false` 如实标记本次抓取未成功，不因一次外网失败把台账视图打挂。

## 统一事件 Webhook 订阅中心

管理端点：

```text
GET    /api/webhooks/subscriptions
POST   /api/webhooks/subscriptions
PUT    /api/webhooks/subscriptions/:id
DELETE /api/webhooks/subscriptions/:id
POST   /api/webhooks/subscriptions/:id/ping
GET    /api/webhooks/deliveries?limit=30
```

创建字段为 `name/delivery_type/events`，可选 `url/orca_target/enabled/debounce_seconds/channel/recipient`；更新字段同名但均可选。`delivery_type` 省略时按旧契约默认 `"http"`：此时 `url` 必填，`https://` 可远端，`http://` 仅 `127.0.0.1/localhost`；GET 只返回 `configured:true` 和主机级 `target`，永不回显完整 URL。`delivery_type:"orca_cli"` 是本机团队首选：不传 `url`，必填 `orca_target`，格式限 `bot:<name>`、`automation:<uuid>`、`session:<orca_session_id>`（可裸 UUID），最长 80 字符且不得含控制字符/换行；GET 可回显无密钥的 `orca_target`。编辑时切换投递方式会清除不再使用的一侧配置。适用范围上，`orca_cli` 仅是本机 Orca 专用通道，其他 agent/外部系统使用 HTTP；未来接其他本机 agent 时按同一模式新增一种 `delivery_type` 并适配其 CLI，当前版本只实现 `http` 与 `orca_cli`。`events` 是标准事件多选或 `["*"]`，`debounce_seconds` 为 `0–300`（默认 `20`）。

标准事件：`intake.closed`、`plan.updated`、`writing.submitted_for_review`、`writing.proofed`、`writing.approved`、`writing.assignment_overdue`、`ops.incident`、`website.sync_required`、`website.published`、`webhook.ping`。

同一 `(subscription_id,event_type,day)` 在合并窗口内只发一次投递。统一 payload（HTTP 直接 POST；Orca CLI 用它生成门铃正文与 `--subject`）：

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
  "entities": [{"id":"WH-...","title":"...","at":"<UTC RFC3339>","body":{}}],
  "truncated": false,
  "pull_hint": "/api/role-work/open",
  "text": "一行中文摘要"
}
```

`entities` 最多 20 条。HTTP 接收端快速返回 2xx、按 `delivery_id` 幂等，并按 `pull_hint` 拉权威 API。失败投递按 5s、15s、60s、300s 退避重试，最近状态由 `/api/webhooks/deliveries` 读取；`last_status` 对 HTTP 是响应状态码，对 Orca CLI 是进程退出码。`orca_cli` Bot 投递先执行 `orca bot chats --bot <name> --json` 解析唯一 `home:true` Home Chat，再执行 `orca agent send orca_session_id:<home_chat_id> <text> --json`；Automation 投递执行 `orca automations run <uuid> --json`，Session 投递执行 `orca agent send <id> <text> --json`；全部逐参数调用，15 秒超时强杀。首次 `agent send` 不传 `--retry-request`；只有结果不明且已获得 Orca request UUID 时重试才携带该 UUID，明确 `effectsApplied:false` 的失败不携带。默认 Ping 对 `orca_cli` 只做 `orca status` 与目标存在性只读核对，不发消息；仅 `POST {"live":true}` 发送真实测试门铃。HTTP 宿主下 Orca 折叠主题使用 `subject-from=body.subject`。完整上岗配置、四岗推荐订阅和过滤示例见 [onboarding-and-webhooks.md](onboarding-and-webhooks.md#统一事件-webhook-订阅中心)。

旧 `GET/PUT /api/writing-handoff/notification-config` 保持兼容；旧角色 URL 会镜像为默认停用的 `legacy-writing-handoff-<角色>` 订阅，防止双发。`assigned_timeout_minutes` 仍控制看板高亮并作为 `writing.assignment_overdue` 阈值。

## role-work 原单办理

```text
GET /api/role-work/open
GET /api/days/:date/role-work/:id
POST /api/days/:date/role-work/:id/advance-writing
```

`advance-writing` 只用于写作交接生成的正式任务，动作仅 `claim/deliver/receive`：

```json
{"action":"claim","actor":"校对","session":"<本 AI 会话唯一 id>"}
```

- claim 必须带 `session`；同一任务被另一会话领取后，落败会话不能继续办理。
- deliver 只能由有效 claim session 继续：`{"action":"deliver","actor":"校对","session":"...","result":"...","artifact":null,"binding":{"fact":"...","channel":"x","revision":1}}`。
- receive 必须指定包号：`{"action":"receive","actor":"CEO","package":1}`。
- 写作交接任务不要走旧通用 `POST /api/days/:date/role-work` 的 claim/deliver/receive；服务端会用 409 指向 `advance-writing`，避免重复办理。

## 关注自动队列日额度结案

端点：

```text
POST /api/relationship-follow-dispatch
Content-Type: application/json

{"action":"next","policy_auto":true}
```

`next/begin/permit/click_observed/finish` 都是已配对受管扩展执行端动作，AI 不手动重放。自动关注单命中「关注已到原每日额度（北京时间）」时不再是永久等待：服务端在同一事务内逐张复核当前所有自动 `queued` 单的冻结参数版本，把仍因日额度不可授权的单结案为 `state="not_submitted"`、`reason="daily_budget_exhausted"`、写 `finished_at`，并把对应 `role_work` 从 `claimed` 回 `received`；响应为 `{"job":null,"waiting_reason":"daily_budget_exhausted","closed":<本次结案数>}`。滚动一小时额度、车道间隔、访问停点等可恢复等待仍返回原 `waiting_reason`，不落终态。

关注日额度只约束关注执行，不再作为 growth 首页发现扫描的续批闸；超额自动单按上段结案后，growth dispatch 按自身 preflight/downstream/retry 条件继续评估。若仍 `withheld`，以新的 `reason` 为准，不把扫描暂停误读成关注队列死单。

`not_submitted/daily_budget_exhausted` 是终态历史账，不会原 task 重放；后续是否再生成新原单由正常策略与派单链决定。终态行不再是 `queued/leased`，因此不计入 growth 首页派单的 downstream busy。不要用 SQL 手改存量 queued 单，也不要为了清队列伪造扩展 `finish`。

## growth 浏览器采集派发与 browser_tab_error 证据

端点：

```text
POST /api/days/:date/growth-observation/next
Content-Type: application/json

{"actor":"采集","batch_key":"","chrome":{"action":"next","home_refill":true}}
```

已配对扩展执行端使用同一入口的 `home_claim/home_scan/home_finish/claim/thread/profile_progress/complete/stop` 等动作；AI 不手动重放扩展执行迹。`next` 响应新增 `thread_withheld`：`null` 表示没有线程样本专项压制；对象形状为 `{"reason":...,"detail":...}`。

首页 access 终态的唯一可恢复形状是 canonical account stop：`wrong_account`、登录/挑战/拒绝/整页限流、`rate_limit_unconfirmed`、以及零 viewport 的 `subrequest_limited` 会登记 `firefox_account_stops`，首页回执带 `status:"access_stop"` 与 `stop_id`；样本车道的 `wrong_account` 与既有 remote access stop 也同样链接 canonical stop。`wrong_account` 同时在回执和停点证据里保留有界 `identity_proof`（逐项 signal/href/handle/selector），首页停点立即开 `growth_home_alerts` 的 `access_stop` 告警。审查清除该 stop 后，下一次 `next/home_claim` 自动续下一批；不要用 SQL 改行。已有真实 viewport 读取后才遇到 `subrequest_limited` 的批次仍按部分读取 `completed` 收口，不把已完成的供给扫描硬改成账号停点。修复前遗留的 `phase:"stopped" + end_scope:"access" + stop_id:null` 首页行，由 `next` 在确认零平台写入/零入池后幂等迁移为同一种 canonical access stop，回执保留原现场并增加 `canonical_stop_repair`；这不是手工修库，迁移后仍必须走正常停点审查清除才续批。

身份证明把主时间线、nav、aside/complementary、footer、dialog/HoverCard/DM drawer/#layers 等非账号切换区排除在账号行证据外；Who to follow/推荐位、静态页脚链接和 X 新静态路由（如 grok/articles/spaces）不再因为出现他人 profile 链接而构成 contradiction。推荐模块即使用无语义标签的 body 直接子级兄弟根挂载，容器自身汇聚多个推荐 handle 也只算缺失证据；包裹 main/nav/aside 的布局容器和多 handle 聚合块同样不作账号矛盾。个人资料页 Posts/Replies/Media 等对象页页签 nav 中的 `/target` 单段链接也不是账号主导航，不构成 `nav_profile_href` contradiction；`nav_profile_href` 只采不在内容区且带 home/explore/notifications/messages 静态路由的账号主导航。真实切号仍以账号主导航/account chrome 的异账号锚或账号切换器证据判 `wrong`。

- `publish_lane_active`：X 短帖/媒体发布单处于避让窗。 queued 单按 `due_at - publish_hold_before_seconds` 开始避让；`preparing/unknown` 只在 deadline 未过期时视为活占用；刚 confirmed 的发布在 `publish_hold_after_seconds` 内继续避让。避让只压尚未领取的 `authorized` 新样本，已经在 `thread_pending/profiles_pending` 的样本照常收尾。扩展轮询遇到这种响应时把 `growth_poll.stage:"next_thread_withheld"` 连同 `reason/lane/job_id/state` 写入心跳诊断；不要再把 `next_empty` 解读成无样本或死锁。发布占用经 canonical 结算清除后，同一 authorized 样本会在后续 next 正常派发。
- `x_thread_lane_active`：新鲜（不超过 worker heartbeat freshness threshold）且完整可解析的受管扩展遥测报告 x-thread `active` 分段。遥测过期或不可解析时不能据此反推“空闲”，只是没有 x-thread 占用证据。
- `thread_browser_tab_error_streak`：同一 growth run 尾部连续至少 3 个 `stopped/browser_tab_error` 且存执带 `reply_diagnostic.api_scan` 对象时，暂停发放新的 `authorized` 线程样本，到最近一次失败后 `technical_retry_max_seconds`（下限 60 秒）再放一只探针；任何 `captured`、访问停点或非 API-scan 形态会打断连击。修复前没有 `api_scan` 证据的历史行不计入连击，避免部署后旧账立即锁死验证。

`browser_tab_error` 不再是空理由：存执 `reply_diagnostic.api_scan` 会有界保留 `rounds/last/ssr/errors/failure`。`failure.error` 至少保留 `name/message`，有则保留 `code/phase/budget_ms`；`failure.tab/active_tab` 与 tab-ledger 归属只用于判断冻结标签、活动标签和车道冲突。长字符串、数组与对象会被明确截断并带 `truncated` 标记；不要把缺字段解读成“没有发生”，先以保留字段为准。

线程页 SSR 兜底优先读取当前 document 内已有 `<script>` 载荷；没有可用 payload/operation 时改取 `https://x.com/i/web/status/<id>`（fetch/读 body 有内部超时），因为 x-web 只在该嵌入状态页携带 `TweetDetail` Relay operation/result 记录。若页面包含 `key:"<queryId>{...}",name:"TweetDetail"`，扩展保留 Relay 变量模板、覆盖 `focalTweetId/rankingMode=Recency/withFocalTweet` 后直接合成 GraphQL API 请求。若 SSR payload 与 Relay operation 都缺席，扩展改用合同化静态 `TweetDetail` 操作（固定 queryId + 完整 variables/features/fieldToggles，覆盖 `focalTweetId/rankingMode=Recency`，首页不带 cursor）直接合成 GraphQL API；该 queryId 随 X 前端轮换失效时失败会保留在 `fetch_errors`，不会伪装成扫描成功。`diagnostics.ssr.operation` 记录有界 `query_id/source`，`source` 可为 `document`、`i_web_status_fetch` 或 `static_tweetdetail_contract`。`diagnostics.ssr.error` 仍可为 `document_read/http_N/payload_absent/timeout/network`。这只是证据口径，不改变候选素材授权与人工审定边界。

资料页 UID 兜底沿用同一 fail-closed 口径：DOM script 与 SSR HTML 都没有可核 `rest_id` 时，扩展用同页 `ct0` 与公开 web bearer 对目标 handle 合同化读取 `UserByScreenName` 的结构化 JSON。只有响应 200、形状在界内、screen_name 精确一致、`rest_id` 为合法 UID 且 base64 user id 不冲突时才把 `uid_source` 记为 `graphql_user_by_screen_name`；wrong user、UID 缺失/冲突、非 200、JSON 畸形或网络错误都仍是 `uid_unconfirmed` 存疑重试。该读请求计入 profile 车道的限流关联，不能为了补齐 UID 手工重放或伪造。

## 取关夜班回关信号与 ssr_diag

端点：

```text
POST /api/relationship-unfollow-dispatch
Content-Type: application/json

{"action":"next"}
```

`next/navigate/observe/target_request_stop/begin/confirm/readback/finish` 都是已配对受管扩展执行端动作，AI 不手动重放。夜班确认目标是否回关时，扩展只接受三类证据：原生 `UserByScreenName` XHR、当前 document 重取 SSR 后按精确目标 UID 命中的 escaped/plain 序列化关系对象，或 SSR 关系对象缺席时用同页 `ct0` 与公开 web bearer 合同化读取 `UserByScreenName` 的结构化 JSON。结构化回包必须同时满足 screen_name 精确一致、`rest_id` 等于目标 UID、`relationship_perspectives.followed_by`（或一致的 legacy 同名字段）为布尔值；wrong user、wrong uid、字段缺失、多值冲突、非 200、文档不一致都不能改判。

执行迹 `execution_trace.ssr_diag` 只落脱敏计数和分类：`http_status/html_len/has_perspectives/has_uid/reason`、escaped/plain 命中计数、rest_id 位置、邻近关系字段偏移、`api_status/api_len/api_reason/signal_source`。它不得包含 Cookie、bearer、ct0、HTML 正文或完整 API 响应。`followback_unknown` 依旧禁止提交取关；不要为了清队列手改数据库或伪造扩展 finish。

## 取关死单未派发平账

端点：

```text
POST /api/days/:date/role-work/:id/browser/relationship
Content-Type: application/json

{"action":"reconcile_unfollow_not_dispatched","actor":"CEO"}
```

这个入口只处理零点取关班的存量 `state="unknown"` + `reason="result_pending"` 死单，办理人必须是 CEO 或原办理岗 `采集`：服务端要求队列内最后一条执行迹明确带有 `confirm_dispatch="not_dispatched"`，且人工/自动取关意图仍未结清。满足时同一事务把队列结案为 `state="not_submitted"`、`reason="confirm_not_dispatched"`，结清挂起意图、让 role-work 出 open，并写 `unfollow_confirm_not_dispatched` 审计行；重复调用幂等返回 `repeated:true`，不会产生第二张审计行。

缺 `confirm_dispatch` 字段、值为 `acknowledged`/`unknown`、意图已结清或状态不是 `unknown/result_pending` 时一律 409，原单继续保持 `unknown`，不得重放或另造通道。已按未执行结案的历史 `not_submitted` 行不会被原 task 重放；下一班按同一 UID 重新扫描时允许生成新的取关 episode。任何情况下都不得手改 `ops.sqlite3` 代替这个入口。

新执行的单不需要人工调用本入口：扩展 `finish` 上报的执行迹若已含 `confirm_dispatch="not_dispatched"`，服务端会在结案时自动按同一口径落 `not_submitted/confirm_not_dispatched`。

## 全量 following 扫描与不回关分批取关（Issue #373）

三个入口分工：

```text
GET  /api/relationship-following-scan?filter=all|yes|no|unknown&limit=200&offset=0
POST /api/relationship-following-scan/control     {"action":"start|cancel|enqueue_batch|verify_batch",...}
POST /api/relationship-following-scan-dispatch    {"action":"next|page|finish",...}   # 已配对扩展执行端
```

- `control/start` 发起一轮只读全量扫描；服务端台账是事实源，扩展 `next` 领取 lease 后在 `x-following-scan` 专用车道逐页回传 `page`（游标分页、uid/screen_name/回关判定/脱敏证据）。计数双源（`relationship_counts.following` 与 `legacy.friends_count`）不一致、账号/UID/模板错位、hook 缺失、429、页证据不齐一律 fail-closed：轮次结 `incomplete`，绝不产生取关动作。`rp` 与 `legacy` 的 `followed_by` 冲突或双缺席的账号落 `followback="unknown"`，永不进入取关批。
- 轮次只有 `complete` 且 `expected_count`（X 页面 following 数）与台账唯一账号数对平（`count_match:true`）才可排批；任一轮**更新的** complete 扫描中该目标缺席或不再 `no`，旧扫描来源的取关 episode 在执行闸前一律失效。
- `control/enqueue_batch` 按既有 unfollow pacing 排取关批：**第一批硬上限 20**，首批必须由人工 `verify_batch` 销记核验后才允许放量；白名单/宽限（`review_grace` 与 `unfollow_final`）不可核时排批闸整体关闭。Issue #382 后，条目还必须在关系清理台账中完成人工确认/修正且 `cleanup_decision="approved"`；未复核、未批准、白名单、排除、已入批、既有取关 episode、保护账号、已回关或 `unknown` 一律拒绝。批次行带 scan run/entry 溯源（`origin_kind="following_scan"`），执行仍走原取关车道现场 UID/未回关复核与 readback，证据链不缺口。
- `read` 供工作台「账号互动 · 不回关清查」页展示轮次、条目、批次与队列状态；`filter` 只影响返回条目，不改台账。Issue #382 后条目带 `cleanup_review`，`eligible` 只有在保护账可核、未入批且人工批准清理时才为 true。

## 关系清理工作台（Issue #382）

四个入口分工：

```text
GET  /api/relationship-cleanup?followback=all|yes|no|unknown&machine_group=all|institution|marketing|zombie|normal|insufficient&review_state=all|unreviewed|confirmed|corrected&cleanup_decision=all|undecided|approved|excluded&whitelist=all|yes|no&batch=all|batched|unbatched&q=&limit=100&offset=0
POST /api/relationship-cleanup/review     {"actor":"CEO","entry_id":123,"review_state":"confirmed|corrected","human_group":"normal","cleanup_decision":"approved|excluded|undecided","whitelist":false,"note":"..."}
POST /api/relationship-cleanup/batches    {"actor":"CEO","run_id":2,"entry_ids":[123,124]}
GET  /api/relationship-cleanup/evidence?entry_id=123
```

- 机器预筛只辅助排序：`institution/marketing/zombie/normal/insufficient` 与 `machine_reasons` 一起返回；当前 following 扫描合同本身只证明回关关系，缺少身份质量事实的账号保持 `insufficient`，不得把机器分组当作执行依据。
- `review` 是逐账号人工台账：确认或修正机器分组、写备注、批准清理、排除清理、加入/移出白名单。`approved` 必须先 `confirmed/corrected`；白名单不能同时 approved。所有变化写 `relationship_cleanup_audit`，可按条目回看 before/after。工作台清单支持在当前服务端分页内多选后批量批准/排除/加白名单；前端仍逐条调用本 API，批量动作遇错即停并保留已入账审计，批量批准不会冲开已白名单或已排除账号。
- `batches` 只接受显式选择的 scan entry（1–100 个）；服务端在同一排批闸里复核 run 计数、人工批准、白名单/排除、保护、既有 episode、冲突单和首批 verify 状态。它仍调用 #373 的同一入队路径；扩展执行前的现场 UID/回关复核、unknown fail-closed、pacing、lease/deadline 与 readback 不改。扫描来源单在领取执行前还会复核清理台账仍保持人工批准：若之后加入白名单、排除、撤销复核或台账缺失，该单按原关系周期变化 fail-closed 结案，不会点击取关。`verify_batch` 仍只走人工 `POST /api/relationship-following-scan/control`，没有自动放量入口。
- `GET /api/relationship-cleanup` 聚合最新扫描、计数、筛选清单、批次/队列状态、pacing、访问停点/熔断、审计和 outcome/readback 摘要；`evidence` 返回单账号完整 scan evidence、request evidence、before/readback 与条目审计。执行证据优先取 scan batch item 精确链路（`linkage="scan_batch"`）；若该账号没有扫描批次行，服务端先按 UID、再按 target 回查最新 `relationship_unfollow_queue` episode（`linkage="uid_history"` 或 `"target_history"`），因此非扫描批次产生的历史 confirmed unfollow/readback 也能在单账号证据端点回读。当前执行合同没有独立每小时/每日 unfollow 硬上限，API 明返 `hourly_limit:null,daily_limit:null` 并说明有效约束，前端不得伪造数字。
- 粉丝反向视角 `followers` 现阶段只从「following 扫描中曾回关的账号 + 已 confirmed 的取关 readback」派生观察清单，`actions_enabled:false`；它不是独立全量 follower 扫描，不产生任何动作。


## X 串帖放行与分段办理

端点：

```text
GET/POST /api/days/:date/role-work/:id/x-thread
```

writing-handoff 签发 `x_thread` 后，canonical 正式交付单是 `kind="thread"`，发布岗 CEO 已签收并领取原 publish 单；修复前存量只有在签发链/publish/交付单精确互链时的 legacy `kind="short"` 交付单仍可核。publish 单必须保持派单人与发布岗分离：dispatcher 是哈基米，assignee/publisher 是 CEO。早期自动链把两者都落成 CEO 且尚未放行过的串帖单，服务端启动时只做这条窄口径修复；不要手改数据库、不要重造链。

先由派单人放行本版稿图包：

```json
{
  "action": "release",
  "actor": "哈基米",
  "revision": 2,
  "confirmed": true,
  "opens_at": "YYYY-MM-DDTHH:mm:ss+08:00",
  "expires_at": "YYYY-MM-DDTHH:mm:ss+08:00",
  "note": "放行依据"
}
```

`release` 只写 `x_thread_releases`，不触发浏览器。`opens_at/expires_at` 必须带时区、窗口有效且最长 24 小时；`actor` 必须是 publish 单 dispatcher 且不能是 publisher。重复同参数幂等，换稿、换窗口或已有提交意图不能另开首段（换窗口改用下方 `extend_window`，不要重发 `release`）。

放行时窗在 24 小时上限内尽量开足（例如 `opens_at` 取当前时刻、`expires_at` 取 24 小时后），给执行车道留足余量；开窗前先自检 x_thread 车道：扩展在线且心跳新鲜、车道遥测 `diagnostics.x_thread_transport` 无异常、投递开关 `x_short_local_dispatch` 开启、账号 `@ymtuanlive` 无访问停点。

已有放行记录后，时窗只能用 canonical 动作 `extend_window` 延期（同一 `POST /api/days/:date/role-work/:id/x-thread` 路径，不新建 release、不重造链）：

```json
{
  "action": "extend_window",
  "actor": "哈基米",
  "release_id": 123,
  "opens_at": "YYYY-MM-DDTHH:mm:ss+08:00",
  "expires_at": "YYYY-MM-DDTHH:mm:ss+08:00",
  "note": "延期依据"
}
```

`extend_window` 的权限与 `release` 相同：`actor` 必须是 publish 单 dispatcher（哈基米）且不能是 publisher（CEO），publish 单须处于 `claimed`；`release_id` 必须属于该业务日/任务/选题且未被 `superseded_at` 替代。只在该放行尚无任何分段提交意图（`x_thread_segments` 无行，含未入账的 pending intent）时可办；已有 intent 或已提交段一律 409「只能按原记录对账，不能延期时窗」。新时窗与 `release` 同口径校验：带时区、`expires_at` 晚于当前时刻、`opens_at < expires_at`、时长 ≤24 小时；`note` 非空且 ≤1000 字。动作只更新该 `x_thread_releases` 行的 `opened/closes`，保留 revision、approved_sha、released_by、released_at 等原事实；每次实际改窗在 `x_thread_release_extensions` 追加一行审计（release_id、旧 opens/closes、新 opens/closes、actor、at、note）；同参重复调用幂等成功且不重复记审计。延期后 GET 的 `state` 按新时窗重算（原 `window_closed` 回到 `waiting_window` 或 `ready_for_next_segment`，其余前置不变），扩展车道 `{"action":"next"}` 重新给出该段；`extend_window` 不在 `/api/x-thread/transport` 命令代理白名单内，扩展不能自行延期。

窗口内由发布岗 CEO 在同一路径办理：

1. `{"action":"prepare_root","actor":"CEO","release_id":123}` 生成首段执行包；当前原生首段只接纯文或单图。
2. 实际按下一次原生首帖前用 `begin_root` 核 editor 证据并登记唯一 intent；响应 `dispatch` 只可使用一次。
3. 结果不明或完成后用 `inspect_root` / `reconcile_segment` 对账原帖，不重投。
4. 首段永久链接核清后，才按下一段 `{"action":"begin_segment","actor":"CEO","release_id":123,"index":2}`；只允许顺序下一段，后续段自动绑定前一 permalink。

`prepare_root`、`begin_root`、`begin_segment`、`inspect_root`、`reconcile_segment` 都只能由 publisher（当前 canonical 为 CEO）办理；dispatcher 不能代发，publisher 不能自放行。任何一段已有 intent 时只核原帖，不调用第二次提交动作。

### 假 intent 作废与重办（void_segment_intent）

当某段已登记 intent 但**确认从未发布**（例如执行器缺陷导致点击未生效），账本按设计只给对账、永不重办；唯一合规恢复通道是同一路径的人控动作 `void_segment_intent`：

```json
{
  "action": "void_segment_intent",
  "actor": "哈基米",
  "release_id": 123,
  "index": 2,
  "note": "作废依据，≤1000 字",
  "evidence": {
    "summary": "阴性证据：公开核验过程与结论，≤2000 字"
  }
}
```

硬闸：`actor` 必须是本发布任务的 dispatcher 或 publisher（其他人 409），publish 单须 `claimed`；`note` 非空 ≤1000 字；`evidence` 必须是对象且带非空 `summary`（≤2000 字，整体序列化 ≤4000 字节），写清公开核验过程与结论；release 属于本任务选题且未 superseded；目标段必须已有 intent 且 permalink 未入账（已入账段永远不可作废）；intent 登记须满 10 分钟（等足传播与回读时间）。效果：原 `x_thread_segments` 行完整移入审计表 `x_thread_segment_voids`（attempt/body_sha/parent_url/media/intent_at + actor/voided_at/note/evidence）后删除，GET 视图该段回到未办、release 回到 `ready_for_next_segment`，扩展车道 `next` 重新给出同段 `execute`（父帖仍绑定前一已入账 permalink），作废旧 attempt 的对账一律 409。审计行在 GET 的 `releases[].voids` 可读。

**这是打破「intent 不可重办」防双发 invariant 的唯一开口**：阴性永远无法由系统自证，作废即操作人以审计记录对「该段不存在于 X」举证负责——若证据错误（帖实际存在只是没找到），重办会产生重复帖。办理前必须完成独立公开核验（线程页作者回复、作者回复时间线、第三方镜像计数至少两条独立路径），不要仅凭车道扫描失败就作废。`void_segment_intent` 不在 `/api/x-thread/transport` 命令代理白名单内，扩展永远不能自行作废。注意 `extend_window` 口径不变：放行一旦已有任何分段行（含已入账段）便不可延期，作废只移除被作废行本身。

### 受管扩展 x_thread 执行车道（issue #256）

端点：

```text
POST /api/x-thread/transport
```

配对受管扩展的正式串帖执行车道。`release` 仍只由派单人在原 publish 单路径办理；放行时窗打开后，扩展车道每 30 秒问一次 `{"action":"next"}`，服务端按 `x_thread_releases` 账本给出当前唯一该办的一段：

- 全部段未办或下一段可办：`state="execute"`，带本段正文、审定配图（`id/mime/href`）、父帖 permalink（2 段起绑定前一已入账 permalink）、`opens_at/expires_at`。
- 任何一段已有 intent 未入账：`state="reconcile"` 且带原 `attempt_id/intent_at`——扩展只许凭原 attempt 读本段原帖对账，车道内不存在重投路径。

车道办理序列：首段 `prepare_root`（原生首帖编辑器备齐）→ `begin_root` 登记唯一 intent → 只许一次提交点击 → 公开回读 `reconcile_segment` 入账 permalink；2–5 段在父帖页开原生回复撰写器；回复详情页上方可能有父级上下文，父帖行必须由该行自己的 canonical status 链接精确命中（排除引用卡，找不到即 fail-closed），canonical 链接或回复控件晚于首个 article 水合时只做有界等待。回复段交互前必须激活受管标签/窗口并核验非 hidden/prerender；开回复框与提交都不能用页内 synthetic `.click()`，必须按 reply_chain 同一纪律用 chrome.debugger `Input.dispatchMouseEvent` 真实鼠标点击，且点击点两次瞄准坐标稳定、`elementFromPoint` 命中目标后才出手，任何命中/稳定/激活不确定都 fail-closed。撰写器备齐后才 `begin_segment` 落 intent，同样一次点击、公开回读入账。回复撰写器候选也不只凭「有一个 dialog」：inspect 收到 exact `parent_url` 后，必须取得父帖绑定证据——编辑器所属容器内的显式回复上下文（含英文 `Replying to` 与中文 `回复给/回复 @` 形态，正文文本不算）、compose URL 唯一且精确的 `in_reply_to`、同一 reply modal 内父帖 canonical 卡片链接，或详情页 inline reply 的 exact parent status 路由；modal 内出现他人 canonical 卡片一律 fail-closed，父帖 article 自带的 Reply 动作不计入 composer 提交钮。候选诊断在有界遥测中保留每个候选的 `reason/surface/reply_binding/reply_foreign/in_dialog`，并保留 dialog 拓扑、mount signature 与最近脚本加载计数，不复制正文。主页/线程列表扫描只负责发现候选：X 折叠长帖时可用唯一且足够长的逐字前缀定位 permalink；回复候选的串帖证据是「显式回复上下文 replyTo（嵌套回复/时间线卡片形态）或线程页位置（作者行渲染在父帖行之后）」二选一——X 线程页对父帖的直接回复从不渲染「回复 @…」上下文行（2026-12-30 生产实证：线程页全部行含外人回复 reply_context 均为零），仅认上下文会对直接回复结构性失明；位置证据仍须与作者一致+逐字正文/唯一折叠前缀共同成立，正文不符的作者行不得放行；回复详情页回读的串帖核验同理：焦距回复自身不渲染上下文，父帖在上方上下文区出现（parent_above）与 replyTo 互为并列证据；时间线卡片的 `time[datetime]` 不一定包在 status 链接中，候选 permalink 可按排除引用卡后的 canonical status 链接识别（timed canonical 优先、首个 canonical 兜底）；为穿过 X 时间线虚拟化，候选发现可在本车道业务标签内最多 18 次只读纵向滚动（不点击、不输入、不写页面），但是否入账永远由 permalink 详情页全文精确回读决定。X 详情页焦距帖的时间戳可以是纯文本而不是 status 链接；公开回读和形状核验可用该行自己的 canonical status 链接精确识别/诊断焦距帖，只有 canonical 全缺时才保留首行兜底，焦距行不在首个顶层 article 仍 fail-closed。普通 `a[role="link"]` 时间戳/浏览数链接不是引用卡；引用卡判定只允许 `div[role="link"]` 或显式 `quoteTweet/quote_tweet` 容器，禁止退回会把本帖时间戳锚自匹配成引用卡的裸 `[role="link"]`。显式 quote 容器、引用卡、外来 status 链接与回复上下文仍 fail-closed，正文、作者、媒体与全文精确回读闸不放宽。纯文段的 `image_count` 与 `loaded_image_count` 都必须入账为 0。扫描失败证据只保留有界计数（含 article/permalink/status link/timed status link/author/eligible/exact/folded）、前缀重叠长度、permalink 尾号、滚动步数与注入错误，不复制时间线正文。回复段提交点击之后只观察、绝不重投：先在当前页原地（绝不导航，平台回执 toast 会被重新水合冲掉）有界轮询 toast/dialog/撰写器状态（轮次与时间双界），成功 toast 里的查看链接只作候选发现——仍必须过逐字公开回读闸（详情页全文精确核验正文/作者/媒体），发现路径不等于入账闸；错误 toast 文本（含平台失败/受限原文摘录）是有界取证。随后才允许多轮重新水合扫描线程页。回复段执行的一切结果（含 `permalink_unconfirmed` 等待终局）都必须随附 `click`（点击 readings：坐标/命中/可见性/按钮 label）与 `post_submit`（probe/scan 轮次、最终 dialog/撰写器状态、toast 文本与错误 toast 有界摘录、是否见到 toast 链接）——提交后黑盒属于缺陷，不属于隐私。回复段全程挂网络取证（与短帖 r26 同一语义）：capture 先于任何撰写/上传动作挂上，挂不上即 `upload_capture_unavailable` 硬停——此时提交意图未落，下一拍安全重办，绝不降级成无取证提交。配图段在提交点击前必须先坐实上传管线完成：预览瓷砖由 blob 本地对象 URL 即时渲染、不代表平台已消化输入，X 回复提交钮在上传未竟时不置 disabled，机械命中的点击会被客户端静默吞掉（无 toast、撰写器不关）——门禁把 upload.x.com 上传协议逐请求缝链：INIT（精确字节数+MIME）经 INIT 响应 `media_id_string` 缝到 FINALIZE/STATUS 的 media_id（URL 与 POST 表单参数同权解析），绑定键 md5 优先（FINALIZE 带 `original_md5` 时按它逐位绑）、缺位按 INIT 精确字节+MIME 对位——X 客户端对部分上传根本不在 URL 带 md5，纯 md5 绑定对该形态永远不成立；绑定齐、无矛盾、无失败响应、FINALIZE 2xx 之外还要求服务端处理终局（FINALIZE 响应无 processing_info 即同步完成，否则等 STATUS `succeeded`，显式 `failed` 即 `thread_upload_processing_failed` 硬停），证据不完整时以管道静默 3s 兜底（客户端对未竟处理必定持续轮询）。等不到即 `thread_upload_finalize_unconfirmed` 如实未提交（意图同样未落），上传计数、末轮门禁诊断与逐请求协议证据 `upload_evidence`（命令/参数/状态/响应体截断）随失败结果保留。提交点击之后取证再添两键：`mutation_evidence`（CreateTweet/CreateNoteTweet 三态判决——`seen:false` 客户端未提交、`seen:true`+200 服务端收下、`seen:true`+非 200/错误码服务端拒绝，含 derived 帖 ID/错误码与有界 graphql tail 样本）与 `upload_counts`（INIT/APPEND/FINALIZE 计数、响应状态分布、首个 INIT 与 FINALIZE 耗时跨度）——点击机械完美而撰写器不关时，这两键是分辨「上传未竟吞点击」「客户端未提交」「服务端收下未渲染」的判决层。

命令代理只转发 `prepare_root/begin_root/inspect_root/begin_segment/reconcile_segment` 进同一套账本授权，`actor` 由服务端按原 publish 单 publisher 强制注入——扩展交来的 actor 字段一律丢弃，`release` 不在动作白名单内。派单开关 `x_short_local_dispatch` 关闭或账号访问停点未清时 `next` 只回 `job:null`。

原文直读 `/api/days/:date/media/:fact/:sha` 取审定配图；扩展逐字节核 SHA-256 与类型后才装图。首段当前只接纯文或单图（协议约束），后续段最多 4 图。车道遥测随扩展心跳进 `diagnostics.x_thread_transport`（polls/note/last_job/last_result/last_error/active）；服务端只保留有界遥测，极端超限时落可解析的 `{"truncated":true,"omitted_chars":N}` 标记，不写半截 JSON。


## 微信公众号草稿同步（wechat-mp）

同源 UI/AI 端点：

| 目的 | 调用 |
| --- | --- |
| 总览（配置、登录态、路由、候选 X 长文、最近分发） | `GET /api/wechat-mp/overview` |
| 单行详情与结构化回读回执 | `GET /api/wechat-mp/jobs/:id` |
| 读/存通道配置 | `GET/POST /api/wechat-mp/config` |
| 单篇已闭环 X 长文入队 | `POST /api/wechat-mp/dispatch`，body `{day,fact,rev}` |
| 批量入队所有未入队候选 | `POST /api/wechat-mp/batch-enqueue` |
| 失败/登录停点/已就绪草稿幂等重试 | `POST /api/wechat-mp/jobs/:id/retry` |
| 扩展资产下载 | `GET /api/wechat-mp/assets/:id/:key`（仅本机或已配对扩展） |

配置 body 形状：`{"config":{"mode":"chrome_session"|"official_api","auto_enqueue":true,"author":"羊毛团","app_id":"...","app_secret":"...","clear_app_secret":false}}`。`app_secret` 只在显式传入非空值时替换，响应永远只回 `app_secret_configured`，不回显密钥。`auto_enqueue` 开启时，`x_local_dispatch` 的 `x_article` 行结 `published` 后会在同一台账链自动插入 `(day,fact,rev)` 唯一公众号待准备行；派生失败只记录 `wechat-mp-derivation-failed`，不影响 X 原发布闭环。

候选只允许 `x_local_dispatch.channel='x_article' AND state='published'`；未闭环的稿件手动 dispatch 返回 409。`wechat_mp_dispatches` 的唯一键是 `(day,fact,rev)`；`state` 现为 `pending_prepare/preparing/queued/claimed/running/draft_ready/login_required/failed`。准备过程在工作台后台线程逐条执行，绝不在 SQLite Immediate 写事务内跑 Python/Node；卡住过久的 `preparing` 自动退回 `pending_prepare`，过期租约自动退回 `queued`。

`POST /api/wechat-mp/transport` 是 paired extension 执行端，不是人工通用入口。动作仅 `next/progress/finish/login_probe`。`finish` 的成功形状必须带合法 `appmsgid`、`https://mp.weixin.qq.com/` 且含 `appmsgid=` 的 `draft_url`，以及结构化 receipt：封面已上传、正文图上传数等于服务端 `image_count`、readback `found/title_matches/cover_present` 全 true、`missing_images` 与 `local_image_residue` 均为空。服务端还会重新读取并 SHA 校验磁盘投递包；同 `(day,fact,rev)` 回读不同 `appmsgid` 会 409，拒绝覆盖。`login_required` 会同步写 `wechat_mp_login_state`、`browser_work` 停点台账与统一 `ops.incident` 事件。

排版 CLI 与浏览器/官方 API 传输细节见 [publishing-and-video.md](publishing-and-video.md#x-长文同步微信公众号草稿链)。正式群发/发布不在自动链中；只有手工微信后台确认，或外部显式调用 `official-api.mjs --auto-publish` 且账号确有 `freepublish` 权限时才可能发生。

## 多平台发布中心：X 自有帖删除

端点：

```text
POST /api/publisher/x-delete-posts
```

这是删除本账号已发 X 帖的正式 API + 受管扩展车道，不是 x_thread 签发链的一部分。请求必须显式确认：

```json
{
  "confirm": true,
  "confirmation_phrase": "DELETE_OWN_X_POSTS",
  "operation": "cleanup_orphan_thread_segments",
  "context": {"source_issue": 305, "scope": "old_orphan_chain_3_to_5"},
  "preserve_post_ids": ["<保留帖ID>"],
  "targets": [
    {"permalink": "https://x.com/ymtuanlive/status/<待删帖ID>", "thread_segment": 3}
  ],
  "idempotency_key": "issue-305-cleanup-old-chain-3-5"
}
```

服务端硬闸：目标 1–12 个，接受 x/twitter status permalink 或数字 `post_id` 并规范化；重复目标、无效目标、命中 `preserve_post_ids` 一律拒绝。缺省幂等键按目标 ID 集合生成；同键同目标重发返回原任务 `deduplicated:true`，同键换目标 409。X 平台有在途任务、目标已在在途/未知删除任务中、目标已删除或已被正式拒绝时均 409。重建 reply chain 时也可在 `POST /api/publisher/x-reply-chain` 或 X dispatch payload 携带同形 `cleanup_posts`，服务端额外防止误删本次父帖/根帖/新链帖。

执行账本挂在 `daily_video_publish_x_delete_targets`，`GET /api/publisher/jobs/:id` 以 `delete_targets` 返回 `intent_id/state/stop_kind/intent_at/deleted_at/precheck/public_readback/receipt/error`。受管扩展先公开 oEmbed 预检与作者/登录账号交叉确认，确认按钮唯一定位后才落 `x_delete_intent`；预检非明确 200/404 时禁止进入删除点击，`deleted` 终态必须带 `public_readback.http_status=404`。点击后中断或证据矛盾结 `unknown`，任务进 `awaiting_reconciliation`，禁止重复删除。对账用既有 `POST /api/publisher/jobs/:id/reconcile`，传 `delete_target_index`、原 `intent_id` 和 `resolution:"confirmed_deleted"`（必须同时给新的 `public_readback.http_status=404`）或 `resolution:"confirmed_not_deleted"`（非空 `note`，复位 `pending`）；清零 unknown 后 retry 原单续跑，已删除目标自动跳过。删除-only 任务全部完成的终态是 `completed`。

## X 短帖排期放行

端点：

```text
GET/POST /api/days/:date/drafts/:fact/:channel/x-handoff/:rev
```

`x-handoff` 端点接受 `x` 与 `x_article` 的交接证据链；`authorize_schedule` 排期放行只支持 `x`。X 长文可用同一端点 `prepare` 冻结 `receipt.approved_fingerprint` 供正式发布链抄取；它要求当前版已 approved 且已完成 `approve_layout`，但不等于已经发布或排期。X 长文不要调用 `authorize_schedule`；排期入口是原 publish 单的 `/api/days/:date/role-work/:id/browser` article_workbench，两条并列路径：`schedule_direct`（`{"step":"schedule_direct","confirmed":true,"window":{…}}`，不要 `operation`、不产生 receipts）用于从未开始旧 `firefox_article_work` 装版的审定稿——要求当前版 approved、`approve_layout` 已完成、`quote_copy` 非空、发布岗已签收并 claimed，且唯一当前 X 长文交付包来自签发链 canonical `kind='article'` 正式交付单（修复前存量精确互链的 legacy `kind='short'` 交付单同样可核），排期行 `object` 记哨兵 `direct:article-workbench`；`schedule` 仍只接受已完成同稿私有预览/重开核对的原 `operation`。若直接排期行因 `thin_shell_preparation_failed` 停在 `stage` 为 `workspace`/`materialize`/`package` 之一的准备阶段，或因 `thin_shell_exit_unknown` 停在 `stage='publish'` 但 `publish-evidence` 证明薄壳仍在 `create`/`load`/`client_verify`/`server_verify` 阶段失败（未点发布、无 `postUrl`/`postId`），或证明为 `transport` 未领取 result 409（`reason` 为 `local_result_article_shell_result_409_<digits>ms`、`steps=[]`、`70000≤elapsed_ms<120000`、无 `postUrl`/`postId`），或未提交即过窗停在 `state='missed'`/`reason='window_elapsed_before_submit'`，且未写 `intent/payload/post`、仍无平台排期或原帖，canonical 补发/重排入口是同一端点的 `retry_direct`（`{"step":"retry_direct","confirmed":true,"window":{…}}`）：它只把原 dispatch row 改回 `queued` 并替换窗口，不新增行、不重建 publish 单；结果不明、已点发布或无证据、旧装版行、稿版变化或已离开本机的状态一律 409。`article_unresolved` 对「已 published 仅 quote_hook_missing」的前序文章只从原 intent 有界拦截 75 分钟；正文结果不明或封面缺陷仍持续 fail-closed。文章已在网但 quote 钩帖漏发的对账事故（`awaiting_reconciliation`、`delivery.incident='quote_hook_missing'`、`delivery.article='published'`、`complete=false`、post 与 outcome.url 一致、稿版未变）用同一 `/browser/draft` 端点的 `article_workbench` 命令 `quote_redeliver`（完整 body `{"action":"article_workbench","actor":"<原发布单办理人>","command":{"step":"quote_redeliver","confirmed":true}}`） canonical 补发：原子领行入 `quote_redelivering` 后只跑一次 `quote-post.mjs`（正常发前只读扫描 `/quotes`；已有 quote intent 时先用 `verifyOnly` 免 intent 只读回查 `/quotes`+主页（有界深扫最多 8 屏），命中同文案即 `ALREADY QUOTED` 闭环，零钩帖也不自动删除 intent；绝不重发正文、绝不重复提交），结果由 `update-quote-ledger.py` 合入同一 dispatch row 结算 `published` 或落回待对账；封面缺陷、文章发出不明、钩帖已闭环或稿版变化一律 409。两条路径都写 `x_local_dispatch`（`carrier='article_workbench'`），到点后由工作台自动执行薄壳链与钩帖闭环，详见 [publishing-and-video.md](publishing-and-video.md#x-长文发布链)。长文文件交付包一键导入用 `scripts/article-delivery-import.py`，无卡长文走同一处的 `PUT draft-slots` `mode:"external"`。canonical X 短帖顺序：

1. writing-handoff 签发链闭环（`chain=formal_handoff`、handoff `registered`、当前 approved 指纹、唯一正式交付单已签收、原 publish 单已被 CEO 领取）后，不需要人肉逐条调用排期。工作台业务时钟的 `x-short-autoschedule` sweep 会在同一业务日内自动补排：从触发时刻起至少提前 10 分钟，落到 10 分钟整分槽；多条按签发完成顺序在已占槽位后顺错 10 分钟，槽位不足时按短帖最小间隔允许压缩到 5 分钟，最晚不超过北京时间当日 23:55；滚动 24 小时/1 小时上限与最小间隔沿用 `short_post_budget` 当前参数。
2. 自动排期只处理签发所属北京业务日，不回填过去日、不跨日补发；引用/文章回复关系稿仍走目标绑定的人工路径。同一 fact 的同一 final revision 已有 `short_schedule_authorizations` 才是自动排期幂等排除；旧 revision 行不再让 sweep 静默跳过。`manual_x_handoffs` 也只在已有 `post_id` 或同 final revision 已有 `planned_at` 时从候选排除；旧 revision 的 `planned_at` 不再让候选静默消失，但它仍是平台排期证据，放行校验会 fail-closed 并登记待排 incident。签发后又保存了更新稿版时，旧版未产生 intent 的 `queued/preparing` 扩展单不能投出：新版放行会在同一事务把它结 `not_submitted`、receipt `reason:"superseded_by_signed_revision"`、写同名 preparation event，并把旧版授权退回 `authorized`；随后新版原子写入本版授权并入队。若旧单先到点 claim，则结 `not_submitted`、receipt `reason:"superseded_by_draft_revision"`、登记 `ops.incident`（body `kind:"x_short_superseded_unapproved"`）并退回授权，新版签发后 sweep 同样自动补位。重复 sweep 幂等，不重复授权、不重复入队。
3. 旧 revision 已有 intent、平台证据，或授权仍在 `submitting/outcome_unknown/confirmed` 等结果未决状态时，继续 fail-closed 硬挡，绝不双发。任一前置不满足（指纹、交付包、publish claim、浏览器快照、访问停点、平台冲突、槽位/配额不足等）也都不入队，并在工作台事件中登记 `ops.incident`（body `kind:"x_short_schedule_pending"`，含 fact/rev/handoff/reason；同一签发版本用稳定事件键幂等）。修复原因后 sweep 可重试；需要人工判断时按事件原文处理，不得静默停留。
4. 人工修复、特殊时刻或授权退回后的重排仍可走原 x-handoff 入口。`POST` 可先登记本版交接：

   ```json
   {"action":"prepare"}
   ```

   `prepare` 会冻结当前审定指纹。对 X 短帖，`authorize_schedule` 在缺少该行时会自动补同样的 prepare；显式两步仍是可读、可排错的首选。
5. `POST` 人工放行排期：

   ```json
   {
     "action": "authorize_schedule",
     "at": "<YYYY-MM-DDTHH:mm:ss+08:00，未来时刻>",
     "actor": "CEO",
     "evidence": "<授权依据与为什么此时发>"
   }
   ```

`at` 必须带时区且在未来。服务端复核审定指纹、交付签收、publish claim、访问停点和平台冲突后，在同一决定内写 `short_schedule_authorizations` 并 enqueue 到 `browser_extension_jobs`；同一决定的重复提交幂等返回原状态。已排期且结果未确认时只对账，不新建、不重复放行。未提交且未产生 intent 的原排期可由原负责人撤销；动作形状：

   ```json
   {
     "action": "withdraw_schedule",
     "job_id": 123,
     "previous_at": "<原 target_at RFC3339>",
     "authorized_at": "<原 authorized_at RFC3339>",
     "actor": "CEO"
   }
   ```

   只有 GET 响应中的 `receipt.can_withdraw_schedule:true`、job/intent/receipt 全部匹配时才可调用；已提交或结果不明只对账。

#### budget_wait 期间 composer rebound 的现行语义

`compose_navigation.rebound=true` 本身不是失败，也不是「budget_wait 期间已换人/已换稿」的同义词：它是**挂载期**事实，表示 home 打开 composer 后原 handoff proof 没有直接落在可用撰写文档上，扩展已通过 `bind_composer_document` 绑定到实际 composer 文档。它不能单独证明等待期间发生了什么；等待期间的恢复要看 trace 里的 `budget_wait_composer_rebound_recovered`（带 `rebound_kind`）。是否安全取决于重绑前后的证据，而不是这个布尔值本身。

短帖执行在 `budget_wait` 每次等待结束后、下一次提交 intent 前复核撰写器。普通 proof 仍精确有效时直接继续；proof 丢失或 editor 节点被框架换掉时，只允许一次证据链完整的重绑恢复：

- 恢复前后都必须有标签页级 mutation 取证 `seen:false` 且 CreateTweet/CreateNoteTweet 列表为空；`seen:true` 或取证不明一律按 `unknown` 对账，绝不再次点击。
- 页面仍必须精确位于本单 compose path；作者身份、逐字正文、唯一可用发表控件、无上传错误必须重新成立。
- 纯文稿必须零附件；单图/有序多图必须仍是已审定媒体。跨文档恢复只接受更强媒体证据：blob 原字节 SHA 或本单上传会话 `media_id`；同一文档内的框架重渲染可以沿用该文档已有的上传证明。
- 真实文档替换、作者不符、正文任何字变化、媒体缺证/错证、附件污染或提交控件不明都不是可恢复 rebound，仍 fail-closed 为 `not_submitted` / `composer_changed_during_budget_wait`。

排查回执时不要把 `compose_navigation.rebound=true` 单独当事故；看 trace 是否出现 `budget_wait_composer_rebound_recovered`、终态 `receipt.reason/stage`、失败时的 `receipt.rebind_failure` 与 `mutation_evidence`。只要 mutation 证据不是明确空白，就只能核原帖/原回执，不得重发。

#### 媒体上传终局与 composer 媒体门禁

单图与有序多图共用同一提交前上传终局门禁：扩展在 `upload_sent` 后必须先坐实 upload.x.com 管线，再看 composer 媒体形状，最后才允许提交 intent。blob 预览、附件瓷砖或发表钮可用都不是平台已消化图片的证据。

- 上传链证据要求：每张审定图按内容 md5 强链（无 md5 时用 INIT 精确字节数+MIME 字节链）绑定到唯一 `media_id`；对应 FINALIZE 必须为 2xx；处理状态为同步 complete/succeeded，或整段上传管道静默约 3 秒的兜底成立。显式 failed、链绑定歧义、非 2xx、FINALIZE 不到终局或长时间无进展都 fail-closed。
- composer 媒体要求：单图至少 `image_count>=1 && image_loaded=true`；有序多图数量必须等于审定图数且全部 loaded。未就绪不会点击发帖，终态是 `not_submitted`、常见 reason 为 `upload_never_started`、`upload_finalize_unconfirmed`、`upload_processing_failed` 或 `composer_media_not_ready`；这些失败发生在 intent 落库前，可安全重排，不构成半成品帖。
- 成功 intent 的 `attachment_evidence` 必须带共享证据字段：`upload_finalize{ready,rounds,finalize_ms_span,media_ids,chain_proof,processing}`、`upload_counts`、`upload_diag`、有界脱敏 `upload_evidence` 与 `composer_media{image_count,image_loaded}`。服务端在落 intent 前复核数量、media_id、FINALIZE 2xx 与 composer 形状；缺字段或形状不符直接 409，意图确定未落盘，不接受旧版只凭 blob 预览的证据形状。
- 提交后公开直读也会唤醒懒加载媒体：所有 expects-image/有序短帖都会 scrollIntoView 后等两个动画帧重读，媒体帖直读轮询窗比纯文更长。媒体选择只排除真引用卡与外链预览卡；媒体被普通 `role=link` 包装或祖先带 `aria-hidden` 但仍有真实布局时仍计入作者配图。正文连续命中而 `image_count=0` 约 12 轮后允许一次受控整页 reload 再读，不能无限 reload；若仍不符，`media_samples` 会保留过滤前 pbs 媒体节点与祖先 `role/aria-hidden` 诊断。`image_count=0/image_loaded=false` 的首轮快照是 pending 证据，不是缺图定论。

## X 只读扫描（x-read）

`POST /api/x-read-scan` 的 `order/list` 是同源只读排查口；`next/claim/finish` 只归已配对受管扩展。扫描标签在受管 workWindow 内导航前激活并聚焦窗口，探测期失焦最多按 `[300,1000,2000]` 毫秒延迟重激活 3 次，结案/失败归还激活前前台窗口与原 active 标签；`visibilityState` 仍是硬要求，但 `timeline_scan` 连续不可见最多等 `min(10分钟, deadline-15秒)`，单帖 `status_verify` 收紧为 `min(2分钟, deadline-15秒)`，超时以 `read_scan_visibility_timeout` 明确失败交回，receipt `detail.activation` 与 `detail.visibility_timeout` 带激活遥测、窗口几何/状态、扫描标签和前台取证。所有 `executeScript` 注入都有 20 秒有界超时，永悬按 `script_injection_timeout` 明确失败交回；claim 后扩展心跳立即露出 `diagnostics.read_scan` 在途 job/kind/url/deadline，完成或失败后保留对应状态，不再只剩 null。不得豁免 visibility，也不得把长时间不可见或注入永悬继续等到 lease 到期。

发布核验单在 `target.expects_media=true` 时会把媒体懒加载当 pending 处理：`status_verify` 找到正文骨架后先 scroll 唤醒并重读到完整直读窗，`timeline_scan` 命中指纹后也不立即收割，而是唤醒该候选并重读批量快照；扫描结果可用 `media_wait_rounds` 佐证等待发生过。这样仍读不到图才进入媒体裁决。队列同批到期时 publish_verify 的 `status_verify` 优先于 timeline 深扫；intent 已超出 12 小时 timeline 决策窗的旧补扫不再排头压制新直读单。

## X 已发帖指标回采

排查读口：

```text
GET /api/days/:date/x-post-metrics
```

响应 `posts[]` 按原发布单列出最近 `runs[]`（`id/state/target_at/receipt/finished_at`）。同源扫描/人工补排走：

```json
POST /api/x-post-metrics
{"action":"scan"}
```

```json
POST /api/x-post-metrics
{"action":"grant","post_job":123,"target_at":"YYYY-MM-DDTHH:mm:ss+08:00","actor":"CEO"}
```

`grant` 只接受已确认自有帖或带提交意图冻结稿的原发布单，目标时刻必须在未来；同一帖同一目标时刻幂等返回原回采单。`next/claim/finish` 是已配对扩展执行口，不是 AI 手工办理入口。

修复版扩展换装后，如果当天自动对账已经因已确认的技术读取缺陷全部落空，可在同一主机执行一次幂等续行：

```json
POST /api/x-post-metrics
{"action":"resume_daily_after_worker_failure","repair":"inactive_window_split_body"}
```

`inactive_window_split_body` 只续行失败回执属于 `profile_post_not_verified`、`script_dispatch_exception`、`original_body_mismatch` 或 `original_media_unconfirmed` 的原单，要求最近 90 秒见过 0.3.256 以上读取端。若当天失败被核实全部是 `ViewerBadgeCounts` 旁路 429 误判，则改用：

```json
POST /api/x-post-metrics
{"action":"resume_daily_after_worker_failure","repair":"viewer_badge_bypass"}
```

该续行只接受 `outcome` 为 `access_stop/stop` 且全部 401/403/429 网络证据都只是 exact `ViewerBadgeCounts` 旁路 `page_api` 429 的失败回执，要求最近 90 秒见过 0.3.258 以上读取端。两类续行都只处理当前北京时间日内原发布单仍 `unknown`、无访问停点/核销、无同 intent 在途或更新回采单的原单；返回 `resumed` 是本次新排数量，重复调用应返回 0。它们不确认帖子、不改原发布单，也不清历史 failed 回执。`viewer_badge_bypass` 续行单只向 0.3.258 以上读取端发放/领取，避免旧端继续把旁路徽标 429 上报成停点。

现行自动链分两段：先把仍 `unknown` 的原发布单做每日只读对账，确认 permalink 后服务端再武装普通指标回采。两段都是平台只读。自动新发回读不再借用工作台/用户当前窗口；扩展创建独立、正常大小、不聚焦的窗口，窗口内唯一标签保持活动状态，由 tab ledger 登记并在 durable receipt 后回收。看到这类窗口不要手动聚焦、改导航或关闭；人工接管会让车道释放/保留证据而不是抢占页面。

网络停点口径：真正的主文档停点、登录/挑战/拒绝，以及核心帖子、时间线或指标 API 的 401/403/429 仍按原规则停点；`/i/api/graphql/.../ViewerBadgeCounts` 通知小红点旁路接口的 `page_api` HTTP 429 不属于读取停点。postverify/x_post_metrics 不把该事件放进 `narrow_stops`，也不据此结 `access_stop` 或 `access_restricted`；诊断证据单独留在 receipt 的 `bypassed_network_events`（普通指标回采则仍在 `capture.evidence.observed_request_errors` 中可见）。服务端 `x_daily_access_holds` 对历史回执按同一口径过滤，只有同时存在核心 API/登录侧证据时才继续形成访问挂起。

判断顺序：

1. `received` 且 receipt `outcome:"reconciled"`：每日对账已确认原帖；后续普通回采 `outcome:"capture"` 才是指标采回。
2. `failed`：读 `receipt.readback.reason/stage/pages` 或普通回采 `receipt.reason`；平台登录、挑战、核心读取 API 限流是访问停点，不当程序缺陷重试；单独出现的 `ViewerBadgeCounts` 旁路 429 不是访问停点。
3. 原发布单仍 `unknown`：只核原帖、原回执和最新回采 run；不得重复发布，也不要绕过正式车道手工再造第二链路。

## 排期队列排查

`GET /api/browser-extension/jobs` 是队列总览：在途单全量返回，终态单固定 50 条/页，翻页参数 `terminal_after=<上一页最末 id>`。判断顺序：

1. `confirmed`：已闭环，核对公开 URL。即时 postverify 与 `x_read_scan` 对账把原发布单落为 `confirmed` 时，服务端会在同一写事务把对应仍 `claimed` 的 publish role-work 幂等收口为 `received`、`result='已发布'`、`artifact=<公开 permalink>` 并写 `role_work_events(action='receive',actor='workbench')`；业务时钟也会幂等补扫历史已确认但仍开放的 publish 单。人工授权路径同口径：`authorize_schedule` 后经 x-handoff `schedule` 登记平台排期证据把 `short_schedule_authorizations` 置 `confirmed` 时，只要 `platform_evidence` 是有效 canonical X 永久链接（`https://x.com/ymtuanlive/status/<数字帖号>`），服务端在同一事务把同 `(day, fact)` 下仍 `claimed` 的 publish 单（含旧 rev 链遗留单）一并幂等收口，业务时钟同样补扫这类存量；证据为排期自由文本、空/非法链接时不收口，publish 单关联未终局 `x_article`/`x_thread` 渠道（长文未 published 或 delivery 不完整、串帖有未确认/未提交分段）时也不越界收口。看到原 publish 单已 `received` 是正常自动收口，不再要求人工补一次签收。
2. `not_submitted`、`access_stop`、`published_deleted`、`published_unverified_delete_failed` 等终态：读 `receipt.reason` 与 preparation events；writeoff 不是独立 state，体现为 `state:"not_submitted"` 且 `receipt.reason:"writeoff_not_on_platform"`。签发后改版造成的旧版未提交也不是配置事故：`superseded_by_draft_revision` 表示到点 claim 时同题稿版已前进、旧版不再可投（同时应有 `x_short_superseded_unapproved` incident），`superseded_by_signed_revision` 表示新版放行已原子替代旧槽；两者都必须无 intent，随后只看最新签发版是否自动补位。不把平台合法停点当程序缺陷。
3. `unknown`：已有提交意图但结果未核实，只能核原帖/原回执；禁止重发。带 intent 的 unknown 不再无限期挂账：finish 落 unknown 时服务端同事务自动下 `publish_verify` 回读单（mutation 取证有唯一成功 ID 走 `status_verify` 直读，否则 `timeline_scan` 扫账号主页，`target.publish_job_id` 互链）。业务时钟的对账 sweep 不在 finish 落 receipt 前抢跑；只有 receipt 已存在、deadline 已过或 intent 后超过 finish 宽限期才接管，若早期无 ID timeline 已在飞而 finish 后来拿到唯一 mutation rest_id，会优先补发精准 `status_verify`，不被旧 timeline 单压住。`timeline_scan` 读到主页顶部且所有可读帖 `posted_at` 完整并全部早于 `intent_at` 时判 `absence_proven=true`，发布单结 `not_submitted/publish_absence_proven`（原 unknown 回执整体并入 `first_finish` 保留），授权退回 `authorized` 允许安全重排——这不是「从未点击」，而是「公开时间线证成未落地」。无候选又证不成缺席（如 `viewport_cap` 顶部存在无完整时间戳的帖）时系统自动补扫：20 秒节律、viewport 扩到 6、最多 6 次尝试，补扫单 `ordered_by='auto_unknown_verify_retry'`。timeline 候选仅媒体读成 `image_count=0/image_loaded=false` 不是缺图定论，会自动升级候选/mutation ID 的 `status_verify`；只有完整直读仍媒体不符才写 `publish_verify_terminal`，reason 可机器区分为 `published_media_mismatch`，detail 带 `media_evidence.canonical_disposition="manual_reconcile_required_do_not_repost"`，绝不双发。其他候选证据矛盾/媒体形状待人工或次数帽耗尽时写 `publish_verify_terminal` 终局挂起，绝不盲重试。补扫有 12 小时决策窗：intent 沉出 timeline 可读窗口后，新扫既证不成缺席（顶帖必然晚于 intent）也够不到候选，无 mutation 直读目标的陈旧单直接写 `verify_evidence_expired` 终局事件等人工，不制造扫描风暴；有唯一成功 mutation ID 的单不受此限，`status_verify` 直读单帖与帖龄无关。已过 deadline 的存量 unknown 由业务时钟同一对账链复用既有扫描证据结案（`publish_verify_reconciled` 事件），deadline 停止的是执行窗不是对账责任。排查时先读 `x_read_scan_events` 的 `publish_verify_settled/publish_verify_status_upgrade/publish_verify_reconciled/publish_verify_terminal` 再决定人工动作；扩展侧 trace 另有 `submit_click`（命中探测/几何/可见性）与 `post_submit_observe`（toast 文本并集/error toast/撰写器存亡）两组诊断,分辨「点击落空」「平台拒发」「静默吞帖」不需真机复核。
4. `queued/preparing`：看 `due_at/deadline`（UTC）与扩展心跳；过窗无 intent 会由服务端结算为未提交并退回授权，不人工补发。`preparing` 行若带 `preparation.kind:"prepared"`，表示撰写与媒体上传终局已经通过、服务端已留存装版事件，正在等短帖预算或长文优先闸；读 `preparation.next_allowed_at/next_allowed_at_beijing`、`reasons`、`upload_finalize_ready` 与 `composer_media`，不要把这段预算等待误判成 upload FINALIZE 死锁或孤儿。`preparation` 是紧凑投影，不携带完整 `upload_evidence`；需要逐请求证据时等终态回执或查同单审计，不手改库。`preparing` 另有更早的孤儿判据：领取至少 90 秒后，所有带服务端 `_recorded_at` 且仍新鲜的 Chrome telemetry 快照汇总后均不含该单、最新快照晚于领取时刻，服务端按 `not_submitted/orphaned_preparing_worker_absent` 结算并写 `orphan_settled` preparation event；终态 receipt 带 `settled_at` 与 `worker_seen_at`，可直接核算领取龄和证词快照龄。90 秒是允许结算的最小领取年龄，不是保证结算的最长时限；任一 fresh worker 仍在 `short_post_jobs` 中列出该单就保持扩展独占，不按孤儿清理，过期 jobs 快照或没有快照时刻的 runtime 行不构成证词。扩展侧 `ym_inflight_*` 本地标记不仅在 service worker 启动时重放，也在每个业务心跳幂等补跑；本 worker 内存 `jobs` 仍在执行的活单先跳过（长单 finish 前标记本就仍在），只有执行帧消失或 SW 重启后才按孤儿重放。网络/HTTP 5xx 失败留键重试，已有终态/租约失效清键，意图已落库时按 `unknown` 对账，绝不双发。

`GET /api/browser-extension/window-health` 的 `posting.preparing_jobs` 是服务端权威的在途紧凑投影（最多 8 条）：每行带 `claim_age_seconds` 与同一个 `preparation` 投影，即使 worker telemetry 缺失也能直接核验预算等待是否真实存在。`posting.worker_jobs_recorded_at` 是带 `short_post_jobs` 形状的 telemetry 快照服务端落证时刻，`worker_jobs_snapshot_age_seconds/worker_jobs_snapshot_fresh` 标明它是否仍在 120 秒 freshness 内；`worker_short_post_jobs` 只汇总所有新鲜 Chrome worker 快照中的执行行（最多 8 条，带 `worker_build_id/worker_booted_at/snapshot_recorded_at`），快照过期或没有 jobs 形状时不再把旧执行行当成当前进展。业务 claim/finish 心跳会刷新 runtime `last_seen_at`，但不会刷新 `_recorded_at`。
