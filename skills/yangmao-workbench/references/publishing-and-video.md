# 发布与视频现行链路

本文覆盖三条不同链路，不要混用：X 长文薄壳发布、多平台视频/图文发布中心、日报视频制作。共同原则是先读签发/授权证据，再走正式 CLI 或 API，最后回读回执；任何一步结果未知都只核原回执，不二次提交。

## X 长文发布链

代码与权威操作说明在 `tools/x-article-publish/README.md`。canonical 终局是签发后的 `x_article` 原发布单排期，到点由工作台业务时钟自动执行薄壳链；AI 不人手另跑一套发布引擎，也不从旧需求文档猜行为。

### 1. canonical：台内排期自动发射

发布前先在工作台完成签发证据链：

1. writing-handoff `sign_off`（或已核实的 approve 自动桥接）使终版成为当前 approved 最新版。签发链自动闭环生成的 canonical X 长文正式交付单 `role_work.kind` 是 `article`；修复前已存在的 legacy 长文交付单可能是 `short`，后端只对与 `writing:WH-…:publish` artifact 精确互链的存量行兼容识别，不能把任意 `short` 单当成长文交付。
2. X 长文的版式内容包含封面、正文图位和 `quote_copy` 钩帖文案；`quote_copy` 是审定稿版内容，改动会改变 approved fingerprint。缺非空钩帖文案的版本不能排期。钩帖可在长文版面 UI「Quote 钩帖」下的「长文发布后的引用钩帖文案」字段填写，或随 Markdown 导入提交：

   ```json
   POST /api/days/:date/drafts/:fact/x_article/markdown
   {
     "markdown": "# 标题\n\n正文……",
     "cover": "cover.png",
     "files": {"cover.png": "<base64>"},
     "expected_revision": 0,
     "preview": false,
     "quote_copy": "钩帖正文"
   }
   ```

   导入端点接受缺省 `quote_copy` 以便早期写稿；但填写时必须是 2500 字符以内的非空纯文本，且要排期的审定版本最终必须有非空钩帖。文件导入只在原长文工作单草稿位和 `expected_revision` 匹配时写版，不能用导入绕过审稿或覆盖已交接稿。

3. 本地装版视觉复核后调用 `POST /api/days/:date/drafts/:fact/x_article/workflow`：`{"action":"approve_layout","revision":<rev>}`。X 长文没有这一步时无法得到可交接指纹。
4. `POST /api/days/:date/drafts/:fact/x_article/x-handoff/:rev` `{"action":"prepare"}`，随后 GET 同路径，从 `receipt.approved_fingerprint` 抄取完整 64 位 SHA-256。`prepare` 只冻结签发证据，不等于发布或排期。
5. 从 writing-handoff 链/role-work 原单取真实 publish 单 id；长文办理挂在该原发布单，不凭标题另找或另建任务。

原发布单读口：

```text
GET /api/days/:date/role-work/:id/browser
```

响应里的 `article_workbench` 给出当前 `operation`、`phase`、冻结稿版和 `schedule`。只在 `operation`、revision/fingerprint 与原签发证据匹配时续办；状态不明先回读原单。`schedule` 只接受已完成同稿私有预览/重开核对的原 operation（通常 `phase` 为 `ready_for_release` 或 `released`）；还停在装版、预览或 superseded 时，按当前 phase 的原命令续办，不直接跳排期。从未开始旧装版办理的审定稿走 1b 的 `schedule_direct`，不必先补旧装版。

排期动作走同一原发布单：

```json
POST /api/days/:date/role-work/:id/browser/draft
{
  "action": "article_workbench",
  "actor": "<原发布单办理人>",
  "command": {
    "step": "schedule",
    "operation": "<article_workbench.operation>",
    "confirmed": true,
    "window": {
      "due_at": "YYYY-MM-DDTHH:mm:ss+08:00",
      "deadline_at": null,
      "catchup_until": null,
      "catchup_confirmed": false
    }
  }
}
```

`due_at` 必须是北京时间、晚于现在且不早于稿件业务日；X 长文只可预约北京时间今天或明天的档期。`deadline_at` 缺省或为 null 时服务端给 30 分钟常规窗口；补发窗口必须另行显式确认。重复同一排期按原单幂等返回；不得换稿、换任务或重复放行。

### 1b. 直接排期 `schedule_direct`：没有旧装版操作时的同一终局

稿件只有 approved + `approve_layout` + 非空 `quote_copy`、发布岗已签收并 claimed，且**从未**开始旧 `firefox_article_work` 装版/放行/原帖办理时，不必先补一套旧装版、私有预览和重开核对：同一个原发布单直接排期。这是「把审定件灌进稿位后即可发射」的主干，2026-12-26 起为 canonical。

```json
POST /api/days/:date/role-work/:id/browser/draft
{
  "action": "article_workbench",
  "actor": "<原发布单办理人>",
  "command": {
    "step": "schedule_direct",
    "confirmed": true,
    "window": {
      "due_at": "YYYY-MM-DDTHH:mm:ss+08:00",
      "deadline_at": null,
      "catchup_until": null,
      "catchup_confirmed": false
    }
  }
}
```

- 不看 `operation`，也不产生 `article_workbench_receipts` 回执。排期行仍写 `x_local_dispatch`（`carrier='article_workbench'`、`state='queued'`），窗口同样落 `x_dispatch_windows`；`object` 记哨兵 `direct:article-workbench`，表示该行没有旧装版草稿，草稿由薄壳链在受管 Chrome 里新建。
- 闸门（全部 fail-closed）：`confirmed: true`；`article_delivery::package` 必须成立，即当前版 approved、`approve_layout` 已完成、封面与正文图可核、发布岗已签收且 claimed，且本选题唯一当前交付包来自 canonical `kind='article'` 长文交付单（或上述精确互链的 legacy `short` 交付单）；缺非空 `quote_copy` 直接 409；已有 `article_workbench_receipts` 回执，或 `firefox_article_work` 已装版/已放行/已有原帖的稿件只能沿原操作核对，不能改走直接排期；已有平台排期（`manual_x_handoffs`）或原帖同样拒绝；同参数重复提交幂等返回原行，换稿或换时间 409。
- 到点后走**同一条** `tick_article_browser`：`queued → ready_for_browser → shell_dispatching`，再由薄壳链 `materialize-from-db.py → materialize.mjs → publish-article.mjs --workbench-scheduled` 与 `/api/article-shell` 闭环钩帖。直接排期行不写 `firefox_article_work`、不需要旧装版回执；`work_claimed`、审定稿版/指纹与 `quote_copy` 在到点与领取两处现场复核，任一变化即 `blocked`，过最终时限即 `missed`。
- `GET .../browser` 的 `article_workbench.phase` 如实报排期状态（`scheduled`、`ready_for_browser`、`shell_dispatching`、`awaiting_quote_closure`、`quote_redelivering`、`awaiting_reconciliation`、`published`、`schedule_blocked`、`missed`），`run` 为空，`schedule.object` 是上面的哨兵值。
- 只有尚未离开本机、尚未点发布的失败，或未提交即过窗的 `missed` 直接排期可沿原 dispatch row 补发/重排：原行必须仍是 `object='direct:article-workbench'`、`intent/payload/post` 全空，且满足其一：① `state='blocked'`、outcome 为 `runner='x-article-publish-shell'`、`reason='thin_shell_preparation_failed'`、`stage` 为 `workspace`/`materialize`/`package` 之一；② `state='awaiting_reconciliation'`、outcome 为 `runner='x-article-publish-shell'`、`reason='thin_shell_exit_unknown'`、`stage='publish'`，且 `evidence_dir/publish-evidence/*.json` 最新一份 `ok=false`、`stage` 仍是 `create`/`load`/`client_verify`/`server_verify`（薄壳只在 `stage='publish'` 才点发布），或 `stage='transport'` 且 `reason` 为 `local_result_article_shell_result_409_<digits>ms`、`steps=[]`、`70000≤elapsed_ms<120000`（submit 已接受但扩展从未 `next` 领取；领取后租约会延长到 900 秒，70–120 秒首轮未领取租约窗口才按未领取补救；过短/过长或其它 transport 错误仍结果不明），两者都无 `postUrl`/`postId`；③ `state='missed'`、outcome 为 `reason='window_elapsed_before_submit'`。用同一原发布单提交 `retry_direct`：

  ```json
  {
    "action": "article_workbench",
    "actor": "<原发布单办理人>",
    "command": {
      "step": "retry_direct",
      "confirmed": true,
      "window": {"due_at": "YYYY-MM-DDTHH:mm:ss+08:00", "deadline_at": null, "catchup_until": null, "catchup_confirmed": false}
    }
  }
  ```

  服务端复核当前审定稿版/指纹仍与原行一致、无平台排期或原帖后，只把同一行改回 `queued` 并替换窗口，同时在原行 outcome 记录 `thin_shell_materialize_retry_granted`（准备/薄壳失败）或 `thin_shell_missed_reschedule_granted`（未提交即过窗）与 `retry_of`；不新增 dispatch row，不重建 publish 单，不改稿。`thin_shell_outcome_unknown`、publish 阶段已点发布或证据缺失/带 `postUrl`/`postId` 的 `awaiting_reconciliation`、已写 intent/payload/post、旧装版行、缺 quote 钩帖或稿版变化都 409，只能对账或走对应修复单。
