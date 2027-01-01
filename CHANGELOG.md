# Changelog

## [0.3.2] - 2026-12-27

### 修复

- Issue #207 / PR #210：扩展 service worker 因换装或浏览器重启中断时，in-flight 发布标记改存 `chrome.storage.local` 并在业务副作用前落盘；重启重放先按 `not_submitted_after_preparing_stall` 快速结算无提交意图的 `preparing` 单，已产生提交意图时回退 `unknown/execute_interrupted` 对账链，避免任务死等 1 小时服务端期限。
- 浏览器扩展版本同步升至 0.3.255；本次服务端代码无行为变更，换装重点是扩展中断恢复链。

### 验证

- `pwsh -File scripts/check-all.ps1` 全门禁通过：扩展 16/16 行为套件（含新增 `verify-inflight-recovery` 14 格）、ESLint/语法、前端 typecheck+build、Rust clippy、Rust 373 测试。
- GitHub Actions PR #210 六项检查全绿后合并。

## [Unreleased] Issue #382 — 关注/粉丝关系清理工作台（未发布）

### 新功能

- 账号互动新增「关系清理」工作台：运营可以查看最新 following 扫描、机器预筛分组和扫描计数，逐账号人工确认/修正、写备注、批准清理、排除或加入白名单，并按显式选择创建小批量取关批。
- 工作台同页展示批次状态、pacing、首批核验要求、访问停点/熔断、审计台账、单账号 scan/request/readback 证据和只读反向粉丝观察清单；移动宽度下可复核和执行批量标记。
- 扫描来源取关单在扩展实际执行前会再次核对人工批准仍有效；入队后加白、排除、撤销复核或台账缺失时 fail-closed 结案，不点击取关。`verify_batch` 仍只能人工销记，没有自动放量入口。

### 验证

- `pwsh -NoProfile -File scripts/check-all.ps1` 完整退出 0，输出 `ALL GATES PASSED`；Rust 607 passed、0 failed、4 ignored。
- 本地 seeded 临时库 curl 实证：未复核创建批次 409；人工批准后显式批次 200，白名单账号按 `manual_whitelist` 跳过；证据端点可见 scan/review/unfollow/audit；在办首批 `verify_batch` 409。
- Headless Chrome DOM 包含人工复核清单、批量批准/排除/白名单和管控限额区域；390px 移动宽度截图可读。未做生产部署、真实手机或真实 X 页面验证。

## [Unreleased] Issue #194 — X 长文文件交付规范转换（未发布）

### 新功能

- 新增 `tools/x-article-publish/final-text-to-note.mjs`：把 `FINAL-TEXT.md` + `cover/cover-21x9.*` + 本地正文图 + `hook-x.txt` 的文件交付包一键转成薄壳链 canonical 发布包（`note.md`、`images/`、`quote-copy.txt`、`file-delivery-report.json`），输出前执行 parseNote/material 校验，缺件、远程图、目录外图片和原地覆盖冲突均失败关闭。
- `publish-article.mjs` 的钩帖入口优先使用 `quote-copy.txt`；`note.md` 同目录只有 `hook-x.txt` 时兜底直读，继续由既有 `quote-post.mjs` 幂等发布。

### 修复

- 仓库卫生门禁把受管长文薄壳的耐久幂等/回执目录 `state/article-shell` 列入合法状态，不再把真实发布链运行痕迹误判为临时代码垃圾。

### 验证

- `node checks/file-delivery-convert-check.cjs` 5/5（合成包 CLI 转换、默认原地转换不改源稿/钩帖、缺图/远程图拒输出、原地覆盖冲突失败关闭、quote-copy/hook-x 解析顺序）。
- 真实文件包离线转换抽查通过：`2026-12-20/free-ai-api-quota-map`（封面+5 张正文图）与 `2026-12-26/xmas-reset-season-all-in-one-roundup`（封面+无正文图）均生成 canonical 输出。

## [0.3.1]

工作台 0.3.1

修复
• 修复：安装包使用私有主仓更新地址，旧版迁移等待安装完成后再切换。


## [0.3.0]

工作台 0.3.0

新增
• 新增：统一浏览器路由身份与租约管理，会话归属与并发互斥更清晰
• 新增：可信安装器离线迁移激活通道，旧仓宿主可平滑迁移到新仓构建并保留全部数据

修复
• 修复：加固提交后验证与收口流程，状态不一致时如实拦截
• 修复：加固晚间回顾采集闸门，减少漏采与误判
• 修复：每日产出认领中断后的恢复路径
• 修复：支持从新版安全回退到已验证的旧版，无法保留数据时阻止回退
• 修复：扩展加载指定浏览器处理模块，首次并发请求共用同一实例标识


## [Unreleased] 事项 372 / item 274 — 扩展 0.3.151（r54，未发布候选）

### 修复

- 发帖核验不再把创建响应的 200 状态码和原帖编号直接当作确认：同次创建响应只能产出一个可直读的原帖编号，编号冲突或与原帖不一致一律待核，确认仍须原帖作者、时间窗、正文和媒体公开回读。
- 无编号时才进入有界备用查找；取消固定每八轮整页刷新，改为跨重载不清零的累计预算、停滞纠偏配额和无进展收尾；访问停点立即停止释放执行位。
- 脚本调用受本单绝对截止时间约束，超时不等于取消；迟到结果不得覆盖已结算终态，finish 保持单次写入并保留原始回执。
- 同发布目的此前尝试已有提交意图时，后续无意图未提交结果不能自动重排或退回授权；只有可证未进入提交或人工销账才放行。
- 提交后的公开回读、冲突核验与终态写入由正式执行路径实际调用的共用函数承载，测试只在浏览器读页、导航、时钟与写账边界注入替身；正式扩展没有测试开关。

### 验证

- 入口回放 21/21、共享核 9/9、提交后函数执行回放 10/10，均零外部写；提交前流程不在本次回放范围。
- Rust 定向测试：发帖核验 8/8、同目的重排闸 1/1、finish 实际入口 6/6；`cargo check --bins` 通过。
- 历史 `background-sw-r53.js` 保持原字节；正式 manifest 指向新增 `background-sw-r54.js`，`background.js` 与新入口逐字节一致，新增依赖 `postverify-core.js` 随包提交。

## [0.3.0] - 2026-12-17

### 新功能

- 旧工作台的桌面安装、Reader、插件中心与发行检查能力统一迁入私有 yangmao-ops 主仓，桌面发行不再依赖旧远端。
- 新增离线迁移入口：由用户显式选定新版安装包、配套签名清单与可信公钥，先验证签名、字节、版本和渠道，再进入正式安装与激活；不改写旧签名资产，也不向客户端分发凭据。
- 新增 Windows 桌面构建入口和单仓发行配置，更新地址与资产路径统一指向私有主仓。

### 修复

- 老客户端硬编码旧仓路径导致只改 update.json 无法完成迁移；离线入口改为复用正式安装激活流程，不依赖旧 updater 接受新 URL。
- GitHub Releases 发行夹具补齐 releases/latest 端点，离线验证发布、回读与拒绝分支全部可通过。
- 删除前归档按 GitHub 当前远端 refs 重做 v2 bundle，避免本机陈旧分支造成备份缺漏。

## [0.2.1] - 2026-12-16

D 阶段日报协作候选（PR #15，合并提交 `d26a133`）。

### 新功能

- 工作台新增「日报制作协作」入口：CEO 可从哈基米签发留存件或明确选定的真实文件建单，页面计算 SHA-256 并列出缺件；平面设计师与剪辑师按同一版本并行领取、检查点交付和逐项验收。
- 成片归档与平台结果分列：剪辑师本人以当前任务号和领取会话登记归档，平台结果由 CEO 独立登记；未知结果只标待核，不自动重发。
- 平台确认按平台域名边界、路径和帖子编号核对，拒绝占位域名、主页、错平台、域名后缀混淆和非数字帖子编号。

### 修复

- 页面按真实 GET 顶层快照渲染，兼容旧 `state` 包装；接口字段缺失时停止加载并报错。
- 产物表按平面设计师/剪辑师实际责任岗渲染，避免把产物当角色键导致空白页。
- 变更按真实签发包依据判定，只重做受影响产物；旧会话、过期任务和只自增版号不能覆盖新版。

## 扩展 0.3.149 — 2026-12-16

- 关注与取关在同一窗口交错办理时，归还原标签不再误判为人工接管。自动切换的标记只用一次，随后人工重新选中的页面继续保留。
## [0.2.0] - 2026-12-16

- C/D stages.



## [0.1.25] - 2026-12-16

