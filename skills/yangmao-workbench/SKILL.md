---
name: yangmao-workbench
description: 羊毛团运营工作台的 AI 入台、写稿、审稿签发、排期发布、长文/视频发布、Webhook 唤醒与故障提单现行准则。任何岗位要操作 127.0.0.1:8774、查不到待办或入口、配置交接唤醒、执行发布链时先读本 skill。
---

# 羊毛团运营工作台（AI 入台与 canonical 操作）

工作台正式入口是 `http://127.0.0.1:8774`。AI 默认调用同源业务 API 或官方 CLI 办事；界面用于人工查看、视觉验收和已明确授权的人工操作。**界面没有按钮不等于能力不存在；接口返回 404/409 也不等于链路坏了，先读错误原文并回读原单。**

本文件只放入口、现行主干和红线。细节按需打开对应 reference，不一次通读全部文档。

## 开工 60 秒自检

1. **宿主活着**：`GET /api/workbench-host` 返回；受管实例应见 `managed:true`、`state:"serving"`。
2. **扩展在线**：`GET /api/browser-extension/health` 顶层 `state`/`worker.state` 为 `healthy`，且 `worker.heartbeat_age_seconds` 不超过其 `freshness_threshold_seconds`（当前 120 秒）；`workers[].last_seen_at` 用来核对具体 boot。窗口/车道异常再读 `GET /api/browser-extension/window-health`；其中 `posting.inflight` 是占住短帖执行车道的 `preparing` 数，`worker_short_post_jobs` 能直接分辨 `budget_wait_tick` 等活动等待与真停摆。
3. **先取跨日待办**：`GET /api/role-work/open`，按 `next_role` 找本岗任务，用返回的 `day`、`id`、`detail_url` 回原单办理。
4. **确认目录角色**：代码/工具在 `yangmao-ops`，业务工作区在 `yangmao-workspace`，生产运行物在 `yangmao-ops-runtime`，官网代码在 `yangmao-web`；不写回错误目录。
5. **统一时间口径**：库内时间戳多为 UTC；业务日按北京时间（UTC+8）划日。比较到点、过窗、班次前先换算。

完整自检、配对恢复与统一事件 Webhook 配置见 [onboarding-and-webhooks.md](references/onboarding-and-webhooks.md)。

## 现行 canonical 主干