- `article_unresolved` 闸仍保护任何“正文是否已提交不明”的长文：只要文章发出状态不明、封面缺陷事故或旧链未决提交存在，后续文章继续 fail-closed。相反，前序行已经明确 `delivery.article='published'`、`delivery.complete=false`、`delivery.incident='quote_hook_missing'` 且有 `post` 时，未决部分只剩 quote 钩帖；该 quote-only 事故从原 `intent` 起有界拦截 75 分钟，之后不再跨档无限拦截后续文章。75 分钟内因此过窗的后续 direct 排期按上一条 `retry_direct` 重排；quote 本身仍必须经 `quote_redeliver` 闭环，不能被跳过或改判成功。
- 文章已在网但 quote 钩帖漏发的 `awaiting_reconciliation`（`delivery.incident='quote_hook_missing'`、`delivery.article='published'`、`delivery.complete=false`）有 canonical 对账补发入口 `quote_redeliver`，**只补发钩帖、绝不重发正文**：

  ```json
  POST /api/days/:date/role-work/:id/browser/draft
  {
    "action": "article_workbench",
    "actor": "<原发布单办理人>",
    "command": {"step": "quote_redeliver", "confirmed": true}
  }
  ```

  闸门（全部 fail-closed）：`confirmed: true`；行必须是该事故形状且 `quote` 未闭环；`post` 记录是 15-20 位数字且与 `outcome.url`（`https://x.com/ymtuanlive/status/<post>`）一致；当前审定稿版/指纹与原行完全一致（稿版变化 409，先把钩帖文案并入新审定版再核）。领取把同一行原子切入 `quote_redelivering` 并在 outcome 追加 `quote_redelivery` 段（原事故证据逐字保留），随后在事务外只跑一次 `quote-post.mjs`。无既有 intent 的正常补发仍先只读扫描 `/quotes`：命中同文案既有钩帖直接收 `ALREADY QUOTED`，绝不重复提交；X 对长引用评论在时间线/quotes 页截断渲染，截断命中会再导航候选帖 detail 页要求全文本 exact 坐实后才按既有钩帖关账；detail 主帖时间戳不是 permalink 时，候选 URL 本身加首个 focal article 全文 exact 即可坐实（X 把 emoji 渲染成 img 时按 alt 还原文本）；时间线卡片的 time 不一定是链接，候选 permalink 按排除内嵌引用卡后的 canonical status 链接识别（相对链接/查询串规范化，timed canonical 优先、首个 canonical 兜底），内嵌引用卡里的 time/原帖链接不得抢作本帖链接；候选 detail 全文坐实同样有界重读；只读扫描前激活受管窗口/扫描标签并在被其他车道抢前台时有界重激活，避免遮挡/后台零链接壳；正文命中但零 permalink 的未水合行先以只读 `scrollIntoView` 拉入视口、再原地有界等水合，绝不作为零钩帖阴性证据，仍无链接报 `quote_link_unconfirmed`，scan rows 带 status/canonical/timed 链接计数，坐实不成一律 `quote_scan_candidate_unconfirmed` fail-closed 不点发。`/quotes` DOM 预扫之后还会优先复用该页捕获钩有界留存的成功 `SearchByRawQuery`/`SearchTimeline` 响应体做正向识别（仅 quote timeline 页、最多两份、不持其他页面/操作响应体；这是页面自己已经取得的成功只读证据，重放 Search 会被单用 `x-client-transaction-id` 以空 404 fail-closed）；无可用响应体时才用该页捕获/内嵌的 `SearchByRawQuery`/`SearchTimeline` 模板做一次只读 GET 正向补扫（保留页面模板内 relay 变量，不合成 legacy 空 `features`；捕获模板 404/422 时用同页 SSR 模板最多重试一次；只重写 `quoted_tweet_id` 查询并移除分页 cursor；必须同时满足本号作者、quoted target id 指向本文、全文本 exact/截断候选，命中仍导航 canonical detail 坐实；API 空态/不明只落带 HTTP 状态、模板来源与错误摘要的 `api_scan` 诊断，绝不作零钩帖阴性证据，也不携带任何写操作）。若本地已有同一 `quote:<postId>` intent（首跑已过 confirm 的不确定单），`quote-post.mjs` 先按 intent hash 跳过写提交，改用 `verifyOnly` quote 包进入免 intent 只读对账：`/quotes` 与 `@ymtuanlive` 主页（有界深扫最多 8 屏）双路扫描同文案；命中 exact（或截断候选 detail 坐实）即 `ALREADY QUOTED` 闭环；`/quotes` 索引/水合不明只阻止零钩帖结论、不挡住主页 exact 闭环，`/quotes` 显式空态且主页已水合无命中才报 `no_live_quote_intent_preserved`，扫描歧义/不明一律 fail-closed；该只读路径绝不删除 intent、绝不进入 confirm/点击链。结果由 `update-quote-ledger.py` 合入同一 dispatch row outcome（与首发同一本账），钩帖确认即结 `published`/`delivery.complete=true`，否则落回 `awaiting_reconciliation` 可再次核领。工作台重启导致补发中断时收割器（20 分钟执行上限）按 `reason='quote_redelivery_interrupted'` 落回待对账，钩帖是否在网不明，必须按 outcome unknown 重新核领。封面缺陷事故（`article_cover_live_unverified`）、文章是否发出不明、post 与链接不一致、钩帖已闭环的行都 409——钩帖补发不修封面、不替人工对账。