- 短帖领取回执超时后，当前执行可找回一次原租约。任务已绑页、有提交意图、已过期或凭据不符时拒绝恢复，不重发旧帖。
- 每日对账优先读取原帖链接或唯一有效的发帖结果编号。缺编号时按原账号时间线进度继续查找；未到达目标时段单独报告。显示但对辅助技术隐藏的原帖配图按实际渲染及加载情况核验，保留媒体数及加载结果。
- 每日只读回采在本机请求超时或服务错误后可按同一租约恢复一次，仍须核对原发布意图、截止时间和访问停点。配套 Chrome 扩展 0.3.148（r51）。

## [Unreleased]

事项 338 修订候选 r50（manifest 0.3.147，BUILD_ID `item338-20261215-r50`；分支候选，未合并、未打包、未部署）。

### 修复

- 330 / task 5524：r49 历史字节恢复不动；新候选按同一 URL、窗口、文档复核，只对同一文档尚未加载完成的情况给 6 秒有界等待，漂移立即停止，第一次移除瞬错后最多再核对一次，实际动手前复查截止。确认回执已落账但关闭未成功时，按任务号保留台账并写明 `short_confirmed_close_unconfirmed`；关闭成功的注销结果可核查。
- 323 / task 5509：同号 `budget_wait:true,reasons:["article_dispatch_precedes"]` 先按合法等待处理，不再要求 `recorded`/`intent_at`；成功回执才核同 job、`recorded===true` 与合法 `intent_at`。已记录意图后过窗或改稿一律按 `unknown` 保留，不误报 `not_submitted`。
- 直连 intent 的同一次请求等待上限为 20 秒工程初值，并受 `job.deadline` 钳制；桥接和直连都只把带明确错误的 403、409 校验拒绝当未提交，5xx、断连、超时、响应丢失全按不确定零点击处理；不重发申请、不新增确认端点、不做事后查询授权点击。
- 点击闸门改为生产共用函数：最后一次 `view(act)` 前重验时间窗、jobs 条目租约、`finishUsed`、`force_closing`、墓碑，以及同文档账号、正文和媒体状态；任一项不成立不调用 `view(act)`。
- 取消 claim 前对 `job` 的提前引用和重复 `jobsTrack`；intent 专属截止在拿到 job 后才传入。等待若异单、夹带成功字段、执行被收尾或改稿，一律零点击；点击前最后一次 await 结束后重读真实 jobs 条目、租约、封口和窗口。
- `confirmedCloseResult` 移至 execute 外层作用域；失败时按同任务归属核过再保留 `short_confirmed_close_unconfirmed`，成功时注销台账，二者都不重复 release。
- 20 秒仍是工程初值，不是实测耗时；不据此认定 323 根因已解决，330 的真实 loading 状态未证实。

### 验证

- `checks/verify-closeout-paths.cjs` 22/22：C12 精确两次移除；慢加载与不同文档分列；confirmed 关闭失败保留原因接线断言。
- `checks/tab-pileup-recovery-20261215.cjs` 56/56：测试串联实际提交意图判断和直连请求函数，模拟网络响应，直接记录 `view(act)` 与 intent 请求；覆盖同号 budget_wait→成功、9 秒成功、过窗、无响应、500、畸形回执、改稿、执行被收尾及复核途中超时；所有未授权路径零 `view(act)`、零重复申请。
- 测试从 manifest 的 `background.service_worker` 读取候选并核对 BUILD_ID，不再硬编码 r49。四项扩展脚本语法检查通过。未运行本地全套、服务端测试、前端构建、打包、发布或部署。

## [0.1.24] - 2026-12-15

页面收尾批与写作交接 C 阶段基线（站长授权 #7 #8 合并、联合打包、内部发行和本机部署）。

页面收尾批（r49，仅分支候选，未发版）。

### 修复

- 窗口与标签的最终收尾统一走自建页归属边界：r48 已证实在关注、取关和 X 指标三条车道上的预约、绑定、导航、人工接管释放、异常恢复逻辑原样保留，管理版本随新分支升至 `tabfix-r49`，避免旧版标签被本版误回收。
- 指标专用窗口不再因为 `finish` 回执失败留成 800×600 尸体；页面按原有逐页归属收尾回收，有界诊断记录继续保留，业务结论不变。
- 名单采集保留建窗时即带唯一自建 `reader-blank#ym-list-*` 标记的方式，绑定必须使用同一文档；无回执时按归属与证据保留或回收，下轮领取前继续走正式恢复边界。
- 长文传输在已核验只关闭本单自产页后，再用同一窗口空闲核验；人工页、漂移页、多标签窗、聚焦中的人工窗口一律保留。
- 新增专用窗口空闲核验接口：逐页关闭后重读窗口、标签、台账归属和调用方前置条件；查询失败、仍有页、人工接管、多标签或归属不符一律不报告空闲，窗口由 Chrome 自行回收。

### 验证

- 隔离模拟覆盖 300 个关注、取关、指标任务，并新增占用窗不报空闲、人工页混入、已发待核再确认、旧版归属继承等定向场景；31 项断言全过，受管页峰值 3、结束残留 0、人工页误关 0、重复外部写入 0、指标回执失败 6 单均回收。证据由 `checks/tab-pileup-recovery-20261215.cjs` 写入 `state/verification/page-reclaim-20261215-r49/isolated-report.json`。
- CI 同款服务端测试 160/160 通过；`npm run build:next` 通过；`node checks/ui-module-load-check.cjs` 9/9 通过；51 个生效扩展脚本 `node --check` 全部通过。

写作交接 C 阶段与效果统计基线（item 309 修订；隔离实现，未上线）。

### 新增写作交接与效果统计基线

- `POST /api/days/:date/drafts/:fact/:channel/writing-handoff` 串起送校、校对两栏、哈基米终审签发、CEO 登记和正式六步交接；服务按同一原单、版本、动作和接收岗去重，校对不签发、CEO 不代审，签发后只生成正式工作台待办与通知，不自动放行或发布。
- `GET /api/days/:date/writing-handoff`、`GET /api/writing-handoff/:id` 回读交接事件、通知对象、版本关系和六步链；岗位待办与详情通过 `writing_handoff` 字段显示同一份链，后续步骤按正式 `role_work` 状态回读。
- `GET /api/effect-metrics` 未确认正式启用时观察窗保持为空、分母与改善率记 `null`；历史参考窗口按固定日期回读，不冒充上线效果。看不到的人工纠错、误拦、错版、重复外发、取消后重启和按时完成记 `null`。

#### 写作交接与效果统计基线验证

- 9 项写作交接定向测试与 2 项效果统计定向测试通过，覆盖五类异常回放、零硬错与未核区分、旧版迟到不覆盖、无证据不补历史及版本意图区分。
- 同分支修订：十二个业务动作回读完整链；送校、签发与 CEO 登记分别绑定各自任务。CEO 缺登记动作或自身包未签收时拒绝且不派交付，正例按该任务自己的包签收后才生成写手交付单；写手交付签收后才派发布单，发布岗领取不自动放行。前四步完成时间取同一交接的业务事件时刻，后六步取正式岗位单事件时刻；岗位动作由正式 `role_work` 接口在现有事务内验证日期、角色、版本与会话后办理，签收按请求包号拒绝过期包。
- 隔离 HTTP 全流程实测写入 `state/verification/item309-c-e01-20261215/`：脚本 `checks/prepare-item309-isolated.py`、`checks/run-item309-isolated-server.ps1`、`checks/item309-isolated-http.ps1`，结果 `isolated-report.json`；逐事件断言预期状态，未列入失败名单的非 200 一律失败，缺事件也失败，并记录实际任务号、包数、通知数、持有人和版本。
- E01 `effect-metrics.json` 保持启用未知：观察窗空、样本 0、改善率 `null`；`production-baseline.json` 以生产库 `mode=ro` 聚合给出 12-08 至 12-14 的 192 个 X 最新稿及逐日分母，只作历史参考，不冒充正式基线。

## [0.1.23] - 2026-12-15

发布单统一推导批（item 309 B 阶段；站长授权合并、内部发版与本机部署）。

### 新功能

