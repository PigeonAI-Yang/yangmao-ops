# X 长文：原发布单与浏览器对接

现有稿件页继续负责编辑正文、封面和正文图位，现有审核继续绑定稿件版本。发布岗从领取的原发布单办理。长文排期使用已有本机发布时钟、任务开关和发布账；没有新的选稿页面、独立稿号或发布时钟。

写手使用 Markdown 和本地图片交稿时，走[长文文件交稿和预览](docs/article-markdown.md)。导入固定到原稿号、版本和原图位；签审和装版继续在原单完成。

截止本交件，日常浏览器仍需接入长文执行和回读。后端返回 `carrier: "browser_adapter_required"`，不代表浏览器有长文能力。未握手确认浏览器适配能力时，岗位页只显示原草稿和历史进度；不要给出可点的装版、放行或提交按钮。

## 接口

以原单 `/api/days/:date/role-work/:id/browser` 为基址：

- `GET` 的 `article_workbench` 提供 `editor`、`actor`、`account`、`current_revision`、`current_fingerprint`、`phase`、`account_stop`、`creation` 和 `run`。`creation` 区分 `planned`、`awaiting_reconciliation`、`bound`；旧执行器自己的待核记录显示 `legacy_reconciliation_required`，不纳入新建。 `run` 是已经持久记录的装版办理；为空时不能显示“已装版”。`phase` 对没有旧装版回执、由 `schedule_direct` 排期的稿件直接报排期状态（`scheduled`、`ready_for_browser`、`shell_dispatching`、`awaiting_quote_closure`、`awaiting_reconciliation`、`published`、`schedule_blocked`、`missed`），此时 `run` 为空、`schedule.object` 为 `direct:article-workbench`。`clock_running` 只表示本机时钟运行，`schedule` 是本单实际本机排期，包含 `due_at`（同 `target_at`）、`deadline_at`、`catchup_until`、`effective_deadline_at`、`wait_reason`、`intent_at`、`public_url` 与 `outcome`，未排期时为空。放行时间、计划时间和实际发布时间分别显示。
- `POST /normal` 沿已选浏览器正常打开。有原单绑定就打开那个编辑地址；没有绑定则打开 Articles 入口，不选择或创建其它草稿。打开请求不是页内验证。等待旧创建回执的单仍先对账。
- 旧记录待对账时，若同一原单的历史装版账、原槽位和绑定事件都指向同一草稿，`historical_draft` 返回旧草稿编号、当时稿版与历史回执状态。该字段只作历史展示，不给浏览器地址、不产生当前绑定，也不解除任何访问停点。
- `POST /draft` 的包络为 `{"action":"article_workbench","actor":"原发布单办理人","command":{"step":"…"}}`，返回 `{ article_workbench, packet, submission }`。`submission` 仅在 `claim_scheduled` 有值。建稿与装版各自沿原单保存操作标识 `operation`，没有另外的稿号。

| step | command 的其余字段 | 结果 |
| --- | --- | --- |
| `plan_create` | `revision`, `fingerprint`, `confirmed: true` | 对已签审定稿首次授权观察 Articles 列表；如有原草稿直接返回 `reuse_draft`；旧或未决建稿不再计划。 |
| `begin_create` | `operation`, `observed` | 浏览器已核正确账号、列表及唯一创建控件，提交该列表与原有草稿 ID 基线。后端在原台账持久留意图，然后唯一一次返回 `create_once`。 |
| `inspect_create` | 无 | 取原建稿意图时只返回 `reconcile_create_only`；已有草稿时返回原 ID，不给写包。 |
| `bind_created` | `operation`, `observed` | 仅以原标签实际观察到的创建前后文档关联，核实新 ID 和空稿，写入原草稿绑定。不会改稿、再次创建或放行。 |
| `prepare_layout` | `revision`, `fingerprint` | 为已有草稿绑定的本单领取装版；持久留意图，返回草稿地址和审定材料。相同请求不会发第二份写入包。 |
| `inspect` | `operation` | 读回同一份冻结材料，只读。窗口关闭、断连或响应丢失时用来核原稿。 |
| `readback` | `operation`, `phase`, `observed` | 依次记录 `layout`、`private_preview`、`reopened`。每次报告浏览器实际读到的同一稿件。 |
| `schedule` | `operation`, `confirmed: true`, `window: {due_at, deadline_at?, catchup_until?, catchup_confirmed?}` | 从原发布单一次排期放行，不需先调 `release`。稿版、指纹、草稿 ID 和时窗固定进同一条发布账。同参数重复提交放行请求只读回原记录。 |
| `schedule_direct` | `confirmed: true`, `window: {due_at, deadline_at?, catchup_until?, catchup_confirmed?}` | 从未开始旧装版办理的审定稿直接排期：不要 `operation`、不产生 `article_workbench_receipts`，也不写 `firefox_article_work`。要求当前版 approved、已完成 `approve_layout`、`quote_copy` 非空、发布岗已签收并 claimed；排期行写 `x_local_dispatch`（`carrier='article_workbench'`、`state='queued'`、`object='direct:article-workbench'`），到点后由同一套薄壳链执行与钩帖闭环。已用旧装版/放行/原帖办理的稿件，或已有平台排期/原帖的稿件一律拒绝。 |
| `claim_scheduled` | `operation`, `observed` | 供浏览器实施接入。原时钟到点、长文开关开启，且仍在已批准窗口内，浏览器提交同一编辑页的到点观察。后端复核账号、正文、媒体、稿版和同账号防重门槛，原子记录意图，并只返回一次 `scheduled_browser_submit` 包。 |
| `release` | `operation`, `confirmed: true` | 既有仅人工的即时放行，不记到点计划。排期请用 `schedule`。 |
| `begin_manual_submit` | `operation`, `confirmed: true`, `observed` | 既有仅人工的即时路径。已经登记本机排期的稿件，包括已过期的稿件，不可从此路径绕过。 |
| `read_public` | `operation`, `observed` | 沿原稿冻结材料对账，实际原帖进原长文回执及时间线；正文与媒体核验分列。 |
| `request_public_readback` | `operation`, `url` | 已有提交意图、未核原帖且未派回读时，原发布岗可在本单登记一个已知原帖的永久链接。Chrome 在原通道只读核对；登记链接不等于已发，无重发或再次放行。 |
| `record_stop` | `operation`, `reason`, `observed_at`, 可选 `http_status` | 仅记录实际观察到的 `login_required`、`challenge`、`access_denied`、`rate_limit`。沿用原停止记录；适配端看到停点后停止当前操作。 |