- 原钩帖若在确认点击后结果不明（`quote_submit_unknown`/`quote_close_timeout`/`quote_submit_click_failed`/`tab_changed` 等不确定区错误），服务端 intent 文件仍是永久幂等闸；但 `quote_redeliver` 不再把它直接判死，会先跑上面的免 intent 只读 `/quotes`+主页（有界深扫最多 8 屏）回查并据实闭环。点击后 X 自动导航/瞬态 `pendingUrl` 也不再直接等同失败：扩展记录带 action/cur_url/owned_url 的 `tab_changed` 诊断并继续 readback，平台有钩帖就确认，没有仍保持 uncertain。只有只读双路证据确认零钩帖后，才进入既有审计化 cleanup 决策：`POST /api/article-shell` `{"action":"cleanup","caller":"<操作人>","intentKey":"quote:<postId>","allowUncertain":true,"attest":"<人工核实依据>","minAgeSec":3600}`（全程写 `article-shell/audit.jsonl`；`attest` 必填，不确定提交只有显式 `allowUncertain` 才放行，成功回执永不释放），随后重新提交同一 `quote_redeliver`。`scanClear` 只是 cleanup 证据输入，绝不是自动删除授权；若原失败在点击前可证（`article_shell_` 前缀错误、`quote_window_unfocused`、`quote_target_unstable`），receipt 本身即证明点击未发生，cleanup 不需 `allowUncertain` 即可释放。
- 受管 Firefox 路线（`carrier: managed_firefox`）仍只能用旧装版路径，`schedule_direct` 会被直接拒绝；已经用旧步骤办过一半的稿件按当前 phase 续办，不要与直接排期混用。

### 2. 到点后的自动执行链

工作台业务时钟到点后自动处理，不需要人肉跑脚本：

1. `x_dispatch` 把到期 `queued` 排期核验后推进到 `ready_for_browser`。
2. 扩展/受管 Chrome 可用且签发保护仍匹配时，服务端把同一 dispatch row 原子切入 `shell_dispatching`。
3. 后台执行既有薄壳链：`materialize-from-db.py` 从签发库提取冻结 material → `materialize.mjs` 生成 `note.md/images/quote-copy.txt` → `publish-article.mjs --workbench-scheduled` → 受管 `/api/article-shell` + Chrome 扩展。package 的 round-trip 校验按源文本块序列逐条 exact 比对；`hr` 等无文本块属于明确的合法省略并写入 `textless_blocks_omitted`，strong/em/link/code 标记会按边界拆成非交叉 Markdown 跨度；同一跨度同时含 strong/em 时用 `==` 作 strong 外层、`*...*` 作 em 内层，避免 `***` 歧义。em 首尾空白留在 `*` 外侧；未知 kind 与无效 link 只保留原文，边界或内部字符无法安全往返的标记降级为纯文本，绝不伪造空链接。块内软换行序列化为 Markdown 行尾硬换行并还原为同一段内 `<br>`/`\n`（不得拆成两个正文块）；连续同类 ul/ol 项之间不插空行，保持同一列表分组；inline 图除数量外还按源文本块锚位逐位比对并写入 `source_image_positions`/`roundtrip_image_positions`。
4. 正文发布后自动按审定稿 `quote_copy` 发 X quote 引流钩帖。`--workbench-scheduled` 与 `--no-quote` 不兼容；工作台交付永远要求钩帖闭环。钩帖提交点击后的首跑 readback 不把 X 索引当瞬时事实：profile 仍先走原短窗口，`/quotes` 在同一个 5 分钟 deadline 内受控 reload/退避重扫，并复用该页捕获的 `SearchByRawQuery`/`SearchTimeline` 成功响应体或模板做只读正向识别；429、空态、模板不明与单次 API 15 秒超时只进入下一轮退避，绝不再次点击提交。命中仍必须导航 canonical detail 逐字坐实。最多 8 次 API 尝试；`quote-result.json` 与 dispatch `outcome.quote` 会带结构化 `readback`（`deadline_ms`、`max_api_attempts`、`api_attempts`、`rate_limited`、逐次状态/HTTP/模板/命中数与 `at_ms`/`next_delay_ms` 退避），首发 quote 子进程 10 分钟硬上限覆盖该窗口。

薄壳 create 的现行恢复口径：进入 `https://x.com/compose/articles` 后先只读扫描草稿 ID 基线，要求页面完成、无 dialog/busy、create 控件 exactly-1 且基线连续稳定后才点击。create 控件只认 aria/empty-state 或语义新建控件 exactly-1；nav/[role=navigation] 自链与同页 `compose/articles` 目的地链接都不是创建控件，主区尚未水合时返回 false 继续等待。点击分支、counts 与 target 摘要留在 `outcome.createClick`/`createRetryClick`。点击后最多 45 秒等编辑器 URL（尾斜杠/query 会归一为 canonical draft URL）。网络账本同时覆盖 `x.com` 与 `api.x.com` GraphQL：若创建 mutation 已 2xx 但 X 前端没有跳转，只有 exactly-1 个不在基线内、snowflake 时间戳落在点击之后的新草稿 ID 出现在列表时，薄壳才接管该草稿继续装稿；若 8–20 秒窄窗口内账本证明没有文章创建/更新/发布写入、也没有 pending 创建 mutation，且 create 控件 exactly-1 且身份连续稳定，最多补点一次 create。除此之外 `no_editor` 都按未提交 fail-closed：不写标题/正文、不点发布、不把结果当已提交；证据在 outcome `createWait`（baseline、fresh/recent scan、network tail/pending、DOM diag/alerts/mainCandidates）。孤儿草稿不自动复写或续用，canonical 恢复仍是原单 `retry_direct`/人工对账；`retry_direct` 重跑会新建草稿，旧草稿只准只读核验。

正文装载的现行稳定口径：每段 HTML 首次逐字命中后必须再静置 2 秒并连续两次读取一致；autosave/React 回滚或读数不稳都按本次粘贴失败走同一 `attempt <= 3` 补贴（完整回滚等同零插入，不用 undo 吃前序正文），证据写 `pasteDebug.stability`。每次 `pasteImage` 前先用已装载 `loaded` 前缀核验 `texts()`，并把 `expected/actual/diff` 写入 `imageEvidence.before`。段前缺失报 `pre_image_text_reverted`，`pasteImage` 后缺失才报 `image_changed_text`；只要 publish-evidence 仍是 `stage=load` 且无 `postUrl`/`postId`，两者都仍是未提交失败。

封面裁剪弹层允许 X 的嵌套 dialog shell，但只有裁剪内层 exactly-1、所有 dialog 同属一条嵌套链且启用 Apply/Done/Save/Confirm（含中文）控件 exactly-1 时才点击；独立兄弟 dialog 或多候选一律不点。`cropSeen` 只在 applyDialog 确认裁剪链后置位，瞬态非裁剪弹层不会把封面上传永久锁死；任何 dialog 仍开着都不得放行，弹层关闭且封面非 busy 稳定 2 秒即可继续；已 applied 后只用只读 `dialogScan` 复核，绝不重复点击确认。每次 apply 判定（clicked/isCropDialog/dialogCount/cropDialogs/appliers/buttons/dialogTitles）写入 outcome `coverUpload.apply`/`dialogDiag`，`cover_pending` 超时会附末轮 `coverUpload.final`（dialogs/hasCover/busy），仍是未提交失败，不靠人工猜。