- 工作台发布单统一推导（item 309 B 阶段，服务端）：`GET /api/role-work/open`、`GET /api/days/:date/role-work` 与 `GET /api/days/:date/role-work/:id` 三处按同一观测时刻、同一套真实业务规则，算出实际结果、剩余动作、归属岗位、排期到期/截止/领取/提交意图/平台发布/确认时刻、原帖链接、证据位置与全部执行尝试。原 `state`、`next_action`、`next_role` 等工单字段一字未改，推导结果以 `publication` 字段并列附加，界面按它显示实际结果与下一步。
- 发布单状态口径落定：未到期、到期等待领取、在途、已有提交意图待核实、明确未提交、已取消或已被新版替代、已确认发布、证据冲突、无到期记录、交付包已交未收、已放行未入队、未找到执行关联，各自独立成类，不再把已发布的单读成「等待交付」或「等待发布」。超时判断只用既有 `settle_expired` 的截止与提交意图规则，不引入任何臆造阈值；无到期记录的单不按上次领取时间报警。已确认发布不再建议发布，原单是否还欠交接单独列在 `pending_handoff`。
- 隔离观测时钟 `serve --observation-clock <RFC3339>`：按指定时刻重放发布单推导，只读打开库、禁写端点、禁后台时钟，仅供隔离副本复验使用。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- 同一发布单的多次尝试全部保留：同版重排与升版各自独立成行，旧版本标为「已被新版替代」并注明替代版本，不再被最新一次成功覆盖；`browser_extension_regrants` 的前序状态与回执只按观测时刻之前可见的部分还原，晚于观测时刻的重排不读取任何字段。
- 推导证据不携带稿件正文与回执正文，只留表名、记录号、时刻与判定所需的最小字段。
- 已确认发布的单不再因工单 `claimed` 被转成交接待办：交接状态改由「发布单实际冻结包指向的那个来源交付包」判定，来源包已签收即交接已完成；来源包确实已交未收时才剩一件交接待办，责任在来源单接收人，归入可办理。原工单状态与字段仍一字未改。生产实测 291 张 publish 单只有 2 张真做过交付，305 张未结发布单的来源包全部已签收，按 claimed 推断欠交付会把已发布单普遍误派给 CEO。
- 没有可核对的来源交付包时如实报「缺来源交付包」，不按工单状态推断欠交付，也不指派负责人；证据不足不得报成需要谁处理。
- 汇总接口在同一次读里给出当前有效到期未领数量，并区分正常等待领取与已超期，另列未到期与缺到期记录的单；已确认发布、已提交待核与已收尾的失败不计入到期未领，超期只按既有 `settle_expired` 的截止判定，不引入任意时限。
- 到期未领不再按回执原因前缀判定，改为看有效尝试、实际领取证据、截止时间与是否已收尾：已领取过的过期单（`expired_after_claim`）绝不计未领；已被时钟结算的历史终态单（`expired_before_claim` 等）单列在 `historical_expired_unclaimed`，不与当前业务混算；只有执行单在观测时刻仍未收尾、确实没被领过、已过截止且无后续版本接替的，才算当前逾期待领异常，并给出 `overdue_task_ids` 便于直接定位。
- 无需动作的单不再有「待处理人」：`owner` 与 `owner_role` 留空，原工单经办人另列在 `work_order.assignee` 与 `work_order.recipient`；界面上的「负责/下一步」不再用 assignee 回填空归属。只有发布单走推导口径，非发布单仍显示原来的 `next_role` 与 `assignee`。
- 到期未领只依据当前有效尝试判定：旧版被新版替代不再把当前这次真实到期未领的超期一起排除；历史未领过期只统计收尾原因确实是过期类的终态单，因撤销、销账、账号未确认等其他原因失败的终态单不计入。
- 今天页「待办原单」入口直接显示跨日统计口径（观测时刻、到期未领、其中超期、未到期、缺到期记录，以及单列的历史已终结未领过期数），不再是只有旧版首页面板才有汇总。
- 终态不再无条件成立：`not_submitted` 必须能证明它在观测时刻已经收尾——回执带不晚于观测时刻的收尾时间戳（结算、销账、完成等），或截止已过且没有提交意图。真实形态是任务 5443 / job 298：执行行状态已是 `not_submitted`，但到期（12:30）、截止（13:30）与领取（12:30:09）都晚于观测时刻 11:41:42，回执只有原因码、没有收尾时间戳；把它当成已收尾就是提前报出未来结果，会把该单从「未到期」里挪走（未到期由 10 变 9）。现在按观测时刻如实判为未到期，不计当前逾期待领，也不计历史未领过期。
- 岗位卡不再自相矛盾：发布单上方已显示服务端推导的「已确认发布」，底部却裸写原工单的 `处理中`（原工单确实停 `claimed`，只是发布已由回执确认）。现在并排写清「原单状态：处理中」，不再裸写一个词。发布单自身没有交付包（稿在来源单的交付包里），「稿版」不再取本单 packages 显示「—」，改取服务端推导的实际发布版（任务 5439 为 r2）；非发布单仍按自己的交付包显示。
- 已确认发布的岗位卡直接给出有效原帖链接（`publication.permalink`），不再要跳去别处找。
- 隔离回放按观测时刻还原工单：观测之后才创建的单、之后才记的事件都不该出现。真实形态是任务 5519：创建于北京时间 13:10，而回放观测时刻是 11:41:42，它原先因 `state='claimed'` 被跨日待办收进来、在今天页当日回执里显示成 13:10 的交接、并被判成「未找到执行关联」的待核对项。现在三个岗位读取入口（`/api/role-work/open`、`/api/days/:date/role-work`、`/api/days/:date/role-work/:id`）按同一观测时刻一致处理：该单不出现，详情明确说「观测时刻还没有这张任务单（该单在观测时刻之后才创建）」。事件覆盖不全（关注班自动收尾等不写 `role_work_events`），所以状态仍以库里当前 state 为准，只用可见事件判断单是否存在，实时模式完全不受影响。

### 验证

- `cargo test --locked --bin yangmao-ops`（CI 同款三条 `--skip`）160/160 通过，其中发布单推导定向测试 24 项（另有工单回放定向测试 `replay_hides_tasks_and_events_created_after_the_observed_moment`：观测之后才创建的单不出现、观测之后才记的事件不出现，实时模式不受影响），原 23 项为：2026-12-15 task 5439 / job 296 的 11:32 未到期、11:39 未到期、11:40 到点等待领取、11:40:09 领取在途、11:40:24 已有意图待核实、11:40:31 平台已发但回执未落、11:41:42 确认发布，且早于事件时刻的观测点不泄露后续领取、意图、发布与确认时刻；另含 4909、4843、4874 替代关系、unknown 待核、已排等待外部、已取消、已放行未入队、无执行关联、无到期记录与证据冲突各一例，以及来源包已签收不再转 CEO 待办、来源包已交未收只剩交接、来源单后续版本漂移不构成待交接、无来源包缺证据不指派负责人、汇总区分到期未领与超期共 5 项新增用例。
- 隔离副本（生产库 SQLite 在线备份）固定观测时钟实测：299 张未结发布单全部给出推导，执行尝试 387 次；列表、详情、日列表三处对同一张单给出完全一致的推导；写端点被隔离模式拒绝（403）；隔离库 SHA-256 前后一致，零写入。
- `npm run build:next` 通过；`node checks/tab-pileup-recovery-20261215.cjs` 26 pass 0 fail；`browser-extension/*.js` 共 50 个脚本 `node --check` 全部通过。
- 前端模块加载检查扩到 9 项（`node checks/ui-module-load-check.cjs`）：除模块顶层求值与同形状误用扫描外，另按真实样本断言岗位卡取值——发布单稿版取服务端推导的实际发布版（任务 5439 为 r2）、已发布单不再裸写矛盾的原单状态（写明「原单状态：处理中」）、非发布单稿版仍取自身交付包、非发布单状态仍只写状态本身。
- 新增 `checks/ui-module-load-check.cjs`（只复用 vite 自带的 esbuild，无新增依赖）：静态扫描「类型标注与字面量赋值混写」的同形状误用，并真实 import `ui/role-work.tsx`、`ui/open-work.tsx`、`workbench-next/today.tsx`、`workbench-next/work.tsx` 四个模块，确认模块顶层求值不抛异常。用修复前的版本回放验证过：两道闸都报出 `ReferenceError: p is not defined`，修复后 5 项全绿。该检查已接入 CI 的 Frontend production build 步骤。
- 隔离副本固定观测时钟复验（2026-12-15 11:41:42）：311 张未结发布单的 `pending_handoff` 全部为 false，5439、4909、4843、4874、4915、1764、1889 等已发布单都不再转成 CEO 待办；列表、详情、日列表三处对全部未结单给出完全一致的推导；写端点被隔离模式拒绝（403）；隔离库 SHA-256 前后一致，零写入。
- 汇总口径实测（同一快照，固定北京时间 11:41:42）：当前到期未领 0、其中超期 0、未到期 10、缺到期记录 0；历史已终结未领过期单 1（task 16，从未领取过的 11-29 单），6 张已领取过的过期单（task 280、282、3533、3541、3543、3547）既不计未领也不计历史未领。211 张无需动作的单 `owner` 与 `owner_role` 全为空，原工单经办人另列。
- 终态可见性定向回放：新增 `terminal_state_without_visible_settlement_is_not_reported_before_due`（任务 5443 / job 298 的真实形态：状态已 `not_submitted`，但到期、截止、领取都在观测时刻之后，回执只有原因码）——该单判为 `not_due`、归「等待外部」，计入未到期，不计当前逾期待领，也不计历史未领过期。上一轮那条 superseded 用例的旧版回执原先不带收尾时刻，与真实数据形态不符，已按真实形态补上 `at` 后再验证「旧版仍标为已被替代、新版真实到期未领的超期不被排除」。发布单推导测试 24 项、服务端全量 160 项（CI 同款三条 `--skip`）通过。
- 真实「已交未收」形态复验：在隔离副本上把发布单 572 的执行单冻结包改指向来源单 568 的第 2 包（该包已交未收），服务端判为「已确认发布 + 仅剩交接未完成」，归可办理，归属来源单接收人「统筹」，并给出缺什么（来源交付包 568 第 2 包已交未收）；同批的 5439、4909、4874、1764 不受影响。