审定材料是 `packet.material`。其中 `blocks` 保留标题、列表、链接、粗体和行内代码。封面是 `cover`，正文图是顺序数组 `images`，图片材料含 `id`（原文件 SHA-256）、`mime`、受限本地 `href`；正文图额外有从 1 开始的 `after`，意为放在该正文块之后。浏览器按同一稿件的原始审定包装版，不从列表搜索旧稿。

编辑/预览回执的 `observed` 含 `{url,draft_id,account,observed_at,title,blocks,cover,images}`。有图时媒体实际读回 `{id,loaded,source_sha?}`，正文图再含 `after`。这里的 `id` 是在本稿观察到的平台媒体 ID；仅首份装版回执的 `source_sha` 来自本次实际传入控件的原始文件，不能从审定包字段复制成观察。私有预览从同一 `editor + "/preview"` 读回；退出预览重新打开相同编辑器再记录 `reopened`。结构与图位取浏览器可见内容，预览/重开用装版观察到的平台媒体 ID 比对，无需也不得比较平台图片像素或文件 SHA。

公开回执的 `observed` 为 `{url,account,published_at,title,blocks,media?}`，必须是该账号的真实永久链接和实发时间。可实际判定的媒体字段为 `media:{cover_count?,cover_id?,inline?:[{id,after}]}`；未看到图或段位依据不足时不填估算值。正文能确认、媒体未知仍可如实登记，同一原帖允许再次核图；不能拿它触发再次提交。

## 到点与恢复

时刻使用带 `+08:00` 的 ISO 时间。正式长文省略截止时，后端将计划时刻加 30 分钟作为常规截止并写入本单。例如 12:30 排期，13:00 常规截止；如果缺省值跨日，须填写同日的明确截止时刻。补发需要在放行时明确勾选并给出晚于常规截止的同日时刻。隔离演练旧入口保留省略截止时的 5 分钟兼容规则。原任务开关 `x_article_local_dispatch` 保留，默认值仍为关闭。时钟到点后若条件满足，将本单标为 `ready_for_browser`；这时还没有提交意图。未取得执行包而过最终时限则记 `missed`，重启也不补发。排期属于本机；它不代表平台已接受预约。

实际浏览器接通后由浏览器消费本机到点状态，不要求人点击第二次确认。浏览器仅在精确草稿的同一标签上使用原包，取得包后仍须以 `expires_at` 为最后时限，停止或切页时不可使用；不能缓存后重放。即便包的响应丢失，重开原单只会看到已创建的意图，`inspect` 只给只读材料，`read_public` 只核原帖。后端时钟不导航、不点发布；本交件没有日常浏览器消费端，也没有对真实平台开放投递。

`claim_scheduled` 明确拒绝且当前无意图时返回 `submission:{state:"not_submitted",intent_recorded:false,reason}`；已有意图返回 `reconcile_only`，本次登记成功返回 `intent_recorded` 和唯一的包。超时、断连、5xx 或未带这份明确凭据的 409 仍先读回，不推断是否提交。

旧稿没有原单绑定但已有历史操作、创建未决或旧装版可能已写入时，不下发第二次写包。新建稿确认后可复用实际绑定。尚未接共享后台或验证实站，旧半成稿跨执行器续写仍须单独核实。

复用依据：`article_delivery::package/stage/finish`、`x_dispatch::media_check`；封存 `scripts--x_firefox_article_draft.py.retired` 的 `editor_controls`、`body_checkpoint`、`type_body`、`upload_cover` 和 `prepare_draft`；OCRia 旧私有预览及环回候选已证明 62 个正文块、1 张封面、6 张正文图，正文图在第 6、11、15、17、21、51 块之后。旧回执没有的公开图位仍未知。此前回执不作为这次日常浏览器已接通的证据。