`server_verify` 的现行口径是单标签发布页：`client_verify` 通过后先等待编辑器内容与文章写网络空闲稳定（证据写 `autosaveWait`；内容回退/写流量不停分别报 `editor_autosave_unstable`、`autosave_write_pending` 或 `autosave_not_idle`），再确认关闭旧 `main`（证据写 `serverVerifyClosure`，关不掉报 `main_close_unconfirmed`）。随后唯一探针标签打开同一 `draftUrl` 做服务端回读；首次滞后可在该探针页内 reload 重试，探针内容不齐仍是 `server_mismatch`/封面缺失仍是 `server_cover_missing`。探针一旦 `missing=0 && mismatched=0 && title_ok && cover_ok && imgs` 达标，就被提升为唯一后续 `main`（`serverVerifyTabId`），发布前还必须在该同一标签页复验并把结果写 `postServerVerify`；复验失败报 `post_server_verify_main_mismatch` 或 `post_server_verify_cover_missing`。任意时刻同草稿不得有两个活跃编辑标签，最终发布点击只允许落在刚通过服务端回读与发布前复验的这唯一标签页上。

`final-text-to-note.mjs` 仍保留为外部文件交付包的兼容输入适配器，`publish-article.mjs` 手工入口也只是同一薄壳执行链的显式调用；它们不是第二套发布引擎，不得绕开台内签发、原单或台账。手工命令形状：

```powershell
node tools/x-article-publish/publish-article.mjs <输出目录>/note.md --mode production `
  --fact <fact> --day <YYYY-MM-DD> --rev <rev> `
  --digest <receipt.approved_fingerprint> --task <publish单task>
```

关键约束：

- 使用工作台已绑定、已配对的受管 Chrome/扩展。CLI 只向 `/api/article-shell` 提交 Markdown 和媒体；禁止调试端口、临时浏览器、GUI 点击或 DevTools 旁路。
- `/api/article-shell` 当前硬校验 `day/fact/task/digest` 的形状、长文/钩帖幂等 intent 与同 fact/task 既有 dispatch 冲突；本地 `result` 轮询只为尚未被扩展 `next` 领取的 run 续租（不放宽领取后的 900 秒执行上限），调用方仍在等待时不会因前台车道短暂占用把未领取包误判成 409；它**不会**替操作者重算签发指纹、证明 `--task` 就是正确 publish 单或复核访问停点。digest/task 传错不会被该端点兜底，调用前必须按上一步原单核对。
- `--verify-only` 只创建并核验新草稿，不发布、不钩帖、不落发布台账；这是线上草稿动作，不是离线测试。
- `--quote-copy` 可改钩帖文案来源；`--no-quote` 只在明确授权时整段跳过，但跳过不是交付完成，不能结 `published`。

### 3. 文件交付包与一键导入

交付目录输入（`longreads/<业务日>/<slug>/`）：

```text
FINAL-TEXT.md
cover/cover-21x9.png  （也接受同规格 jpg/jpeg/webp）
images/
hook-x.txt
```

一键导入工作台 `x_article` 稿位（只调用工作台 HTTP API，不直连数据库）：

```powershell
# 有卡长文：按当日清单行定位/铸造稿位
python -X utf8 scripts/article-delivery-import.py --day <业务日> --dir 'J:/PigeonYang/yangmao-assets/longreads/<业务日>/<slug>' `
  --plan <清单行ID> --plan-version <清单版本> --source-key <素材卡号> --html '<新预览文件.html>'

# 无卡长文：mode="external" 铸槽（source_kind / source_ref 必填）
python -X utf8 scripts/article-delivery-import.py --day <业务日> --slug <slug> `
  --external-source-kind longreads_push --external-source-ref '<原始来源或URL>' --html '<新预览文件.html>'

# 已有稿件：直接给原稿号与当前版本，不再重新铸槽
python -X utf8 scripts/article-delivery-import.py --day <业务日> --dir '<交付目录>' `
  --draft <D-稿号> --revision <当前版本> --html '<新预览文件.html>'