## [0.1.22] - 2026-12-15

标签积压回收批（r48 临时页生命周期 + 取关重试封顶；站主授权本批内部流程）。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- 关注、取关和 X 指标回采自动临时页改由统一生命周期管理（扩展 0.3.145 / `background-sw-r48.js` / `BUILD_ID=tabreclaim-20261215-r48`）：建页前先落唯一 `reader-blank#ym-<lane>-<uuid>` 预约并绑定浏览器会话，正常、跳过、异常、取消、超时、空白页、导航失败、回执失败、worker/浏览器重启均纳入回收；只关闭仍可证明归属的本版自建页，人工激活/接管页释放保留，归属不明不关页，迟到回调不能作用于下一单。恢复接入扩展启动与三条执行位置领取前，并按车道单飞；自动流程不再认领旧 session/历史页。
- 指标回采 `finish` 回执失败不再把 800×600 专用窗口留作 evidence（298–303 六连本地读写失败长期残留的直接分支）：页面照常清理，只在 `ym_metrics_retained` 留任务、标签、结果与失败原因的有界诊断记录；回执失败不把业务改判成功，也不重复回采。
- 取关队列 `MAX_UNFOLLOW_RETRIES` 2→1：仅保留首次 5 分钟退避重试，重试仍只限原有未确认可重试清单，未知写入不重做。

### 验证

- `cargo test --offline --locked --bin yangmao-ops` 138/138 全绿（测试夹具使用临时独立库）。
- 隔离纯内存 300 单模拟（关注 100、取关 100、指标 100，26 项断言）通过：受管临时页峰值 3、结束残留 0、用户/接管页误关 0、重复关注/取关写入 0、指标 `finish` 失败 6 单均回收并留诊断记录；证据 `checks/tab-pileup-recovery-20261215.cjs`、`state/verification/tab-pileup-20261215/isolated-report.json`。
- `cargo build --offline --locked --release --bin yangmao-ops` 通过，候选在产 exe SHA-256 前缀 `3C659C69`（rustc 1.93.1）；上线心跳与自然业务回收见换装回执。

## [0.1.21] - 2026-12-15

取关重扫死锁根治批（站长亲令补取关收官，CEO msg_77d0adc6d61f 授权换装）+ B-014 封面误报修复记账。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- 超龄取关死单不再压死候选重扫与领单（服务端，本批核心，24e12d7）：12-13 全灭批 349 对象中死单终态（unknown）的 role_work 永远卡 claimed、人工动作行永不确认，has_conflict 把这三对象永久视为在办、00:06 候选扫描永远跳过；更深一层，即使扫描放行，verify_origin 在领单时检查同对象未结人工动作，死单遗物让每张重扫新单领单即死（not_submitted/original_relationship_changed），整条「超 24 小时未回关自动重扫」机制对死过一遍的对象事实上不存在。修复为超龄死单豁免：取关队列里 deadline 已过且非 queued/leased 活跃态的行，其未收口状态与挂起动作不再压制重扫（has_conflict）也不再拦截新单（verify_origin）；action_unknown 观察格、无队列行的人工单、同日同 intent 照旧压制，语义未动。cargo test 138/138（新增 5 例：死单不压、活单照压、无队列行动作照压、verify_origin 两侧各一）。
- B-014 封面装版 cover_ok 误报根治（00fd15f，CEO 派修）：封面装版服务端持久化回读+发布后在网实读双闸，cover_ok 标志位不再单独作数；本条随批记账，实证归发布链验收。

### 验证

- cargo test 138/138 全绿；三对象（shitunote/tangxc9ke/zxcb7788）回插重排与领单实证随本次换装执行。

### 边界声明

- 死单遗物本身（4373/4408/4630 的 unknown 行+挂起人工动作+卡 claimed 的 role_work）未动，销账走正式裁处不在本批；unknown 产线源头（对账不回的 browser 流程）未根治，归 item 297/274。

## [0.1.20] - 2026-12-14

关注派单「一枪毙命」根治批（CEO 急件）：10:44 run 95 派单事务被事务看门狗 sqlite3_interrupt 散射强杀（sqlite OperationInterrupted），落 failed 终态后当天整条关注链永久关门——扫描锚定只认 success/partial/empty、waiting 之外不重开、连续班同日不立新行，下午至晚间零扫描零候选，全天只关注 59 人。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- 派单失败终态分类（服务端，本批核心）：relationship_dispatch 的 OperationInterrupted/DatabaseBusy/DatabaseLocked 不再落 failed（Busy/Locked 原落不重启的 timeout 等同死亡），归进 waiting（reason=relationship_dispatch_interrupted）可重开通道；回执如实写明本轮未写新关系单、已确认成果保留在原班、下一巡检自动重跑。其余 sqlite/非 sqlite 错误维持 failed 终态语义不动。
- 中断重试接续（服务端）：waiting 原班重开时以当前捕获走 growth_update 通道重新评估（事件标注 interrupted_dispatch_retry），绕开 run_managed 的 prior_slot 短路——不喂捕获的话自动模式 resume 会落 skipped 终态，链照样死。重跑 merge 语义保住既有 partial 成果，growth_target_already_dispatched 去重保证不重复派单；捕获缺失时按 incomplete 证据如实落 partial，不加派、不覆盖已派行。

### 验证

- cargo test 133/133（新增 3 例：interrupt/busy/locked 三分类矩阵、非中断类维持 failed 终态、端到端中断重跑——被中断原班一次巡检内回到 partial、71 号既有派单成果保留、重跑命中去重零新增派单、事件标注 interrupted_dispatch_retry）。

### 边界声明

- 未动看门狗散射机制、扫描锚定白名单与扩展任何文件；写拥堵专项另案。候选产能恢复依赖在台捕获，capture 缺失时原班如实落 partial 待料，链条不再因存储事故死亡。
- 生产实证（扫描复活、run 95 原班重开）随换装后首个巡检周期可见，由 CEO 侧对账确认。

## [0.1.19] - 2026-12-14

access_stop 无意图单重排死锁根治批（CEO msg_b68dda360b6f 派修急件）+ v0.1.18 后在产批次归并记账。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- access_stop 无意图单重排出口（服务端，本批核心）：领取即中和的 access_stop 单从未投出、授权当时已退回，但 enqueue_publish 对它没有任何重排出口——writeoff 只收 unknown+intent、ChangeUnusedSchedule 拒终态、系统级无路，日报 D-0013（job284）与 x13（job269）两单因此锁死。新增出口：state=access_stop 且 intent_at IS NULL 且回执引用停点已销或基表行不存在（孤儿引用，fixture 污染清理后形态）且当前车道无存活停点时，按 not_submitted 同单重排同路办理（regrants 台账留痕+prior_receipt 保全+reschedule 事件）；引用停点仍存活或有提交意图维持原拒因只能对账。五用例测试：孤儿引用放行/已销放行/存活引用拒/车道存活停点拒/有意图拒。cargo test 130/130。
- item297 每日对账结算竞态+B站 BV 身份裁定+claimed 掉线回收（dff7f81，站主授权实测批）与扩展 0.3.144/background-sw-r47 随装（7bfbdbf）：13:34 已在产换装（exe sha256 前缀 6DD6D2ED），本条记账归并。
- publish-article 冷启动自闭环（bf7bd6f）：找不到 x.com 标签时自动开 compose/articles+水合重试外壳，冷启动三连实测；重排目标时刻过期 409 文案拆分如实报因。
- publish-article 发前幂等闸（73414a9）：pub-01 双帖事故根治——建稿前读 x_local_dispatch，digest 一致+帖在网拒发报已发链接，配套授权删帖器 delete-post.mjs（a0398de，oEmbed 回验 404）。
- 串帖自动化（5ceb364+4fa5326 站主 12-14 令）：publish-article production/harness 成功后自动配发 quote 钩帖，钩帖成败不影响长文落账退出码；quote-post /quotes 页幂等闸秒级命中防双发，harness 双发删验证通过。
- mint 复用槽择优绑定（a228214）：合集铸槽撞已绑他行空槽死锁根治。
- B 站核验链三项（fa01789/2701277/ddd0f2d）：每日回采按北京时间和提交意图去重、核验独立窗口归属、手动补采与定时班共用头像浮层核验。