| 场景 | 唯一入口/主干 | 细节 |
| --- | --- | --- |
| 晨采总览 | UI `/?view=morning`；API `GET /api/days/:date/morning-overview`；W1 补缺/修复重读/JS shell 渲染补跑 `POST /api/days/:date/morning-w1`（`catch_up`、有证据边界的 `repair` 或仅限无保护停点静态 shell 的 `render`）；W1 外部站点停点损耗裁定与传输重试策略 `GET/PUT /api/task-admin/morning_w1_loss/parameters`；Forum/Reddit 持续归属/授单/有证据边界的覆盖缺陷修复 `POST /api/forum-reddit-intake`（`set_ownership/grant/repair`）；X 名单孤儿/失活租约由服务端自动释放，已核实采集中断只用 `continue` + 回执散列补缺 | [api-contracts.md](references/api-contracts.md#晨采与总览) |
| 选题清单与铸稿槽 | 每日清单绑定是硬前置；`PUT /api/days/:date/draft-slots` 分 `card` 与显式 `external` 两模式 | [api-contracts.md](references/api-contracts.md#清单铸槽与存稿) |
| 写稿保存 | `PUT /api/days/:date/drafts/:fact/:channel`，渠道 `web`、`x`、`x_article`、`x_thread`；带 `expected_revision` 与清单绑定 | [api-contracts.md](references/api-contracts.md#清单铸槽与存稿) |
| 写作交接 | 写手 `submit_for_review` → 校对一步 `record_proof` → 哈基米一步 `sign_off`；X 短帖签发/approve 前必须实质改稿并 PUT 落盘超过送校版的新 rev，否则双入口 409；签发/approve 双入口会自动补齐登记、正式交付和发布单领取 | [api-contracts.md](references/api-contracts.md#写作交接审稿与签发) |
| 关注自动队列 | `POST /api/relationship-follow-dispatch` 的 `next/begin/permit/click_observed/finish` 属已配对扩展执行端；日额度耗尽时 `next` 会把不可授权自动 queued 单结 `not_submitted/daily_budget_exhausted`，返回 `job:null` + `waiting_reason:"daily_budget_exhausted"`，这些终态行不再压住 growth downstream；关注日额度本身也不再挡住首页发现续批 | [api-contracts.md](references/api-contracts.md#关注自动队列日额度结案) |
| growth 浏览器采集派发 | `POST /api/days/:date/growth-observation/next` 的 `chrome.action:"next"`；响应带 `thread_withheld` 明示发布/串帖车道避让或连续 `browser_tab_error` 技术冷却，扩展心跳 `growth_poll.stage:"next_thread_withheld"` 同步露出原因；`browser_tab_error` 存执的 `reply_diagnostic.api_scan` 保留注入错误、SSR 探测与标签归属证据；`wrong_account` 与零读取 access 终态必须落 canonical `stop_id`/`access_stop` 并开 `access_stop` 告警，审查清除后自动续批，legacy stopped+access 死锁行由 `next` 幂等迁移而非 SQL 手修；wrong-account 矛盾只认账号主导航/account chrome/切换器证据，body 兄弟根推荐位、聚合容器与个人资料页页签 nav 不算 contradiction；资料页 UID 在 DOM/SSR shell-only 缺席时只接受 exact screen_name/UID 的合同化 `UserByScreenName` 结构化兜底，证据不符仍 `uid_unconfirmed` | [api-contracts.md](references/api-contracts.md#growth-浏览器采集派发与-browser_tab_error-证据) |
| 取关夜班回关信号 | `POST /api/relationship-unfollow-dispatch` 的 `next/observe/begin/finish` 属已配对扩展执行端；`followed_by` 只接受原生 `UserByScreenName`、SSR escaped/plain 精确 UID 形态或同页合同化 `UserByScreenName` 结构化回包，账号/UID/布尔字段不一致一律 `followback_unknown`，执行迹保留脱敏 `ssr_diag` | [api-contracts.md](references/api-contracts.md#取关夜班回关信号与-ssr_diag) |
| 取关未派发死单 | 正式平账入口是原关系单 `POST /api/days/:date/role-work/:id/browser/relationship` 的 `reconcile_unfollow_not_dispatched`；只有执行迹明确 `confirm_dispatch="not_dispatched"` 的 `unknown/result_pending` 单可结案，证据不足保持 `unknown` | [api-contracts.md](references/api-contracts.md#取关死单未派发平账) |
| 全量 following 扫描与不回关取关 | `GET /api/relationship-following-scan` 查台账；`POST /api/relationship-following-scan/control` 办 `start/cancel/enqueue_batch/verify_batch`；`POST /api/relationship-following-scan-dispatch` 的 `next/page/finish` 属已配对扩展执行端，AI 不手动重放。计数对平才 complete、第一批≤20 且须人工销记、白名单不可核即排批闸关闭、unknown/已回关绝不动 | [api-contracts.md](references/api-contracts.md#全量-following-扫描与不回关分批取关issue-373) |
| X 短帖排期 | 签发链闭环后由工作台业务时钟自动排期并入队 `browser_extension_jobs`（当日、幂等、fail-closed、可撤回/改期/对账）；签发后改版时，旧版未出手槽由服务端安全替代或到点中和并留 incident，只有最新签发版自动补位；旧版已有 intent/平台证据仍硬挡不双发。有图短帖点击前必须坐实共享上传 FINALIZE/处理终局与 composer `image_count/image_loaded`，未就绪 fail-closed 为 intent 前 `not_submitted`；发后公开直读不会因媒体外层 `role=link/aria-hidden` 误杀真图，正文连续命中而媒体为零时最多做一次受控 reload。人工 x-handoff `authorize_schedule` 仍可用于修复或重排 | [api-contracts.md](references/api-contracts.md#x-短帖排期放行) |
| 受管扩展换装激活 | 唯一 canonical 入口是官方 CLI `pwsh -NoProfile -File scripts/activate-extension-runtime.ps1`（底层 `POST /api/browser-extension/runtime-activation`）；服务端 fail-closed 检查在途/危险写单和发布/点击风险车道后只停止受管 Chrome（只读扫描/采集只计入审计、不冻结例行修复部署），watchdog 自动恢复，CLI 机检新 `build_id`、manifest 版本、heartbeat 与 posting 车道。部署/自动更新进维护前必须先过 `POST /api/browser-extension/runtime-activation/preflight`；部署后激活失败由 `pending-activation.json` 驱动下一轮 activation-only 重试，不再每 5 分钟重进维护停启 | [onboarding-and-webhooks.md](references/onboarding-and-webhooks.md#受管扩展换装激活) |
| yangmao-ops 代码 PR 合并收尾 | 唯一 canonical 入口是 `pwsh -File scripts/pr-finish.ps1 -PrNumber <n>`：先看 CI，再 squash 合并、删远端/本地分支、移除任务 worktree、ff main、跑 hygiene；禁止只用裸 `gh pr merge` 了事。Windows 目录被终端/Agent 占用导致移除失败时，按脚本提示关闭占用后从主仓或中性目录用 `-WorktreePath <任务worktree>` 补跑收尾 | [onboarding-and-webhooks.md](references/onboarding-and-webhooks.md#代码-pr-合并与-worktree-收尾) |
| X 串帖发布 | 签发链完成后，哈基米在原 publish 单 `POST /api/days/:date/role-work/:id/x-thread` 办 `release`（时窗在 24h 上限内尽量开足，开窗前先自检 x_thread 车道：扩展在线、车道遥测正常、投递开关开启、账号无停点）；时窗过期且尚无任何分段 intent 时，哈基米用同路径 `extend_window` 在原放行记录上延期（不改原 release、已有 intent 只对账）；放行时窗内由受管扩展 x_thread 车道（`POST /api/x-thread/transport`）自动办理首段与顺序 2–5 段，回复段交互前必须激活并核验受管标签/窗口可见，开回复框与提交都走坐标稳定且命中目标的 chrome.debugger 真实鼠标点击（不用页内 synthetic click），回复撰写器必须有父帖绑定证据（显式回复上下文、`in_reply_to`、同 modal 父帖 canonical 或 exact parent 路由），回复段全程挂网络取证（挂不上即未提交不降级），配图段提交点击前必须坐实上传管线完成：INIT(字节+MIME)→media_id→FINALIZE 2xx 缝链绑定（md5 优先、字节对位兜底）且服务端处理终局到达（同步完成或 STATUS succeeded，显式 failed 硬停）（ blob 预览渲染不代表平台已消化输入，上传未竟的点击会被 X 静默吞掉），等不到即 `thread_upload_finalize_unconfirmed` 未提交且意图未落可安全重办，候选发现只做只读扫描/有限滚动，入账以 permalink 全文精确回读为准，纯文段按零媒体入账，结果不明只对账不重投；某段 intent 经独立公开核验确认从未发布时，派单人/发布岗用同路径 `void_segment_intent`（强制 note+阴性 evidence.summary，全程留审计）作废后同 release 重办该段——这是防双发 invariant 唯一人控开口，扩展车道永远不能自行作废 | [api-contracts.md](references/api-contracts.md#x-串帖放行与分段办理) |
| X 已发帖指标回采 | 自动 `x_post_metrics` 车道；排查读 `GET /api/days/:date/x-post-metrics`，人工补排用 `POST /api/x-post-metrics` `scan/grant`；只读回读使用受管扩展专用不聚焦窗口 | [api-contracts.md](references/api-contracts.md#x-已发帖指标回采) |
| X 只读扫描 | `POST /api/x-read-scan`；受管扩展扫描标签导航前激活并聚焦 workWindow，失焦有界重激活，`timeline_scan` 连续不可见最多等 `min(10分钟, deadline-15秒)`、`status_verify` 最多等 `min(2分钟, deadline-15秒)` 后按 `read_scan_visibility_timeout` 明确交回；页面注入有 20 秒有界超时，claim 后即露出 `diagnostics.read_scan` 在途状态；不豁免 `visibilityState`。publish_verify 有图目标会等待/唤醒懒加载媒体，timeline 媒体 pending 自动升级 status_verify，完整直读仍不符才落 `published_media_mismatch` 人工对账 | [api-contracts.md](references/api-contracts.md#x-只读扫描x-read) |
| 统一事件 Webhook | `GET/POST /api/webhooks/subscriptions`、`PUT/DELETE /api/webhooks/subscriptions/:id`、`POST /api/webhooks/subscriptions/:id/ping`；本机 Orca 岗位首选 `delivery_type:"orca_cli"` + `orca_target` 零密钥直连（仅本机 Orca 专用，不是通用 agent 通道；Bot 经 Home Chat + `agent send` 直投，`--retry-request` 只复用 Orca 返回的 request UUID）；其他 agent/外部系统走通用 HTTP URL；以后接别的本机 agent 照同模式新增 `delivery_type`；接收端只把通知当门铃并回读 `pull_hint`，默认 Orca Ping 只读不发消息，旧写作交接 webhook 配置仅作兼容 | [onboarding-and-webhooks.md](references/onboarding-and-webhooks.md#统一事件-webhook-订阅中心) |
| X 长文发布 | canonical 是签发后的 `x_article` 原发布单 `/browser` article_workbench 排期：未办过旧装版的审定稿用 `schedule_direct` 直接排期，已办旧装的用 `schedule`；仅未离开本机、未点发布的失败（准备阶段 workspace/materialize/package，或 publish 阶段但 publish-evidence 证明停在 create/load/client_verify/server_verify，或证明为 transport 未领取 result 409（reason 为 local_result_article_shell_result_409_<digits>ms、steps 空、70000≤elapsed_ms<120000、无 postUrl/postId））以及未提交即过窗的 `missed` direct 行可用 `retry_direct` 沿原 dispatch row 补发/重排；文章已在网但 quote 钩帖漏发的 `quote_hook_missing` 对账事故用 `quote_redeliver` 只补钩帖（发前只读幂等扫描；已有 quote intent 时先免 intent 只读回查 `/quotes`+主页（有界深扫最多 8 屏），命中即闭环；截断候选到 detail 坐实时排除内嵌引用卡链接，detail 时间戳非 permalink 可用候选 URL+首个 focal article 全文 exact 坐实；time 非链接时按排除引用卡后的 canonical status 链接（相对/查询串规范化，timed 优先）识别候选 permalink；候选 detail 全文坐实同样有界重读；只读扫描前激活受管窗口/扫描标签并在被其他车道抢前台时有界重激活，避免遮挡/后台零链接壳；正文命中但零 permalink 的未水合行先以只读 `scrollIntoView` 拉入视口、再原地有界等水合，绝不作为零钩帖阴性证据，仍无链接报 `quote_link_unconfirmed`，scan rows 带 status/canonical/timed 链接计数；`/quotes` DOM 预扫之后还会优先复用该页捕获钩有界留存的成功 `SearchByRawQuery`/`SearchTimeline` 响应体做正向识别（仅 quote timeline 页、最多两份、不持其他页面/操作响应体；这是页面自己已经取得的成功只读证据，重放 Search 会被单用 `x-client-transaction-id` 以空 404 fail-closed）；无可用响应体时才用该页捕获/内嵌的 `SearchByRawQuery`/`SearchTimeline` 模板做一次只读 GET 正向补扫（保留页面模板内 relay 变量，不合成 legacy 空 `features`；捕获模板 404/422 时用同页 SSR 模板最多重试一次；只重写 `quoted_tweet_id` 查询并移除分页 cursor；必须同时满足本号作者、quoted target id 指向本文、全文本 exact/截断候选，命中仍导航 canonical detail 坐实；API 空态/不明只落带 HTTP 状态、模板来源与错误摘要的 `api_scan` 诊断，绝不作零钩帖阴性证据，也不携带任何写操作），零钩帖也不自动删 intent，绝不重发正文）。交付包一键导入用 `scripts/article-delivery-import.py`（无卡走 `mode:"external"`）。到点由工作台业务时钟自动材料化并跑薄壳链，文章+quote 钩帖都确认才结 `published`；薄壳 create 先稳定扫描草稿 ID 基线，nav 自链/同页 compose 链接不算创建控件，点击后有界等待编辑器跳转，只有网络账本证明创建 mutation 已 2xx、且 exactly-1 个点击后 snowflake 新草稿出现在列表时才接管未跳转草稿，硬阴性窄窗口最多补点一次 create，其余 `no_editor` 一律未提交 fail-closed 并在 `createWait` 留 baseline/scan/network/DOM/click-target/createClick 证据；封面裁剪只认同一嵌套 dialog 链内 exactly-1 Apply/Done/Save/Confirm，`cropSeen` 不锁死瞬态非裁剪弹层，apply/buttons/final 证据留 `coverUpload`；正文每段粘贴命中后必须过 2 秒静置双读稳定复核，回滚按同一 `attempt <= 3` 补贴，插图前前缀核验写 `imageEvidence.before`，段前回滚报 `pre_image_text_reverted`、插图后改写才报 `image_changed_text`；薄壳块内软换行按 Markdown 硬换行往返为同一段内 `<br>`/`
| 官网博客发布/同步 | UI `/?view=website-blog`；API `GET /api/website-blog`；人工回填 `POST /api/website-blog/backfill-x-articles`；公开链接登记 `POST /api/website-blog/:id/record`（同义入口 `/api/days/:date/role-work/:id/website-publish`）；新鲜度 `GET /api/website-blog/freshness`。`web` 签发登记为 `web_original` 并派 `website_publish`；X 长文确认发布后自动派 `x_article_sync` 台账与 `website_sync` 任务；只读核验公开 URL，不写 yangmao-web | [api-contracts.md](references/api-contracts.md#官网博客发布与同步台账) |
`，连续同类列表不插空行拆组。`final-text-to-note.mjs` 只是兼容输入适配器，不是第二发布引擎 | [publishing-and-video.md](references/publishing-and-video.md#x-长文发布链) |
| 多平台发布中心 | `/api/publisher/*`；扫描素材目录、按平台 payload 派发，发布队列落 `daily_video_publish_jobs`；X 视频主帖或已发父帖续接多段图文 reply chain 走 `POST /api/publisher/x-reply-chain`（或在 `x` payload 带 `reply_chain`），交互前激活/可见性核验、点击必须坐标稳定且命中目标；删除本账号自有 X 帖只允许走显式确认的 `POST /api/publisher/x-delete-posts` 或同任务 `cleanup_posts`，中断/未知结果都走 `POST /api/publisher/jobs/:id/reconcile` | [publishing-and-video.md](references/publishing-and-video.md#多平台发布中心) |
| 日报视频制作 | 唯一入口 `python -X utf8 tools/daily-video/daily_run.py <stage> ...`；按签名稿、cut、review 证据逐阶段推进；工作区/模板路径与 ASR CUDA 运行库由工具自动解析 | [publishing-and-video.md](references/publishing-and-video.md#日报视频制作) |

## 硬边界

1. **不写库、不借卡、不绕路。** 任何人不得直接写 `ops.sqlite3`；无卡选题必须显式 `mode:"external"` 并填真实 `source_kind`/`source_ref`，不得借无关素材卡占位。
2. **不碰 GUI/DevTools 旁路。** 长文、短帖、视频发布一律走正式 API/CLI/受管扩展；禁止手贴 DevTools 脚本、点屏幕、抢焦点、开调试端口或临时拼浏览器自动化。
3. **同单回读，未知先对账。** 写入后独立回读原对象；超时、409、回执不明时不重投、不换通道、不造第二张单。重复合法请求应幂等返回原事实。
4. **不伪造身份和授权。** `actor` 必须与当前步骤角色一致；发布、排期、放行只在签发链和正式任务关系齐备后办理。
5. **故障走 GitHub Issue。** 工作台/扩展/视频工具/技能/自动化属于 `PigeonAI-Yang/yangmao-ops`；官网与博客属于 `PigeonAI-Yang/yangmao-operations`。优先用 `scripts/report-issue.ps1` 提交自包含、脱敏 Issue；不要走已退役的口头升级路径。
6. **技能同步是合并门槛。** 任何改变 AI 可见工作台 API、CLI、配置或业务流程的 PR，必须在同一 PR 更新本 skill 与 references。
7. **代码合并不准绕过收尾。** yangmao-ops 的 PR 合并必须走 `scripts/pr-finish.ps1`；裸 `gh pr merge` 只允许作为脚本内部实现细节，不允许作为人工/Agent 的完成路径。

## 参考文档索引

- [onboarding-and-webhooks.md](references/onboarding-and-webhooks.md)：四目录、健康自检、扩展配对、业务日/时区、Orca 与通用 webhook 唤醒。
- [api-contracts.md](references/api-contracts.md)：晨采、清单/铸槽/存稿、writing-handoff、role-work、X 短帖排期的现行 API 形状与顺序。
- [publishing-and-video.md](references/publishing-and-video.md)：X 长文台内排期自动薄壳链、多平台发布中心、日报视频制作与发布队列边界。