```

脚本从 `FINAL-TEXT.md`（首个 H1 即标题）、`cover/cover-21x9.*`、独占一行的 `![图注](images/…)`、`hook-x.txt`（回退 `quote-copy.txt`）读出正文、封面、正文图与 `quote_copy`，先 `PUT /api/days/:date/draft-slots` 定或复用 `x_article` 稿位，再 `POST /api/days/:date/drafts/:fact/x_article/markdown` 写版并生成本地预览。无卡模式省略 `--plan` 时自动认当日唯一的「X / 长文 / materials 为空」清单行；不唯一、或该行已绑稿件就拒绝，必须显式指认或改用 `--draft`。`--source-key` 两端的空白先去掉再与清单行 `materials`（无空格 `P-` 编号）核对，与工作台 `PUT draft-slots` 的卡号口径一致。缺封面、缺钩帖、封面多张或目录不对都在调用 API 前非零退出，不占稿位。`--slug` 缺省在 `--root`（缺省 `J:/PigeonYang/yangmao-assets/longreads`）下按 `<业务日>/<slug>` 定位。导入不签审、不装版、不排期，之后仍走原发布单签发与 `schedule_direct`（或旧 `schedule`）。

薄壳链的离线输入适配器仍在：

```powershell
node tools/x-article-publish/final-text-to-note.mjs <交付目录> [输出目录]
```

产物固定为 `note.md`、`images/`、`quote-copy.txt`、`file-delivery-report.json`。转换器会做发布前 round-trip；缺标题、缺封面、缺钩帖、远程图片、交付目录外图片或文件缺失都会非零拒绝。不要手工拼 `note.md` 绕开校验。

### 4. 核验、两阶段台账与不确定结果

正文核验以编辑器服务端持久化证据和发布后 oEmbed/在网首图证据为准：

- 装稿核验必须取得服务端持久化封面证据；否则整篇放弃，不带病发布。
- 发布后必须实读在网文章首图。读不到封面或页面无法核验时，台账仍用于幂等闸，钩帖停发，退出码交人工补封面；不要立刻重发。
- 长文正文发布成功后，dispatch 先落 `awaiting_quote_closure`；quote 钩帖结果回写后才结算终态。`update-quote-ledger.py` 只把 `quote-result.json` 中已结构化的可选 `readback` 证据原样并入 `outcome.quote`，不把扫描不明改判成功。
- 只有文章在网、封面核验可接受且 quote 钩帖 URL 确认时，终态才是 `published` 且 `delivery.complete=true`。此时若原 publish role-work 仍 `claimed`，服务端会幂等收口为 `received`、`result='已发布'`、`artifact=<X 公开链接>` 并写 `role_work_events(action='receive',actor='workbench')`；薄壳 Python 台账直写后的 shell/quote 补发收口点与业务时钟补扫走同一口径。`awaiting_quote_closure`、`quote_redelivering`、`awaiting_reconciliation` 都不是完结态，publish 单必须继续保持 `claimed`，不得提前签收。
- 钩帖缺失、未运行、未确认或被 `--no-quote` 跳过，终态都是 `awaiting_reconciliation`，`delivery.complete=false`，事故为 `quote_hook_missing`。封面实读缺陷或闭环中断同样待裁，不自动重试。
- confirm 的 intent 文件是永久幂等闸。结果 unknown、提交超时、传输中断或 receipt 未决时，只能检查原帖、History、服务端 intent/audit 与正式 dispatch；不能换文件、换草稿或重跑。
- `cleanup-intent.mjs` 只是维护闸门。先 `--dry-run` 诊断；真实释放必须提供 `--attest`，历史“点击结果未知”还须 `--allow-uncertain`。它不是跳过幂等闸的发布工具。

### 5. 发布确认后的官网同步派生

当 canonical dispatch 已经取得公开原帖（`post` 或 outcome `url`）并进入 `published` / `awaiting_quote_closure` / `quote_redelivering` / `awaiting_reconciliation` 时，工作台会在同一本地台账链中幂等派生 `website_publications.source_kind="x_article_sync"`、一张 `website_sync` role-work 和 `website.sync_required` 门铃。除 canonical `outcome()` 外，薄壳 Python 台账直写后 `settle_article_shell_job()` 与 quote 补发收口会在提前返回前用行内 `post/outcome` 立即补派生；业务时钟每次 tick 还会补扫近 30 个业务日已落 `post` 且 `LEFT JOIN website_publications` 仍缺失的 `x_article` 行。该派生只表示“这篇 X 长文还需要同步官网中英双语”，不会反过来阻塞、重试或改判 X 发布；quote 钩帖仍按上节原链闭环。

办理官网同步时从 `GET /api/website-blog` 或 open role-work 回原单，最终用 `POST /api/website-blog/:id/record`（或 role-work 同义入口）登记严格 canonical 的中英公开 URL。中文先行时状态只到 `zh_published`，任务不签收；中英同 slug 且只读 live 核验通过后才 `published`、任务签收并发 `website.published`。超过近 30 个业务日或只有 legacy `firefox_article_work` 证据的历史已确认长文，用 `POST /api/website-blog/backfill-x-articles` 人工显式幂等补账；后台不会自动批量回填这些旧单。工作台永远不替 AI 写 `yangmao-web` 或执行官网部署。


## X 长文同步微信公众号草稿链

微信公众号不是 X 长文正文发布的前置条件，也不得反向阻塞 X/官网链。它只在 `x_article` 正式发布闭环后按 `(day,fact,rev)` 幂等派生一条 `wechat_mp_dispatches` 台账；目标永远是公众号**草稿箱**。本链不自动点击正式群发/发布按钮。

### 1. 排版包

标准输入仍是 X 长文薄壳链生成的 `note.md + images/`。独立排版 CLI：

```powershell
node tools/wechat-mp-publish/render.mjs <输出目录>/note.md --out <公众号输出目录> --dry-run `
  --author 羊毛团 --source-url <X原帖URL> --footer '来源：X @ymtuanlive 长文同步 <X原帖URL>'
```

硬校验：标题 ≤64 Unicode 字符；frontmatter 必须有 cover；Obsidian `![[...]]` 只允许图片并转成标准 Markdown 图片；正文图不允许外链/data URL/路径越界；单图不能为空或超过 4 MiB；渲染后不得残留 `<style>` 或 `![[...]]`，必须有内联 CSS。封面统一用 sharp 裁切/压缩成 900×383（2.35:1，覆盖 21:9 硬约束）JPG 后放入 `assets/`，正文图按原文件与 SHA-256 放入 `assets/`。输出三件套：`wechat-article.html`、`wechat-preview.html`、`wechat-payload.json`（schema `yangmao.wechat_mp_article.v1`）。服务端领取前和成功落账前都会复核 payload、HTML 与资源 SHA。

**封面/配图色彩硬验收（站主 2027-01-02 追加）**：公众号文章必须强制携带 21:9 彩色封面。裁切后封面逐像素做饱和度统计复核比例与色彩——比例落在 21:9 / 2.35:1 容差带外直接报错不出包；彩色像素占比与平均饱和度低于门槛（即无色彩黑白线稿/纯灰稿）直接报错不出包。正文配图按批校验：整批全部无色彩黑白线稿同样硬拦报错，批次中只要存在彩色图即放行合法混排。payload 的 `cover.color` / `images[].color` 记录 `colorful/colorful_fraction/mean_saturation/luminance_spread` 证据；服务端在投递、重试与落账复核时 fail-closed 校验比例与色彩证据，旧版缺证据投递包一律视为不合规并强制重排版。上游收图/生图环节因此必须交付彩色光影素材，不能再整批交付黑白线稿。

### 2. 默认通道：受管 Chrome 会话

`browser-extension/wechat-mp.js` 复用统一配对扩展与 `wechat-mp` browser-routing 车道，不新建浏览器通道。扩展只向 `POST /api/wechat-mp/transport` 询问：

- `{"action":"next"}`：服务端确认 `wechat-mp` 车道受管 Chrome 实例/Profile 匹配后原子领取最老 `queued` 行，返回 HTML、标题、摘要、作者、封面/正文图资产 URL、既有 `appmsgid` 与租约。无任务时返回 `login_probe:true`，扩展最多每 10 分钟做一次只读登录探测。
- `{"action":"progress",...}`：只更新同租约进度文本。
- `{"action":"finish",...}`：终态只接受 `draft_ready` / `login_required` / `failed`。
- `{"action":"login_probe",...}`：只记录登录态，不执行任务。

执行器不模拟富文本打字：在 `mp.weixin.qq.com` 页面上下文读取会话 token/ticket/svr_time，调用该站自己的 `cgi-bin/filetransfer?action=upload_material` 上传封面与正文图，把本地图片 src 全部替换为返回的 `cdn_url`，再用现代编辑器同形的 `operate_appmsg?t=ajax-response&type=77` 写草稿：新草稿 `sub=create`，已有 `appmsgid` 时 `sub=update` 并带同一 `AppMsgId` 幂等更新；封面绑定使用 filetransfer 返回的 MP 内部 `file_id`（表单 `fileid0`），不是官方 OpenAPI 的 `thumb_media_id`；没有本地 ID 时先按标题/来源 URL 回查草稿箱防重。保存后分页只读回查草稿列表，确认 ID、标题、封面、正文图 URL 全部命中且无本地图片残留，才允许 `draft_ready` 落账。登录墙/会话失效只落 `login_required` 并在统一事件里产生 `ops.incident`，站主在受管 Chrome 扫码后点重试即可，任何情况下不绕登录墙。

### 3. 官方 OpenAPI 兼容通道

配置 `mode="official_api"` 且保存 `WECHAT_MP_APP_ID/WECHAT_MP_APP_SECRET` 后，准备 worker 会在本地执行 `tools/wechat-mp-publish/official-api.mjs`：`token` → `material/add_material` 封面 → `media/uploadimg` 正文图 → `draft/batchget` 按标题/来源防重 → 有 ID 走 `draft/update`，否则 `draft/add` → `draft/get` 回读。CLI 只有显式传 `--auto-publish` 才会调用 `freepublish/submit`；工作台自动链不传该参数，因此默认只写草稿箱。AppSecret 永不从 API 回显。