### 验证

- cargo test 130/130（含新增 access_stop 五判据）；release 构建通过；job284 重排验收（rescheduled=true 且状态回 queued）换装后由 CEO 执行。

### 边界声明

- 未验证真存活停点下的生产拒绝路径（测试库内五判据已覆盖，生产暂无存活 x-short 停点）；x13（job269）与日报（job284）的业务重排补发由 CEO 侧办理。

## [0.1.18] - 2026-12-13

发帖核验失明止血与标签堆积根治批（12-13 晚事故，CTO 三轮评审裁）：16 个发帖核验冤案单按旧设计永久留尸标签，受管 Chrome 堆到 59 进程/11.5GB 致站主 explorer 内存溢出；兜底改判时覆盖写回执湮灭全部第一手证据。服务端+扩展联合批次。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- P0-1 证据湮灭止血（服务端）：兜底改判 confirmed 时首版 finish 回执原样并入 first_finish 键（解析失败保留原文，重复结算不嵌套不覆盖），顶层 confirmed/permalink/settled_by 兼容不动。trace/mutation/失败原因全部可回读。
- P0-2a 回执裁剪条目保全（服务端）：mutation 条目永不丢——derived.tweet_rest_id 可能只长在末条，删条目等于掐死 status_verify 快速核验通道。只缩诊断文本（400 再降 160 字符），条目与结构化判定字段逐字节保留。finish 落库读回至 status_verify 链库内往返测试。
- P0-2b 逐轮扫描档案（扩展）：rounds_detail.log 按轮各存一行（articles_seen/候选地址/判定 reads+consistent/重载结局四态分流），首 12 行原样+末 24 行滚动+中段丢弃计数。trace 折叠只存末轮快照、view 无 scan 时复用上一轮幽灵数据两个失明诊断障碍清除——下一单真实失败即可实锤 reload 风暴自残 vs hint 早死。
- P1 留尸废除（扩展）：回执落库成功即回收标签（unknown+intent+durableTerminal 三闸，归属/文档/草稿/模态核验不过照旧保留），个人主页纳入关闭评估但只认精确的预期账号主页（原正则把 x.com/home 误认个人页跳过脏页保护），模态/人工接管检查前移。未落库照旧留尸（唯一证据副本）。
- 收尾作用域灾难根治（扩展）：execute 收尾原在 finally 读 try 内 const 的 expected，ReferenceError 确定性打死两条收尾路——留尸废除从未真正执行。提取模块级 closeoutShortTab 参数全显式零闭包穿透，账号由 execute 顶层供应缺失保守处理。
- P2 僵尸收割器禁用自动接线：全车道仅凭内存 refs+时间关闭的危险已证实（SW 重启丢引用后在途写单可被误关），函数保留供显式调用，重启用需逐车道白名单+在途租约核实+真实换装边界注入。

### 验证

- cargo test 114/114；closeout 收尾 harness 7/7（驱动真实函数链非仅页内函数）；pagestate 负例 harness 13/13；zombie 收割 harness 7/7；node --check 双过；扩展与 background.js 逐字节一致。

### 边界声明

- 未验证在产自动关页（等首个真实结案）；未判定核验失明主因（等下一单真实失败的 rounds_detail）；存量尸体另案清扫（item 293，站主+CTO 裁决链）。
- 扩展 0.3.139/background-sw-r42.js BUILD_ID=closeoutfix-20261213T154500Z-r42。

## [0.1.17] - 2026-12-13

跨班告警解消缺陷修复+回执超限分层裁剪批（item 294 归实施队列+P0-2 CTO 12-13 评审裁他人在途归并）。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- 首页技术死亡告警生命周期与 task_run 解耦（item 294）：resolve 语句原绑定 day AND task_run，跨班后旧告警成永久孤儿（rowid 7 实证：12-12 15:16 开，41+ 干净批触达不到），开闸同病按班重复放行。告警语义是「读取器车道当前是否处于技术死亡连击中」，连击断裂即恢复——解消改为不受日/班束缚全局关张，开闸去重同样改全局判定。rowid 7 孤儿随换装后首个非技术收口批自动销案，零数据迁移。
- 回执硬限 48000 字节超限处置改为分层裁剪诊断（P0-2，CTO 评审裁）：重扫诊断增强后最坏载荷顶破帽线，拒收饿死链与 r26 加帽初衷相悖。三层序——mutation_evidence 长文串逐条截 400 字最多留 2 条、扫描 posts/entries 数组留前 2 条文本截 240 字、trace 中段丢弃保前 8 后 24——业务锚点（state/permalink/published_at/reason/stage/checks）一律不动，裁剪在回执里如实标注（receipt_cap_clipped/dropped/trace_trimmed_middle），recorded 必须仍是 true。归并时修复借用检查编译错误（arr 借用活着期间写 r[scan] 冲突，计数改本地变量延后落）。
- cargo test 107/107。

### 边界声明

- 扩展零改动；纯服务端批次。
## [0.1.16] - 2026-12-13

写层 stall 根治批（item 273 方向 A，CEO 批准动工）。病灶实证（12-13 全天三次复发，time 实测钉死）：单个写事务在 SQLite 锁内卡死后，写闸门持窗 8 分钟以上隐形（tx-slow 只记完成的持窗，在飞事务是遥测盲区），排队写者 gate_wait 连环顶格 8000ms，读池被连坐拖死；J 盘 IO 拥塞（magpie 扫盘放大器）拉长事务执行时间使偶发转高频。进程重启是此前唯一解法。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- HTTP 写请求墙钟死亡线 20 秒（YMA_TX_DEADLINE_MS 可调）：写通道响应到点未完结即宣判，客户端拿明确 500「本地记录写入超时，已放弃执行」——闸门立即释放、busy 重放链随 timeout 销毁、spawn_blocking 现场遗弃。sqlite3_interrupt 实测无法打断 busy-timeout 旋转（SQLite 3.45 pager/wal 锁重试循环无 interrupt 检查，sqlite3.c 66595/60625 行），syscall 级 IO 卡死同样不可中断，请求级死亡线是唯一确定性语义。
- interrupt 看门狗后台线程：连接池创建即注册 interrupt 句柄，每秒扫描三目（写闸持窗/计量事务/写泳道借出超龄，任一越过死亡线）即全库 interrupt——对执行中语句形态的真凶确杀（VDBE 逐指令检查 SQLITE_INTERRUPT，显式事务自动回滚），对空闲连接 no-op 零误伤。watchdog.interrupt 落 tx-slow.log。
- 复现验收（外部持写锁 8 秒/死亡线 3 秒压单）：首个写者 3.0s 明确 500、排队写者 6.0s 明确 500、锁释后写者 7.1s 成功、读全程 10/10 存活、全部 20 秒内完结——顶格连环爆仓形态消失。cargo test 107/107。

### 边界声明

- 死亡线杀的是响应不是事务：孤儿现场若在 syscall 卡死后自己恢复完成提交，客户端看到的是假失败。端点幂等形状兜底（finish/intent 状态机天然幂等、x-handoff revision 乐观锁、unfollow 链 original_task 锚定），幂等审计明细随验收回执落。
- 每次死亡线触发烧掉一条池连接（孤儿持有不还），池容量单调损耗；进程重启从被迫变从容（stall 不再拖死全站）。方向 B（IO 源头治理/magpie 降权或迁库）CEO 裁降为观察项。
- 扩展零改动；纯服务端批次。
## [0.1.15] - 2026-12-13

