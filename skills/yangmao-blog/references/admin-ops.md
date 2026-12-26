# 后台操作、内容字段与安全边界

详细字段与 CLI 规范见 [docs/ai-maintenance-workflow.md](../../../docs/ai-maintenance-workflow.md)，实际命令行为以 [scripts/ops.mjs](../../../scripts/ops.mjs) 为准。开始维护前先读 [PROJECT_STATE.md](../../../PROJECT_STATE.md) 与 [TASKS.md](../../../TASKS.md)。

## 1. 线上后台审核与发布机制

| 入口 | 职责与核心限制 |
| --- | --- |
| `/admin/tasks` & `/admin/tasks/edit` | 新文章由此创建并保存为 `pending_review`；`/admin/tasks/view?id=N` 展示来源、三类检查（deterministic / SEO / GEO）、审核与发布记录，并提供「批准当前版本 / 退回修改 / 发布 / 下架」。 |
| `/admin/content` | 编辑草稿与已发布文章。**修改已发布文章会自动 bump `revision` 并将新稿暂存到 `payload_json`**，公开站保持旧版不变；`/admin/content` **永不切换 `published` 状态**（尝试切换返回 409），发布与下架只能走任务详情按钮。 |
| `/admin/operations` | 只读运营看板（运行、任务统计、事件流）。 |

- **原子发布与批准条件**：仅当任务为 `approved`（最新审核非 AI 伪造且绑定当前 `revision`）、deterministic/SEO/GEO 检查全部 `passed`、来源无 `stale`/`rejected`、目标状态为 `current`/`verified` 且未过期时才可发布。`publish` 原子提交文章、标签、发布记录与审计日志。
- **脚本化请求**：获授权的脚本访问后台时，统一复用 [scripts/english-editor.py](../../../scripts/english-editor.py) 中带项目工具标识的 `Editor().client`（避免触发 Cloudflare 1010）；遇拒只记状态码、错误码与 Ray ID，不输出 Cookie 或表单密文。凭据在 `docs/private-admin/admin-access.md`，绝不读取复制进公开文档或日志。
- **站主批复直通**：当站主在对话中明确指示发某篇或某批已核文章（如「发布上线」），无需让站主再点按钮或报版本号——核清版本后通过既有任务审批与发布动作落盘，并在审核备注记下授权来源即可；若此后又修改产生了新 `revision`，须重走核查。

## 2. 专题、标签、元数据与首页边界

1. **父主题维护**：当前三个父主题路由为 `/topics/ai-api`、`/topics/ai-coding`、`/topics/saving-tools`，文章归属定义在 `src/topics.ts`（博客标签不会自动加入专题）。改 `src/topics.ts` 属于源码变更，需单独部署授权。替换旧文时保留原 `slug`，下架旧文走任务下架而不删记录。
2. **静态资源指纹**：改 `public/assets/main.css` 或 `main.js` 时，必须递增 `wrangler.toml` 中的 `ASSET_VERSION`。
3. **文章标签与 GEO 字段**：
   - 标签按读者意图统一中英文键：`省钱经验`（可落地省钱）、`避坑指南`（排雷）、`价格变更`（有证据的价格变动）、`按场景比价`（具体场景对比）。
   - `posts` 关键字段：`author`（留空显示「羊毛团编辑部」）、`update_reason`（实质更新原因）、`disclosure`（含直接返佣链接写「本文含 X 返佣注册链接」，仅链 `/relays` 写「本文链接至含合作返佣的中转站导航页」，无合作留空）、`content_updated_at`（仅正文/标题/摘要/封面/来源实质变化时刷新，不伪刷新 `published_at` 或 `verified_at`）。
   - AI 草稿保持 `content_tasks.ai_generated=1`、`created_by='ai'`，但不在读者可见页面加 AI/人工标签。
4. **首页与中转站边界**：
   - 公开套餐与指南自动排除 `is_demo=1`，首页还须通过 `src/home-content.ts` 的 `isHomepageEditorialRecord`；不恢复已删的演示数据或旧首页栏目，遵循 [DESIGN_SYSTEM.md](../../../docs/design/DESIGN_SYSTEM.md)。
   - 中转站卡片保留名称、图标与跳转；不把列表条目数或移除风险标签解释成已实测可用率/价格/返佣。
5. **来源证据纪律**：每个价格、优惠与路线在 `content_sources` 保留来源 URL、名称、地区、三位 ISO 币种、周期、核验时间、状态（`collected`/`checked`/`stale`/`rejected`）与到期日。CLI 的 URL 形式检查不等于真实读取与核验。

## 3. 本地 vs 远程边界与销售关闭红线

- **本地工具**：`scripts/ops.mjs`（`npm run ops -- ...`）与 `npm run d1:migrations` **仅作用于本地 D1**；本地 `publish`/`expire`/`report` 不会自动同步到远程，也不得给 `ops.mjs` 加 `--remote` 冒充线上操作。
- **远程操作（仅限获明确授权时逐项执行并留痕）**：
  ```powershell
  npx wrangler d1 migrations list yangmao --remote
  npx wrangler d1 migrations apply yangmao --remote
  npx wrangler d1 execute yangmao --remote --command "..."
  npx wrangler deploy
  ```
  部署回执不等于上线验收，线上公开页、后台登录保护、403 下单拒绝与支付关闭状态必须分别读回确认。
- **商城与支付关闭红线**：博客与内容维护严禁开启销售或支付，持续保持：
  - `SALES_ENABLED=false`、`ALIPAY_ENABLED=false`、`WECHAT_ENABLED=false`
  - 远程 D1 `settings.sales_enabled=false`、`payment_configs` 中支付宝与微信 `enabled=0`
  - 商城页隐藏支付方式，`POST /api/orders` 返回 `403 sales_disabled`；不触碰、不打印任何支付密钥。
- **认证/限流即停**：遇 Cloudflare 挑战、401/403 或限流立刻停受影响请求，不绕过不盲重试，绝不用本地状态代替线上证据。