### 4. 状态与重试

服务端状态：`pending_prepare/preparing`（materialize 与微信排版包准备）→ `queued/claimed/running`（扩展会话执行）→ `draft_ready`；合法异常终态为 `login_required` 与 `failed`。`(day,fact,rev)` 是数据库唯一键；同键重复触发返回原行，不生成第二条。`draft_ready` 后重试/更新重跑也必须沿用原 `appmsgid`，服务端拒绝同键不同 ID 覆盖。失败行若无有效投递包会回到 `pending_prepare` 重新排版；有有效包则回到 `queued` 直接重试。

## 多平台发布中心

发布中心把已经产出的媒体包派发给受管扩展，平台枚举固定为 `bilibili`、`channels`、`youtube`、`x`。日报快捷入口的媒体根是 `G:/Yangmao-Media/video`；任意目录扫描/派发 API 本身只验证目录和文件真实存在，不把该根目录当代码级安全边界。操作时仍只使用业务认可素材目录内的真实文件路径。

### 1. 只读/配置端点

| 目的 | 调用 |
| --- | --- |
| 发布总览 | `GET /api/publisher/overview`（无 date 参数；响应含 platforms/config/recent_dirs/jobs/browser/queue） |
| 登记日报成片交付 | `POST /api/daily-video/deliver`，body 可带 `{ "day": "YYYY-MM-DD", "delivery_dir": "<delivery 目录或 publish.json 路径>" }`；两者都可省略时按北京今天扫描媒体根 |
| 扫素材目录 | `POST /api/publisher/scan`，body `{ "dir": "<绝对素材目录>" }` |
| 读取封面预览 | `GET /api/publisher/asset?path=<png/jpg/webp 绝对路径>` |
| 平台文案/自动提交配置 | `GET /api/daily-video-publish/config`；保存用同路径 `POST` |
| 打开本机目录选择器 | `POST /api/publisher/pick-dir`（无 body；Windows 返回 `{dir,canceled}`） |

`scan` 响应含 `mode`、`videos/images/subtitles/texts`、`shared` 和每平台 `drafts`。优先把 `drafts` 当作派发 payload 起点并修正缺项；不要自己发明 payload。`overview.recent_dirs` 在读取时会把路径中可识别的日报业务日（`YYYY-MM-DD` 或 `YYYY-MM-DD-daily` 目录段）统一显示为 `日报 YYYY-MM-DD`，包括历史记录里原本存成 `delivery` 的条目；其他目录保留原 label。

日报 B 站置顶时间戳评论通过 `drafts.bilibili.pinned_comment` 暴露给发布中心：新交付优先读 `publish.json` 的 `platforms.bilibili.pinned_comment`；旧交付缺该字段时，后端只读回退同目录 `B站置顶评论-章节导读.txt`（兼容 UTF-8 BOM，去掉首尾空白，保留内部换行），不改写旧 `publish.json`。发布中心在 B 站卡片直接预览完整文本并提供「一键复制 B 站置顶评论」；该字段只是人工置顶操作材料与 job 元数据，不会触发自动评论或自动置顶。`overview.jobs`、业务日 jobs 与单 job detail 也按同一规则补全旧单 payload 展示。

日报成片交付有第二条自动登记链：任务时钟每分钟扫描北京今天与昨天的 `G:/Yangmao-Media/video/<day>-daily/**/delivery/publish.json`，`POST /api/daily-video/deliver` 是同一逻辑的显式登记入口。服务端先按 `publish.json` 与 `/api/publisher/scan` 的同一 draft/文件验证生成四平台 payload，再在一个写事务里补齐 `bilibili/channels/youtube/x` 的 `daily_video_publish_jobs`；`youtube/x` 默认 `auto_submit=true`，`bilibili/channels` 默认 `false`，实际取值仍以 `GET /api/daily-video-publish/config` 为准。同一 `day+platform` 只要已有任意状态单据就跳过，不会因为终端态 retry 或重复扫描再建自动单。只有本次实际创建了至少一张单才写稳定键 `video.delivery_ready:<day>` 的 `video.delivery_ready` 事件；重复扫描响应 `created_count:0`、`deduplicated:true`，不重复敲门铃。

### 2. 派发端点

按业务日派发：

```text
POST /api/days/:date/daily-video-publish/dispatch
```

发布中心按素材目录派发（业务日从目录名推断，缺省用北京时间当天）：

```text
POST /api/publisher/dispatch
```

两者 body 都是多平台形状；`/api/publisher/dispatch` 也可用 `dir` 代替 `delivery_dir`：

```json
{
  "delivery_dir": "G:/Yangmao-Media/video/<素材目录>",
  "platforms": ["bilibili", "channels"],
  "schedule": null,
  "payloads": {
    "bilibili": {
      "video": "G:/Yangmao-Media/video/<素材目录>/master.mp4",
      "covers": {"4x3": "G:/Yangmao-Media/video/<素材目录>/cover-4x3.png"},
      "title": "B站标题",
      "desc": "B站简介",
      "auto_submit": false
    },
    "channels": {
      "video": "G:/Yangmao-Media/video/<素材目录>/master.mp4",
      "covers": {"3x4": "G:/Yangmao-Media/video/<素材目录>/cover-3x4.png"},
      "shortTitle": "短标题",
      "body": "正文描述",
      "auto_submit": false
    }
  }
}
```

- 每个平台的 `payloads.<platform>.video` 必填；可以写绝对路径或相对 `delivery_dir` 的路径，服务端必须解析到真实文件。`covers` 和 YouTube `subtitle` 中引用的文件同理。
- `schedule` 省略、缺省或空字符串表示立即；填写时使用本地 wall-clock 字符串 `YYYY-MM-DD HH:mm`（扩展按平台控件本机时间排期）。该字符串不带时区，不要填 RFC3339。
- `auto_submit:false` 表示填表后停在待人工确认/复核阶段；`true` 是由服务端记录并交给受管扩展提交的正式授权，不是 AI 自行点按钮。
- 服务端在同一事务内把选中平台逐条写入 `daily_video_publish_jobs`，初始状态 `queued`。冲突规则不同：业务日端点只在同一 `day+platform` 已有 `queued/claimed/running` 时 409；发布中心端点按平台全局检查，同一 platform 任意业务日有在途单即 409。先读 `jobs` 原行，不重复派发。
- 取消/重试走与入口匹配的路径：业务日入口 `POST /api/days/:date/daily-video-publish/jobs/:id/cancel`；发布中心 `POST /api/publisher/jobs/:id/cancel` 与 `POST /api/publisher/jobs/:id/retry`。两个取消端点都可取消 `queued/claimed/running/awaiting_manual`，已终结任务 409。发布中心 retry 只接受 `failed/canceled/awaiting_manual` 原单，并复制其原 payload、schedule 与 auto_submit 新建一条 queued job；它不是改状态复活原行，也不替代发布结果核验。
- 非 X 平台 `auto_submit:false` 填表后由人工在平台页点发时，发布中心任务列表会露出「人工已发？粘贴公开 URL / 回填已发」。API 等价入口是 `POST /api/publisher/jobs/:id/reconcile`，body：`{"segment_index":0,"resolution":"confirmed_published","published_url":"https://...","note":"人工核对说明"}`。服务端按平台校验公开链接形态（B站 BV/b23、视频号 `weixin.qq.com/sph` 或 `wechat.com` sph、YouTube watch/shorts/youtu.be），只登记人工已发生的事实并把终结任务转为 `published`；它不叫平台 API、不二次提交，也不允许覆盖已有的不同 `published_url`。X 仍使用 reply chain/删除目标专用对账规则。
- 任一平台 job 带着 `published_url` 进入 `published`（YouTube/X 自动 finish、X 对账闭环，或上条非 X 人工回填）时，同一写事务幂等派生官网 `/videos` 台账：主表按业务日唯一，平台表按 `day+platform` 唯一，同时创建/更新一张 `role_work.kind="website_sync"` 给写手维护 `yangmao-web/src/data/published-videos.ts`。首个平台触发 `website.sync_required`；后续平台只补齐台账链接并更新同一张写手任务 brief，不重复派单或重复敲门铃。回读用 `GET /api/website-blog` 的 `daily_video_syncs[]`；工作台仍不写 `yangmao-web`，英文标题优先取 publish.json 显式字段或确为拉丁英文的 X text 首行，仍缺失时由写手按日报内容补译。