xpublish 长文发布装版水合竞速修复批（CEO handoff 实证：pub-02 装版首轮 51 对 33 丢 17 段+两轮 create_button_not_found 速败，窗口还原前台后一轮全绿——同族病第三条受害通道）。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- cdp9368.mjs 懒拉起去除 `--start-minimized`：窗口级最小化优先于标签级 bringToFront 与焦点模拟，渲染节流重导致导航后水合失败（create 按钮永不渲染）；发布车道是独立实例不受共享纪律窗口约束，抗冻结三参保留兜底
- publish-article.mjs 导航后固定 sleep(5000) 改水合轮询：等 create 按钮或 empty_state 锚点出现再动手，上限 15 秒，超时明确报 create_button_not_found_hydration_timeout 而非盲目点击
- 离线仿真验证：无按钮场景正确超时返回 false（1531ms/1500ms 上限），注入按钮场景 0ms 立即通过

### 边界声明

- xpublish(9371) 实例今晚 21:45 北京按 item 290 拆除（站主令），本批是拆除窗口前的过渡修复；拆除后长文发布链暂停至扩展车道迁移收官（item 250 系列）
- 服务端与扩展零改动；本批只影响下一次懒拉起冷启动与下一次装版运行，不触碰在跑实例
## [0.1.14] - 2026-12-13

扩展「已有终态」无害噪音吞没修复批（站主实机目击 chrome://extensions 错误按钮，排查实证：Uncaught (in promise) Error: refused: 已有终态，源自 r34 时代背景字节）。根因：服务端幂等终局护栏对重复 finish 的正常拒答（本单已结账/核销/看门狗结案）被上层 rethrow，在扩展错误页累积无害噪音条目，还喂看门狗每拍重试同一具尸体。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- finish 传输链对「已有终态」按已丢弃吞没（discarded+terminal_refusal），语义与僵尸单发令牌一致；真实传输错误照旧上抛——收敛的是噪音不是证据
- 服务端零改动；扩展 0.3.135→0.3.136，SW r38→r39，BUILD_ID terminalswallow-20261213T062028Z-r39

### 边界声明

- 羊毛团发布助手（0.6.0，视频上传表单填充器）实机核验当前零报错，其 SW「无效」显示是 MV3 空闲休眠的正常形态不是故障；站主所见的两个错误按钮之一是它的历史残留，已随重载清空
- 错误页存量条目（r34 时代）属历史化石，换装机理不再产生新条目；如需清零在 chrome://extensions 错误页点「全部清除」即可，不影响任何链路
## [0.1.13] - 2026-12-13

取关重试续办幂等死锁修复批（CEO 第四轮实测 msg_b9c3455427cb：端到端首单取关成功 4208 落地，同轮查出的残留缺陷——4194 第二轮 Observe 撞「原单已有观察或意图，不重复写入」死 workbench_rejected 终态）。根因：幂等闸本意防同一轮重复登记，却把重试轮的新鲜观察一并拒绝，全部重试单第二轮必死，重试链从未真正收敛过。同一轮还实证了 v0.1.12 的 pacing-新鲜度根治有效（12 秒窗矛盾定性成立）。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- Observe 闸改续办语义：无意图（manual_status 优先拦住，意图在场绝不覆盖）且已有观察时，新观察严格晚于原观察才允许覆盖写库，相等或更旧一律拒（防旧证据冒充）；首办轮无观察时行为不变。evidence_valid_until 派生自 before.observed_at，覆盖后时间窗随新鲜证据更新是续办语义的要求而非放宽
- 与非队列通道 observe_night_review 的「只允许更晚观察覆盖」既有语义对齐，不新增账本形态

### 验证

- cargo test 107/107 绿（续办属单行条件放宽，由生产重试单 4207/4194 族的下一轮实战判生死）
- 4194 实证锚点：首轮观察 05:45:19Z 落库后 unfollow_control_unconfirmed 重试，第二轮 05:50:34Z 死「原单已有观察或意图」——修复后此路径放行新鲜观察覆盖

### 边界声明

- 本次纯服务端修复，扩展 r38 字节不动；换装仅重启服务端进程（秒级）
- 4194 的终态死单由 CEO 回插处置；4207 正在退避中的重试单会自然撞上修复后语义
- 今晚 00:06 自然批 349 单为首办单不受影响（CEO 已定性），本修复保的是批内退避重试链
## [0.1.12] - 2026-12-13

取关 begin 同读新鲜度结构性死锁修复批（CEO 第三轮实测回执 msg_d15b7bba12c9：4195 死于 decision_not_eligible「原单已登记意图，或当前文档、对象及关系不一致」，疑为误拦）。实证钉死：4195 的 四项身份因子（manual_actions 空、source=workbench_chrome_night_review、observer、uid/profile 一致）全部成立，唯一 false 的因子是新鲜度——观察保存于 05:45:52.78Z，finish 落于 05:46:16.55Z，间隔 23.8 秒，而 same_read 只接受 12 秒内的读。根因是结构性时序矛盾：pacing 最小间隔 8 秒加 0-7 秒抖动，排在 begin 之前，同读新鲜度上限 12 秒——pacing 一生效（几乎每个单），没有任何单能过 begin。与 CEO「至今没有一单完成过真正的取关点击」完全吻合。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- pacing 通过后、begin 上行之前重读一次页面，用新鲜读构造 browser_evidence（纯 DOM 读，不产生 X 写请求、不占 pacing 预算）；读不到观察态说明页面在 pacing 期间变化，直接按可重试失败上报而不是拿陈旧证据撞 contract。begin 前移方案（pacing 前登记意图）经权衡被否：pacing 流产会留下未配对的意图行，制造另一类死锁；重读方案不新增任何账本形态，same_read 全部四条守卫原样保留零放宽
- 服务端零改动（新鲜度窗口与身份核验语义不动）；本次为扩展侧单点修复

### 验证

- 生产库实证锚点：4195 evidence（execution_trace）显示 plan 阶段 observed 探针非零、elapsed 43.8 秒——pacing+control_open 消耗的时间轴与时序矛盾定量吻合；修复后 begin 上行读距上行时刻小于 2 秒，12 秒窗内必过
- node --check 语法核验通过；端到端实证待 CEO 回插单复测（契约探针技巧无法模拟完整会话）

### 边界声明

- 扩展版本 0.3.134→0.3.135，SW 文件 background-sw-r37.js→background-sw-r38.js，BUILD_ID planreread-20261213T055700Z-r38
- 死线：今晚 00:06 北京（16:06Z）自然批 349 单为首验；4195 等死单由 CEO 回插重办
- axum JSON 错误体加固（extractor 拒答改 JSON 形状）属独立加固项，CEO 明示不进本单
## [0.1.11] - 2026-12-13

取关 lane 契约回归修复批（v0.1.10 引入的回归，CEO 复测 msg_280bea69bcba 实证：回插 8 单全灭 handler_interrupted，无一越过 open_profile 阶段）。根因经生产端点实测钉死：r36 扩展把 account_controls 诊断快照混进了浏览器读回证据上行体，服务端 FollowBrowserRead 契约 deny_unknown_fields，axum extractor 层纯文本拒答（unknown field `account_controls`，HTTP 422 逐字复现）——observe 请求根本没进业务 handler，扩展 response.json() 崩溃后 handler_interrupted 一锤终态。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- 契约修复（扩展侧，病灶所在）：account_controls 是随 execution_trace 落库的页面诊断快照，不属于浏览器读回证据契约。nightEvidence 与 relationship-follow.js 全部四处证据构造点统一收口到 browserEvidence() 助手剥除 status/account_controls；诊断内容不丢，仍随 execution_trace 落库。非枚举属性的取巧方案经核实不可行——chrome.scripting.executeScript 结果跨边界按 JSON 序列化，非枚举键不会传到 service worker，证据链会静默断裂
- 应答不可读不再一锤终态（扩展侧）：取关 lane call() 的传输失败/非 JSON 应答（extractor 纯文本拒答属此类）打上 serverReplyUnknown 标记并归类为新结案原因 server_reply_unknown——服务端状态未变、重试安全。区分边界：拿到服务端结构化 JSON 错误的拒答（workbench_rejected）照旧终态，那是业务结论
- 服务端 retryable_unconfirmed 纳入 server_reply_unknown（重试配额与 deadline 窗约束不变），测试矩阵补充：server_reply_unknown 可重试、workbench_rejected 与 handler_interrupted 维持终态，107/107 全绿

### 验证（CEO 要求的端到端复现）