### 3. 服务端硬验证字段

`dispatch` 的最小服务端验证如下；缺视频/文件不存在/平台未知会 400，平台冲突会 409。

| platform | 服务端硬要求 |
| --- | --- |
| `bilibili` | `video` 文件存在；`title` 非空 |
| `channels` | `video` 文件存在；`shortTitle`、`body` 非空 |
| `youtube` | `video` 文件存在；`title` 非空；`upload_subtitle:true` 且给了 `subtitle` 时字幕文件必须存在 |
| `x` | 视频主帖模式：`video` 文件存在且 `text` 非空（可同时带 `reply_chain`，但带 `reply_chain` 时禁止 `schedule`）；已发父帖续接模式：不传 `video`，提供 `parent_url` 或 `parent_post_id` 与非空 `reply_chain` |

`desc/tags/topics/playlist/visibility/made_for_kids/covers/subtitle` 等按 scan/config/publish-copy 提供，服务端原样保留并只验证被引用文件存在。平台适配器还可能有更具体的表单停点；那是执行回执事实，不是绕过验证的理由。一个平台成功不代表其他平台成功。
- X 视频主帖 composer 识别现行口径：遍历可见 `[role=dialog]` / `[data-testid="sheetDialog"]`，只选择内含可见编辑器 `[data-testid="tweetTextarea_0"]` / `[role="textbox"][contenteditable="true"]` / `textarea` 的容器；无可用 dialog 时允许 `/compose/post` 内联 composer 兜底。正文写入后按 `innerText/textContent/value` 回读非空。视频文件输入在 composer 内按 `accept*="video"` → `accept*="mp4"` → `data-testid="fileInput"` → 其他明确媒体 accept 的顺序识别，不再把 `mp4` 字面量当唯一门槛。composer ready/写入超时或回读异常的 `error` 会携带脱敏 DOM 快照（`href`、dialog 数、可见 textbox/textarea/editor 数、文件输入 `accept`/`data-testid`/是否在 composer 内），不包含 Cookie、Token、密钥或草稿正文。

### 4. X 视频主帖续接多段图文 reply chain（一发五 / 续串）

X 平台支持两种正式 reply chain 派发方式，均由受管 Chrome 扩展按序逐段执行、上传图片并落库每段 `intent_id`、`published_url` 与 `receipt`：

1. **已发父帖续接（推荐用于主帖已发后的 2–N 段补发）**：

   ```json
   POST /api/publisher/x-reply-chain
   {
     "parent_url": "https://x.com/ymtuanlive/status/<父帖ID>",
     "reply_mode": "chain",
     "auto_submit": true,
     "delivery_dir": "G:/Yangmao-Media/video/<素材目录>",
     "reply_chain": [
       { "segment": 2, "text": "2/5 简短说明", "images": ["card-2.png"] },
       { "segment": 3, "text": "", "images": ["card-3.png"] },
       { "segment": 4, "text": "", "images": ["card-4.png"] },
       { "segment": 5, "text": "5/5 完结", "images": ["card-5.png"] }
     ]
   }
   ```

   - `parent_url` 与 `parent_post_id` 二选一必填（同时传时必须指向同一帖文 ID）。
   - `reply_mode` 默认 `"chain"`（串 2 回复父帖，串 3 回复串 2，依次续接）；传 `"parent"` 时全部回复到同一父帖。
   - `reply_chain` 支持 1–24 段；每段 `text` 可为空或短文案（≤4000 字），`images` 支持 0–4 张本地图片（`png/jpg/jpeg/webp/gif`，相对路径按 `delivery_dir` 解析），正文与图片不能同时为空。
   - 也可直接在 `POST /api/publisher/dispatch` 或 `POST /api/days/:date/daily-video-publish/dispatch` 的 `payloads.x` 中携带 `reply_chain`（随新视频主帖一起派发，或不传 `video` 仅传 `parent_url` + `reply_chain`）。带 `reply_chain` 时不允许设置 `schedule`。

2. **回读、未知结果隔离与原 intent 对账**：

   - 单任务回读：`GET /api/publisher/jobs/:id` 返回完整 `job` 与每段 `reply_segments`（含 `segment_index`、`thread_segment`、`intent_id`、`parent_url`、`state`、`stop_kind`、`intent_at`、`published_url`、`post_id`、`receipt`、`error`）。
   - 扩展在点击每段回复提交前先向服务端落库 `intent_recorded`；提交后若未能回读新帖永久链接或发生中断，分段固定为 `unknown`，任务固定为 `awaiting_reconciliation`。
   - `stop_kind` 明确区分平台访问停点（`platform_access`，如未登录、限制回复、人机验证、速率限制）与程序缺陷（`program_defect`）。
   - X 回复链进入页面交互与提交前会先激活并聚焦发布标签页，且要求文档不是 `hidden/prerender`；回复编辑器打开会在 15 秒窗口内重复做命中校验后的触发点击，提交按钮必须坐标稳定且 `elementFromPoint` 命中目标后才允许发出唯一一次提交点击。点击未命中、被遮挡或布局未稳时不会盲点后等待空转。
   - `open_composer` 与 `unknown` 回执会带结构化诊断：标签/窗口激活结果、`document.visibilityState`、每次点击的坐标与命中探测、触发点击次数、编辑器残余文本长度、附件数量、提交按钮状态和 X 错误 toast。已发出点击但未回读时 receipt 的 `click_outcome` 区分 `rejected_with_error_toast`、`state_changed_no_readback` 与 `no_state_change_after_dispatch`；未发出点击时是 `not_dispatched`。
   - **禁止二次提交**：存在 `intent_recorded` / `unknown` 分段或任务处于 `awaiting_reconciliation` 时，`POST /api/publisher/jobs/:id/retry` 与同父帖重复派发都会返回 409。必须先查实原父帖/账号现状，再通过原 `intent_id` 对账：

     ```json
     POST /api/publisher/jobs/:id/reconcile
     {
       "segment_index": 2,
       "intent_id": "dvp-<job_id>-seg-2",
       "resolution": "confirmed_published",
       "published_url": "https://x.com/ymtuanlive/status/<已确认ID>",
       "note": "已在原父帖下核实该段已发布"
     }
     ```

     若核实未发出，传 `"resolution": "confirmed_not_posted"` 与非空 `"note"` 复位该段为 `pending`；主帖 URL 未回读时传 `"segment_index": 0`。
   - 所有未决 `unknown` 对账清零后，调用 `POST /api/publisher/jobs/:id/retry` 会原单续跑剩余未完成分段，已确认 `published` 的主帖与分段自动跳过，不重复发帖。