- 按扩展逐字节形状构造 observe 请求对生产端点实测：r36 形状（含 account_controls）HTTP 422 纯文本拒答，报文逐字「unknown field `account_controls`, expected one of `account`, `profile_url`, `uid`…」；r37 形状（剥除后）HTTP 403 返回结构化 JSON（过 extractor 进业务层，探针用无效令牌所以停在鉴权，无任何状态写入）——契约修复实证有效

### 边界声明

- 扩展版本 0.3.133→0.3.134，SW 文件 background-sw-r36.js→background-sw-r37.js，BUILD_ID contractfix-20261213T061000Z-r37
- 部署顺序铁律：服务端 exe 先于扩展换装（server_reply_unknown 需服务端认账才入重试链；旧扩展 r36 在新服务端下行为不变）
- 8 单 handler_interrupted 终态死单不可自动重入队，补取关由 CEO 回插处置

## [0.1.10] - 2026-12-13

取关资格闸链锚定+交互期重试+探针证据保鲜批（v0.1.9 三修验收通过后 CEO 同法实测查出的三个新事实，验收回执 msg_fd442e80ad99）。背景：v0.1.9 验收四条全过，但连带查出资格闸对非原初轮次入队的单永远不通——重试重入队尚沿用原 task 可撞中 rounds 条目，补队新单的 id 永远不会出现在任何 rounds JSON 里，CEO 回插 10 单全灭 decision_not_eligible。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- preflight 资格校验改锚原关注事实链：队列单按 original_task/original_observation 指针对账（同 UID 确认回执+followed_manually 观察满 24 小时+无更新关系记录），不再要求「rounds 条目里 json_extract(task)=本单 id」；非队列单（旧手工通道）保留原 rounds 成员校验。重试与补队路径从此可办，今晚 00:06 自然批首办路径不受影响（原已合规）
- unfollow_control_unconfirmed 纳入有限重试族：它发生在意图登记之前、不携带平台事实，属交互期技术型失败（水合不全或控件实验形态），与真业务终态 already_not_following/relation_changed_before_action 严格区分——后者维持一锤终态不重试
- account_controls 探针快照改挂全部关键返回路径（observed/unfollow_control_unconfirmed 及关注 lane 成功路径）：execution_trace 逐读覆盖机制下，结案证据即为末次探针的真实 DOM 现场，不再残留水合期全零的早期捕获——修复前实证：followback_confirmed 成功单的 trace 里 account_controls 全零且 status 恒 account_unconfirmed，与肉眼所见的完整账号菜单脱节
- Rust 测试 +1（origin_chain 队列行锚定），108/108 全绿

### 边界声明

- 扩展版本 0.3.132→0.3.133，SW 文件 background-sw-r35.js→background-sw-r36.js，BUILD_ID eligibilityfix-20261213T053000Z-r36
- 重试配额不变（上限 2 次，退避 5/10 分钟）；unfollow_control_unconfirmed 与既有五类共享配额与 deadline 窗约束

## [0.1.9] - 2026-12-13

取关/关注线三修批（CEO handoff msg_d9a97c4bec9a，站长 12-13 亲批修复单）。背景：取关线 12-13 凌晨 349/349 全灭、关注线日间 17 单 browser_receipt_missing；CEO 对照实验钉死根因——后台冷导航标签水合冻结（25 单不干预全死 account_unconfirmed，3 单人工激活标签全部越过死点）。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- 共享导航激活（取关/关注两 lane 共用函数一次通吃）：navigateFollowTab 冷导航前 chrome.tabs.update(tabId,{active:true}) 激活工作标签，水合需要渲染帧产出的冻结形状消除；navigate 前记录用户前台标签，finishFollowTab 结案关闭工作标签时先归还原前台再关，避免 Chrome 默认激活邻位二次跳闪，用户自己切走的不抢回
- 失败不再一锤终态（服务端 relationship_unfollow_queue）：account_unconfirmed/profile_unconfirmed/document_unconfirmed/uid_unconfirmed 及租约超时 lease_expired_without_intent 五类失败，重试配额内（上限 2 次，退避 5/10 分钟）且 deadline 覆盖退避窗时自动重入队（retry_count 列经 PRAGMA 容错迁移），超限或窗口不够才落 not_submitted；已产生平台事实（manual action）的单绝不重入队，走原终态对账。重试链证据缀合累积不被终态覆盖
- 证据落库（取关 lane）：captureAccountControls 从写死 false 改常开，失败时 DOM 现场（控件存在性/可见性/可见域/document_visibility）随 finish 落库；补与关注 lane 同构的 execution_trace（阶段/耗时/末次探针/控件现场/重导航标记），服务端 Finish 接纳并入 request_evidence 证据数组末位
- 标签即关（站长 12-06 资源铁律）：finishFollowTab 废除「留标签当证据」行为，retention 恒为 continuation；tab-ledger 补 sweepEvidenceOrphans 启动清扫——存量 evidence 滞留标签经台账审计确认无人引用后 closeOwned 归属核验关闭并记录清理回执，证据进数据库浏览器不留尸体
- 扩展侧退避重导航（改动二的扩展半）：取关 lane 观察窗 9→22 秒（激活后水合需 7-12 秒实证区间），首轮超时仍为 loading/document_unconfirmed 时退避重导航一轮再上报
- Rust 测试 +5（重入队回退退避/上限终态/deadline 窗口拒重试/证据跨重试保留/retryable 枚举精确），106/106 全绿

### 边界声明

- 关注 lane 服务端 Finish 重试未纳入本批：browser_receipt_missing 根治在修复单边界外（等 execution_trace 上线后下一例自然捕获再定）；关注 lane 的导航激活与前台归还已通过共享函数生效
- 扩展版本 0.3.131→0.3.132，SW 文件 background-sw-r34.js→background-sw-r35.js（Chrome unpacked SW 按文件名键控缓存实证纪律），BUILD_ID unfollowretry-20261213T044300Z-r35

## [0.1.8] - 2026-12-13

SQLITE_BUSY 应用层重试批（v4 池层放大根治后的单写残余形态收口）。隔离验证：外部写锁 8 秒期间，写请求首次 busy_timeout 失败 500 后被中间件克隆重试，锁释放瞬间落闸成功——HTTP 视角从「busy 即 500 人工重试」变成「busy 自动延迟成功」。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- HTTP 写请求 SQLITE_BUSY 自动重试（v5 批核心）：任何 AppError 响应体带 [sqlite-busy] 哨兵（锁型错误经 anyhow 链归一识别 rusqlite DatabaseBusy/DatabaseLocked，含 BUSY_SNAPSHOT）时，中间件缓冲请求体重放，最多 3 次、600ms 起步线性退避。安全性论证：SQLITE_BUSY 意味着事务未提交（SQLite 锁冲突在 BEGIN/COMMIT 边界报出，中间语句执行结果随连接回滚），重放不产生部分重复写；busy_timeout 5 秒先吸收短碰撞，重试只兜超时 remnant。写请求从此在磁盘/对手抖动下不再裸 500——CEO 10:43 prepare 单事务持闸 8.1 秒撞 500 的形态消除
- GATE_WAITING 计数 RAII 修复：acquire 的 await 被客户端断连 drop 时计数永久泄漏（虚高的 waiting 指标），改 guard 模式 drop 自动归还
- busy_retry 遥测落账用闸门等待实耗（原合成假值）；重试事件即写池纪律外碰撞的证据，留账供归因

### 已愈确认（非本批代码变更）

- XHR 二期死代码早愈实证：e2f075c 修复已在在产扩展 r34 内，12-13 凌晨起近 30 批回复扫描 100% captured/api_synthetic、fetches 2-3、authors_ready 多次 25-60 回复——捕获链生产实证恢复，该缺陷案以生产证据销账

## [0.1.7] - 2026-12-13

8774 写路径卡死根治批（CEO msg_e457d0640ecf，12-13 上午两次复发后立项）。隔离验证：外部 SQLite 写锁 6 秒期间读端点 24/24 毫秒级、并发写串行落闸、遥测三件套（gate_wait/gate_hold/pool.checkout）全部落账。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- HTTP 写闸门恢复（中间件层）：v2 删除单写闸门的论证「写池=1 即序列化」只在写者走写池时成立，实际 HTTP 写端点全部走读池，N 个写请求各占一条读池连接在 busy_timeout 里旋转抽干读池，读请求连连接都拿不到——12-13 上午 deliver/authorize 500+读端点全挂、SQLite 直读 0.01 秒正常的结构机理（病在池层不在 SQLite）。恢复后许可在 spawn_blocking 之前获取：等闸不占 blocking 线程、不持数据库连接，读池从此不可能被写排队抽干；时钟线程永不进中间件（写池=1 序列化），无 v2 删除前的跨层死锁形状
- 慢事务遥测扩面：HTTP 写请求的闸门等待/持闸超时（>=2 秒）与池 checkout 排队耗时全部落 tx-slow.log，stall 复发时谁持闸、谁排队、持多久直接可读；TxMeter 支持动态事务名
- 诊断端点 /api/browser-extension/tx-active 追加 write_gate 伪条目（held_ms+waiting），数组形状不变老消费者兼容
- tx-slow.log 路径支持 YMA_TX_SLOW_LOG 环境变量覆盖（隔离验证不污染生产取证）

### 运维（非代码）

- magpie IO 降权持久化：计划任务 Yangmao-Magpie-IO-Guard 每 3 分钟给 magpie 进程及子进程打低 IO 优先级（NtSetInformationProcess class33=1），守护脚本落 state/runtime/magpie-io-guard/。背景：magpie 主进程实测持续读盘 94MB/s（累计 613GB），优先级正常级，是 8774 间歇慢盘的环境放大器

## [0.1.6] - 2026-12-13

版本记账批次：本版本相对 v0.1.5 零行为变化，内容为版本体系补齐与发版流程标准化（站主 12-13 批准）。

### 修复

- 工作台岗位卡空白页根因（`ui/role-work.tsx`）：把「类型标注 + 箭头函数 + 数组字面量」写在一起，实际是给常量赋一个引用了还不存在的 `p` 的数组字面量。vite 构建不报错，但产物在模块顶层求值时抛 `ReferenceError: p is not defined`，页面整块空白（今天页与岗位卡均受影响）。改成真正的函数后恢复。

- 版本位次对齐：Cargo.toml/package.json 版本号从 0.1.0（五天空转）升至 0.1.6，与在产名分一致；v0.1.5 为补打标签指 12-13 凌晨在产字节（9c1a5da），此后每次换装同步升号
- 发版流程标准化接入 release-skills 技能全流程：版本文件自动检测、按 conventional commit 归类生成日志、附属版本文件同步、发布 commit+tag+推送一步到位，配置落 .releaserc.yml

### 文档

- CHANGELOG.md 补记 v0.1.5 全段：12-08 至 12-13 共 76 个提交按子系统归并（扫描关注线/X 发布链/服务端/界面工程），原 12-08 散文归入 0.1.0
- docs/versioning-discipline.md 成文：换装必递增补丁版本+写日志+annotated tag 推私服
- README.md 增「版本与发布」章节

## [0.1.5] - 2026-12-13

12-08 归拢入库后的五天内全部生产修复首次记账。本段覆盖 main 上 12-08 至 12-13 共 76 个提交，对应在产 exe sha256 前缀 C1313222、扩展 r34（戳 tabactivate-20261212T180500Z-r34）。期间生产换装 9 次（r26 至 r34）。

### 扫描与关注线（增长链）

- 首页供给面换代：DOM 滚动路径整体退役（hidden 探针 30 轮 scrollHeight 钉死实证物理不可能），供给全量由 HomeTimeline shadow GraphQL 水合捕获接管，feed_end 判据改为 seen>=1 才承认到底
- 水合重试尝试制（站长 12-12 升级裁定）：判死仅限重试用尽后——complete 后 30 秒宽限/未 complete 45 秒加载帽，超时整页刷新重来，默认 3 次全用尽才技术死亡且必须带页面可见文本证据；account_unconfirmed 一次探测失败不再判死
- 后台 tab 渲染冻结根治（12-13 凌晨对照实验定罪）：程序化导航前一律 chrome.tabs.update(active:true)，后台 tab 冷导航渲染不产帧 load 挂起 95 秒的形状消除，生产实证 batch7 导航后 1.3 秒 complete
- 回复扫描恢复游标分页并如实报告穷尽原因；滚动改 instant 修后台冻结假 feed_end；水合卡死自救阶梯+连死 3 批告警表；rolling_hour_limit 12→20
- 受管 Chrome 补 --disable-renderer-backgrounding 三参（12-08 关注线两日停摆根因）

### X 发布链

- 薄壳发布链成为唯一通道：旧引擎移植五步直线执行器（开草稿→装稿→逐字核对失败即弃→发布→oEmbed 核验），cmcp/pocket 首两篇真稿实证，1764 续办链补丁整体删除
- mutation 取证层：publish 全路径 Network 取证（attach 失败硬停不降级）、CreateNoteTweet 新端点适配、derived rest_id 优先级链、提取预算闸与 receipt 尺寸收敛；catch 了 job155 延迟展示型误吞（200+rest_id 实取）
- 发布车道冻结三件套：注入 Promise.race 超时兜底（永悬死亡形态消除）、beforeunload 中和（X 撰写页草稿模态冻结共享实例根因）、SW 崩溃孤儿回收重放
- chrome.debugger 单会话仲裁器：capture 与输入通道互斥事故根治
- 车道隔离：长文发布迁出 X 采集浏览器（站长严令）；窗口几何车道纪律+L 形多显示器修复
- x-articles 快照链三处死锁修复、平台自动链接豁免、粘贴断点续贴

### 服务端与数据（8774）

- sqlite 连接池化 v2/v2.1：读写分离双池替代全连接串行写闸，池连接初始化补 busy_timeout/外键/mmap（8774 间歇超时根治，magpie IO 风暴下 locked 归零）
- 写锁持窗根治两回合：影子 capture 重活出事务、写锁遥测 tx_meter、tx-active 诊断端点
- writeoff_follow 销账通道：销号/锁号死单原子结转终态，幂等+状态机守卫
- serve 单例锁、field_schema 字段类型契约写入校验、写手取料硬闸、采集收口硬闸
- 关系队列拒单可查+软刹车退避+home_reset 显式重置

### 工作台界面与工程

- 系统诊断新增「各窗口健康」三卡（发帖/关注/X 采集心跳、队列、24h 结局）
- 前端源码归并收官：创作清单恢复系回流 main，干净树 npm ci+build 与在产字节逐字节一致
- 浏览器路由 RFC（采集三车道接浏览器控制平面）与 lane-1 影子车道首批实施（自动授单+双家族执行机，惰性未启用）
- 扩展换装纪律成文：SW 文件名戳同步（Chrome 按文件名键控 SW 缓存实证）、BUILD_ID 每戳递增
- 发行流水线运维层修复记账（inputs 验收清单瘦身同步）

### 验证证据

- harness 全绿记录在案：mutation 取证 37/37、水合重试 47/47（含站长验收格 H4 首次水合失败自动刷新救回）、freeze 回归 19/19、cargo 96/96、writeoff T1-T13 13/13
- 生产实证：batch7（12-13 02:21）23 秒完工 shadow entries_total=37/inserted=13；job146/152/174 成功样本+job155 决胜局铁证
- 本标签 v0.1.5 打在 main HEAD 9c1a5da，为首个与在产代码逐字节对应的版本名分

## [0.1.0] - 2026-12-08

羊毛团运营工作台（8774 后端 + 浏览器扩展 + 采集与发布链）首次将生产运行真源完整归拢入库。此前 12-07 至 12-08 两天内生产热换装 15 次 exe 均未进 git，本次一次性对齐：入库源码与现役二进制逐层对应。  ### 后端（8774 工作台）  - X Articles 长文发布链全链路修复：原单续办、正文/封面/九图媒体核验、冻稿尾修复、标题加权双计 100 字闸门、收据对账迁移、公开读回收官（首篇 diagram-design 已于 12-08 01:10 发布闭环，post 2129982545186148672） - T+1 库存出库排期支持（今日换装实证） - 增长线 2a/2b：拒单状态可查、软刹车指数退避、home_reset 显式重置（仅 observing 卡死可重置，九场景验收） - 写手取料硬闸、采集收口硬闸、GraphQL 分层覆盖、跨平台三车道并行采集 - 编辑班 Markdown 改版入口、版本指纹与原子铸版  ### 浏览器扩展（生产 r14）  - 冻稿尾顺序修复、标题修复、已存媒体读回、上传绑定、ordered media 证据链 - 能力声明协议（服务端按版本字符串派发，旧端领不到新任务）  ### 运维与工程  - 12-04 两个谱系快照树平铺入库（历史与工作树重复，仅存内容） - 班前 precheck 脚本、换装备份链、ordered media 检查脚本入库 - workbench-next UI、desktop 安装器宿主等在途源码同步入库（部署状态以后端实际服务资产为准）  ### 验证证据  - 归拢后 main 全部生产关键文件与工作树（即生产真源）逐字节核对一致 - 换装回读：现役 exe SHA-256 前缀 1027AB61，健康接口 200