### 5. X 自有帖删除 / 清理（正式受管扩展通道）

删除本账号已经发出的 X 帖只允许走发布中心正式通道；不要用临时 CDP 脚本、手工数据库改写或无账本浏览器动作充当正式清理。独立清理入口：

```json
POST /api/publisher/x-delete-posts
{
  "confirm": true,
  "confirmation_phrase": "DELETE_OWN_X_POSTS",
  "operation": "cleanup_orphan_thread_segments",
  "context": {"source_issue": 305, "scope": "old_orphan_chain_3_to_5"},
  "preserve_post_ids": ["<必须保留的根帖或新链帖ID>"],
  "targets": [
    {"permalink": "https://x.com/ymtuanlive/status/<待删帖ID>", "thread_segment": 3}
  ],
  "idempotency_key": "issue-305-cleanup-old-chain-3-5"
}
```

- 硬前置：`confirm:true` 与 `confirmation_phrase:"DELETE_OWN_X_POSTS"` 必须同时存在；`targets` 为 1–12 个明确 `permalink` 或 `post_id`，x/twitter 链接会规范化，重复 ID、无效链接、命中 `preserve_post_ids` 都会拒绝。`context` 用来记录业务来源与保护范围；`thread_segment` 只是审计标签，不能用来模糊扩范围。
- `idempotency_key` 省略时按目标 ID 集合生成内容键；重复同内容请求返回原任务 `deduplicated:true`。显式 key 已绑定另一组目标时 409，禁止同键换内容。
- 同一 X 平台有 `queued/claimed/running` 在途任务时不能新派删除；目标若已处于在途/未知删除任务、已由任务确认删除，或曾被正式判定非自有/不可删，也会 409，不能换单绕过。
- 也可以在 `POST /api/publisher/x-reply-chain` 或 X 平台 dispatch payload 中带同形 `cleanup_posts`，让新链发布成功后由同一受管任务清理明确列出的旧孤儿段；服务端会拒绝把本次父帖、根帖或本任务新链帖列入删除目标。
- 扩展执行时先做公开 oEmbed 预检；除明确 200（可删候选）或 404（已不存在、幂等入账）外，其他状态都停止在点击前。随后再导航目标帖详情页，交叉确认目标行作者与当前登录账号一致，并要求更多按钮、删除菜单项、确认按钮均为唯一候选。只有确认按钮已定位后才向服务端落 `x_delete_intent`；点击确认后若扩展崩溃、页面证据矛盾或公开回读失败，目标固定 `unknown`、任务固定 `awaiting_reconciliation`，绝不重复点删。
- 终态 `deleted` 必须带公开回读证据：`public_readback.http_status=404`（publish.twitter.com/oembed）。预检已经 404 的帖子可按幂等终态入账并标 `already_deleted_before_action`；作者与登录账号明确不一致时目标结 `rejected` 并保留原因，不能借重试绕过。
- `GET /api/publisher/jobs/:id` 在 `delete_targets` 中返回每帖 `intent_id/state/stop_kind/intent_at/deleted_at/precheck/public_readback/receipt/error`。删除-only 任务全部完成后 job 终态为 `completed`；嵌在发布任务中的清理完成后仍按发布任务终态入账。
- 删除结果 unknown 的对账使用同一 reconcile 端点，但传 `delete_target_index`（不是 `segment_index`）和原 `intent_id`；确认已删除必须重新提供公开 404 证据：

  ```json
  POST /api/publisher/jobs/:id/reconcile
  {
    "delete_target_index": 1,
    "intent_id": "dvp-<job_id>-del-1",
    "resolution": "confirmed_deleted",
    "note": "人工核查公开 oembed 已 404",
    "public_readback": {"http_status": 404, "checked_at": "<RFC3339>"}
  }
  ```

  若人工确认未删除，传 `"resolution":"confirmed_not_deleted"` 与非空 `note`，该目标复位 `pending`；清零 unknown 后 `POST /api/publisher/jobs/:id/retry` 原单续跑，已 `deleted` 目标自动跳过。

## 日报视频制作

日报视频制作的唯一入口是仓库根目录运行：

```powershell
python -X utf8 tools/daily-video/daily_run.py <stage> --date YYYY-MM-DD --revision daily-vN
```

常用选项：`--approved <签名稿 SHA 前缀>`、`--cut cutNN`、`--editions ...`、`--covers-dir ...`、`--review "真实复核证据"`。

拆分后的运行环境口径：`YANGMAO_WORKSPACE` 指向业务工作区；未设置时使用 `J:/PigeonYang/yangmao-workspace`，本机没有该工作区时才回退到仓库内 `tools/daily-video` 测试夹具。`video/templates`、`video/episodes` 和 `docs/operations/sources` 都按这个工作区解析，不再要求在 `yangmao-ops` 仓库根手工建 `video` 联接。Windows 下 ASR 对齐进程会自动把当前 venv 内 pip 安装的 `nvidia/*/bin` 加入 DLL 搜索路径与 `PATH`（同时识别 `lib` 目录）；不需要手工改环境变量，仍失败时先核对 venv 的 NVIDIA 包和 GPU 驱动。

阶段顺序：

1. `preflight`：检查签发稿、目录、工具、字体/媒体/运行环境。
2. `prepare-episode`：准备当日节目数据，并自建 `production/daily-vN/voice-zh-CN` 目录。
3. `plan`：创建 `fixed/cutNN/daily-vN/`。读取 `guide.json` 的真实口播行、签名文本、允许素材与媒体元数据；只编辑 `pictures.json`。
4. `build`：按帧钟组装项目。排错只修输入，不降级校验、不改包装、不补丁生成物；失败后换新 cut。
5. `preview --review "实际故事板复核证据"`：GPU 渲染预览，检查两条手机预览和 review sheet。导出前把核验过的 1920×1080 封面放到 cut 内 `delivery/cover-16x9.png`。
6. `export --review "实际手机复核证据"`：检查预览后渲染两条 master 和 X 版本。继续分发验证和自归档；只通知 CEO，Owner 手动发布。

运行纪律：时间轴按 `editorial_spans`/`caption_frames` 的帧边界，不用原始口播秒数或昨日偏移；闭幕 tools/community 段使用各自精确 `closing_sentence` 和编号截图；收条绝不手改，不完整渲染用新 cut。详细视觉 shot 类型和验收以 `tools/daily-video/README.md` 为权威。

## 发布链常见反模式

- 把“已填表”当“已发布”；发布事实只认服务端/平台回执与公开核验证据。
- 用人工浏览器续办半失败任务，造成未落账孤儿帖。
- 平台停点、会话失效或表单缺字段时改 DOM/点屏幕。
- 一个平台失败后复制同一 job 改平台重投；必须回原 job 或按 scan/payload 新建合规派发。
- 在 Issue、日志、聊天中贴 Cookie、Token、webhook URL、账号密钥或私密草稿全文。
