# 旧版 README 运营档案

> 归档日期：2026-12-27  
> 来源：仓库根目录 `README.md` 的完整历史版本。  
> 用途：保留当时对运营流程、接口边界、验收路径和事故/交接细节的原始记录，供维护时查证。  
> 注意：以下正文按原 README 所在仓库根目录书写；涉及仓外工作区的路径只作历史引用，正文中的这类路径以行内代码保留。日常使用请以新的 [README.md](../../README.md) 为准。

---

# 羊毛团运营工作台

<!-- ship-release:latest -->
## 最新版 0.3.1

工作台 0.3.1

修复
• 修复：安装包使用私有主仓更新地址，旧版迁移等待安装完成后再切换。
<!-- /ship-release:latest -->


> **前端设计唯一真相源：[docs/ui/workbench-ia-20261201.md](../ui/workbench-ia-20261201.md)**（站主 2026-12-01 确立）。工作台的一切前端布局与设计改动以该文档为准；站主认可的改动若与之矛盾，须在同一交付中先修正该文档再实施。

工作树治理遵循 [Yangmao Worktree Policy](WORKTREE-POLICY.md)：优先复用现有工作树，新建必须有隔离理由和回收条件，验收完成后及时清理。


AI 岗位默认使用本地工作台的正式业务 API 或调用同一接口的 CLI；查待办、存稿、审核、交付、签收和获授权的排期均按工作台岗位手册（仓外历史路径：`../yangmao-web/skills/yangmao-workbench/SKILL.md`）办理。接口缺必要校验时先补后端；结果不明先回读原单，不能换通道重做。网页用于人工操作、视觉核对和界面验收。

人工使用新版前端。双击桌面的「羊毛团工作台」，或[打开 8774 工作台](http://127.0.0.1:8774/)。默认状态库 `state/ops.sqlite3` 启用日常模式：选题、分渠道编辑和本地审核可写，旧排期直接只读；既有模拟回执保留，日常库不运行模拟发布或实验晨班。试验库不并入此入口。

任务管理的「资讯晨采」分别呈现原采集岗实际启动、逐源覆盖和当日交付，以及本台是否接管。原回执从卡片查看；交付候选和事实卡不代表整轮完成。

「晨间巡检」与「夜间巡检」分别从当天的原统筹巡检文件取当班记录。原作业当天没回执时，卡片保留「未取得」；若有已核的历史记录，可从日期明确的历史链接查看。两班不会因同一个文件存在而互相补齐，也不计为本台执行。

业务日收件箱的 `kind=daily_script` 是日报写手的只读交接。用 `daily_script.receipt.href` 打开原审定记录，`versions[].files[].href` 打开该版简繁稿或审看说明；链接固定到字节 SHA-256，`recorded_hash_matches=null` 表示原记录未列这份文件的哈希。同目录已覆盖的初稿只保留决定，退回和待审的记录不提供制作动作。

周经营数据在 `insights.current_week` 与 `insights.last_completed_week` 分列。`editorial_followups` 是有原任务签收及同帖原件的编辑后续决定；没有稿卡时从 `original_task.href` 回原单、从 `publication` 开原帖。这些决定不计入 `observed_decisions`。增长候选卡单列 `responsibilities` 与 `growth_handoff`：采集取候选及初核，统筹巡检和处理恢复，候选人数无可核来源时为未知。

已发长文定点修图目前只在隔离站点演练。沿同一发布任务的 `/api/days/:date/role-work/:id/article-repair` 入口，先由统筹对当前签收且通过版本审核的稿图包放行：`grant` 必须给出账号、精确原帖和草稿 ID、修订版、原图位与旧图身份，并写明「我确认允许这篇文章短时下线」。随后 `withdraw`、`replace_next`、`verify_preview`、`republish` 分步执行。每个写动作先记意图，之后用 `reconcile` 核实际稿件或原帖；有待核回执时入口拒绝重复写。真实平台、日常库与原排期不开放这一组写操作。`checks/article_repair.py` 可回放 WePocketModel 的实际封存稿和三张冻结修图。

[时间线](http://127.0.0.1:8774/?view=timeline) 从已保存的 B 站视频和 X 公开发布回执读取实发时间，旧 X 长文台账另列排期。按北京时间归日，可点卡片打开原帖。没有发布时间证据的排期不会填上实发时间。定向浏览器验收：`python -B -X utf8 checks/timeline.py --port 8774`。

X 发稿准备：在本渠道已审核的最新版打开「发稿预览」，核正文、封面和图序，再登记交接。长文还需本地装版二审。工作台按发稿单唯一签收的当前稿包选择长文或短帖专窗，自动打开对应编辑器并检查 `@ymtuanlive`。当前预填不包含提交或排期；两者另有放行，仍由人操作。不需要开发者 API。

X 短帖可以向原 `PUT /api/days/:date/drafts/:fact/x` 传 `attachment_ids`（按上传顺序的 0–4 个本选题图片 ID），或沿用 `layout`（封面在前、其余按布局数组顺序），两者择一。换图或换顺序会产生新版；原短帖 `…/x/prefill/:rev` 按已审稿版读 `images[]`，不改变旧的 `cover` 和 `blocks`。稿图包 `short_package_v2` 的 `schema` 为 `x_short_media_v2`，`images` 每项有从 1 开始的 `position`、源文件 SHA-256 `id`、`mime`、`bytes` 和既有素材入口 `href`。只接受已签收、已审核的当前版，执行包每图继续使用现有 4 MiB 上限。旧 `short_package` 的纯文和单图结构不变，2–4 图明确拒绝；待执行端能完整处理多图、提交意图及回执后才改用 v2。

X 引用与文章链接回复仍是原短帖稿版，保存时使用 `layout: {cover,images,post_relation}`。引用为 `{kind:"quote",target_url}`；文章链接回复为 `{kind:"article_reply",parent_url,article_url}`，在已核的自有主帖下面用纯文回复，正文包含与已发长文完全对应的一条链接。两个对象不同；旧主帖还须有原队列绑定，已有配套回帖不重建。关系与正文和附件一同进入审核指纹，换目标须另存新版；省略 `post_relation` 保留旧关系，显式 `null` 才在新稿版移除。原 workflow、预览和 `x-handoff` 均读回关系。当前已有纯文／单图和多图执行包均拒绝关系稿；将来适配时，只以明确原目标读取 `short_package_with_relation`，不要降级为普通首帖。

相关稿仍用 `…/x/x-handoff/:rev` 交接，沿原 `prepare`、`authorize_schedule` 由签收人放行本版及目标时刻。当前不提供平台原生预约或扩展点击。关系接入器须核好正确账号、原帖及动作后，在授权时刻调用 `begin_related`（`actor`、完整 `post_relation`）登记唯一意图。现有 `report`、`readback` 只核这一次结果：原稿正文、账号、实际时间和新帖永久链接必核；引用观察另需 `quote_target_url`，回复观察另需 `reply_parent_url` 和 `linked_article_url`。字段须取自实际引用卡、直接父帖及正文里的文章链接，不能用输入目标代填。结果未知只对账，不发第二次，也不当成连续串帖。

### X 串帖后端交接

- 写手在原选题的 `PUT /api/days/:date/drafts/:fact/x_thread` 保存一份有序稿，字段是 `title`、`expected_revision` 及 `segments: [{body,media_ids}]`。图片仍经本选题原媒体入口登记。原 `…/x_thread/workflow` 按稿版读回每段与媒体，并用原审批动作审核；写手任务使用 `kind: "thread"` 交 `x_thread` 的当前版给原发布岗，发布岗按原收件流程签收并领取对应发布任务。
- 发布任务 `GET /api/days/:date/role-work/:id/x-thread` 读放行、每段原稿、父帖、意图和回执。向同一路径提交 `release`：原派单人填写 `actor`、`revision`、`confirmed: true`、带时区的 `opens_at`、`expires_at` 和 `note`。它仅放行这份审核、签收的稿件，不触发浏览器。
- 实际执行器接入后，发布岗只在准备按下原生提交动作前用 `begin_segment`（`actor`、`release_id`、`index`，从 1 开始）。仅允许下一段：首段父帖为空，后续段只能回复前一段核对过的永久链接。成功请求先记意图，再只返回一次 `dispatch`（`attempt_id`、精确正文、绑定媒体与父帖）。中断、回执丢失或结果不明时，不调用第二次 `begin_segment`，也不开始下一段。
- `reconcile_segment` 用原 `actor`、`release_id`、`index`、`attempt_id` 和已观察的 `observation`。观察含 `account`、`body`、`permalink`、`final_url`、`parent_url`（首段 `null`）、`published_at`、`observed_at`、`image_count`、`loaded_image_count`。工作台逐字段校对并保留原帖；已达时限或另存新版仍可录入旧段的真实观察，但不发后续段。当前接口只接收具名操作方交回的观察，不代替独立浏览器核验。
- 尚未接 Chrome、自动提交、批量预填或串帖 UI。接入器须在既有发布身份下证明精确正文、每段配图和直接父帖，检查停点并先落意图，再一次提交；读回原帖作者、精确正文、已加载图片数量、父帖、平台时间和永久链接。未能证实当前段时留待对账，不改成普通短帖重试。

日常打开业务网页默认使用 Chrome，也可指定 Edge 或 Firefox。选择只影响 X、B 站、YouTube 和微信视频号的日常页面入口，不改原后台执行器、时钟或受管浏览器配置。发布岗领取任务、签收当版稿图后，从原单打开本版编辑器；长文若已有本单绑定草稿，进入该草稿。浏览器使用自身配置；程序不指定、建立或复制浏览器资料目录。点开回执只表示已向浏览器发出打开命令，页面和账号观察另记。

事项 377 起，设置里的默认浏览器和业务指定是工作台浏览器任务的唯一入口。每次配置保存都会同时冻结受管实例身份（实例、配置组、可执行路径、归属、配置版本）；普通开页与短帖派单把这份身份写入任务租约，领取、重试和恢复时逐项回读。配置或实例身份变化后，在途单按原租约停止，不会换浏览器、重新提交或借用个人 Edge；新任务按新配置派发。当前受管 Chrome 由 `scripts/workbench-chrome.ps1` 提供，其他浏览器只有登记过受管实例才可作为替代入口。读文件、数据库或冻结素材的岗位仍是纯 API 任务，不强绑浏览器；晨采/论坛旧脚本、独立 9371 发布器、固定 9368/9334 端口的素材与外部岗位自动化尚未迁入本入口，遇到这些任务须明确报阻，由站长统筹切换。

调度正例入口：`morning start --x-extension-plan <计划文件>`。计划文件是 `{"lists":["名单编号",...]}`，登记时冻结受管 Chrome 实例，到点 `dispatch` 创建权威 X 名单单；已配对扩展用 `/api/x-list-intake` 的 `next`/`claim`/`finish` 办理，正式导入仍走原件消费链，影子表和 raw-shadow 不参与。调度方只调用 `schedule` 和读取回报；外部资料员不要直接构造 `claim`/`finish`，那两个动作必须由已配对扩展持原租约调用。未配对实例只能读到 `browser_blocked` 或因租约不符被拒，不能生成权威原件。
仓内晨采调度已按浏览器步骤与纯 HTTP 步骤拆分：`morning_schedule` 在登记一次性计划时冻结浏览器快照，`dispatch` 在派单前复核同一引擎、实例、配置组和版本；变化即停止原计划，不借用旧 Edge 参数。X 名单正式入口是 `/api/x-list-intake`（旧计划/影子数据不直接转正）：`grant` 冻结实例，`next` 在受管 Chrome 可用时返回工作指令，`claim` 把同一快照写入权威采集单并在执行包回给扩展，`finish` 用同一快照复核后才落原件。旧 Edge 9368 计划、固定端口和影子车道都不作为替代入口。

外部岗位可直接调用：设置页保存；`POST /api/x-list-intake` 的 `reserve/grant/next/claim/visibility/finish`；`POST /api/browser-routing/open` 只打开已登记业务页面；`POST /api/browser-extension/jobs` 的 `grant/claim/reconcile` 走短帖。输出分别是冻结实例快照、采集工作指令、不含平台写动作的原件回执。未覆盖：旧整班 `round-worker` 的 Firefox 参数、X 名单旧 Edge 9368 计划、独立 9371 长文发布器、外部定时任务与岗位技能；这些需要站长统筹切换，本仓已把能接的正式扩展路径接上，不能适配时报明确阻因。

接口：`GET /api/browser-routing/desktop` 读取全局默认、逐业务覆盖、本机已安装浏览器、受管实例身份和最近打开请求；`PUT` 同一路径保存 `{"scope":"global","engine":"chrome"}` 或 `{"scope":"x-short","engine":"edge"}`，传 `"engine":null` 删除该覆盖。业务开页不再接受本次 `engine` 覆盖，只走设置解析出的受管实例；所选浏览器找不到或身份不匹配时停止，不会自动换浏览器。已核对的短帖界面可通过原单的 `/browser/desktop-observations` 具名另存，不会绑定为某次打开请求的结果。

X 短帖须由已签收本版的负责人登记明确放行与北京目标时刻。发布岗在 Firefox 核对本版内容，临按 X 的原生「排期」之前先在工作台点「开始确认排期」。工作台先把本次尝试写入库；若之前已点过 X、网页关闭或结果不明，只去平台排期列表和原帖对账。核到同稿同时刻后登记平台排期；发布后另登记公开原帖。工作台会绑定帖号与原稿版，同一帖号不能登记到另一稿版。上传已有的原帖回读 JSON，账号、链接、正文及实发时间一致，才会进时间线。有图稿若只有正文与发布时间证据，标「配图待核」。日常入口不会触发旧 #6/#7。

Firefox 占用和账号关系：`browser-work configure --lane <业务> --profile <既有绝对目录> --account <预期账号> --db <库>` 仅登记配置，不启动或登录。每条业务要求自己的实际 profile；夜审只读台账时不用登记窗口。使用业务自己的原任务编号：`browser-work --date <业务日> --task <原单号> --port <该库工作台端口>` 查询，附加 `--input <动作 JSON>` 可以请求预留、绑定现有窗口、交人接管、交还、保存停点或释放。命令与 `/api/days/:date/role-work/:id/browser` 同源；该台账不新建第二份业务任务。绑定核 Windows 进程出生时间、显式 Firefox 路径参数和窗口归属，页面对象、账号与最后动作仍需现场操作者提供回执。归属不明或外部动作结果未知保留待核，同账号其他 profile 也会看到平台停点。

用 `browser-work discover` 只读发现安装浏览器，`browser-work routing` 读保存策略。工作台的 `GET/POST /api/browser-routing` 使用同一配置；也可用 `browser-work set-route --lane <业务> --strategy exclusive --engine auto` 配置已登记的独占业务。选择 `auto` 时，当前只有 Firefox 有受管启动器。发布、统计和两项只读关系业务可以共用 `yangmao-work` 窗口组；配置共享时另给 `--strategy shared --group yangmao-work --profile-lane <工作台已登记的配置>`。工作台为发布单锁定稿件标签，采样和关系观察使用各自标签。空闲的关系业务可加入配置完全相同的在用组；已在办业务的路由与组的 profile 不能借此变更。配置不会启动窗口、复制登录或清除停点。

长文的 Firefox 入口只适用于工作台自己启动的独立专窗。现场获准后，给 `serve` 传入 `--firefox-observer <firefox.exe 的绝对路径>`。在「新任务」填写原任务角色并打开本单编辑器，工作台复用已启动的专窗：已绑定平台稿时直达原稿，尚无绑定时进入 Articles 列表。操作人明确点「准备空白新稿」后，工作台从可见撰写入口创建一份，读到新的空白编辑器才登记其编号。结果不明保留待核，不能再建一份。未知旧稿不会自动认作本单。可用 `browser-work --draft --date <业务日> --task <单号> --port <端口> --input <JSON 文件>` 调同一接口。人工接管、登录提示、验证、拒绝和限流期间停止动作。

长文从同一选题唯一签收的当前稿包取标题、正文和封面。此前装版未完成时，选「续填本单原稿」，工作台在已绑定的原稿内核对正文和未写完的一段，逐批续填并读回；内容冲突或编辑器不可读就停。正文结构核齐后才可「上传审定封面」，同一次上传结果不明时不重复发图。选「核对私有预览与保存」时，工作台读取本单私有预览，再重新打开同一草稿，二者一致才报告已保存。当前支持标题层级、段落、列表和一张封面；无法保真转换的格式或正文配图会在写入前拦下。实发前由操作者核清封面和账号并有明确放行，最后由操作者在 X 提交。确认公开原帖正文和时间后，配图身份仍单列待核。

短帖在原发稿单依次选择「预留短帖专窗」「启动短帖专窗」「填入审定短帖」。正文核对后可点「上传审定配图」。当前最多一张图；已经有图或上传结果不明时先核对现有编辑器。短帖预填不会改变原写作单、排期状态或公开原帖。

Firefox 连接走本机 WebDriver BiDi，网页没有调试连接、通用脚本或浏览器操作入口。Firefox 的底层端口仅监听本机，适用于受控电脑。将 `YANGMAO_OPS_TEST_BIN`、`YANGMAO_OPS_TEST_ASSETS` 指向同一版构建，运行 `python -B -X utf8 checks/article_delivery.py native` 验证 Qoder 原稿续填、封面和私有预览；换成 `short` 验证 Kimi 短帖界面，`native_conflict` 和 `native_unavailable` 验证错稿和编辑器不可读时不写入。均在隔离库、独立 Firefox、本机编辑器运行。

B 站归集候选由 `video-collection probe-bili` 手动执行，隔离归集时钟的 `video-collection schedule --probe-bili` 复用同一读取器。两者均要求本机样页与隔离库，按作者 UID 及 BV 编号从创作者作品行核「播放量」，不读取公开播放作替代。样页回执保留班次、日期和作品；样页读数不进入视频指标表。用 `python -B -X utf8 checks/video_bili_probe.py` 核对手动、墙钟、错账号、约数与未登录分支。19:00 和 23:45 正式班次仍由原入口负责。

实际 B 站单次采样由原采集岗运行 `video-collection capture-bili`。传实际北京业务日 `--date`、成片期次 `--episode`、发布助手 `--delivery-receipt`、真实 BV `--url`、该班唯一 `--run-key` 及原 `--firefox-observer`。采样走已登记 B 站专窗；成功时归档原件，并在本班回执引用该样本。不确定时保留同一键；重复调用只查回执。未登录时，站主可从 `state/runtime/bilibili-metrics/登录B站统计专窗.lnk` 在原 profile 登录并正常退出；采集岗核对创作中心账号后，用 `browser-work acknowledge-stop --stop <B站停点编号> --receipt <现场确认>` 留恢复证据，再另开授权班次。原停点和原班均保留。

B 站后台定时采样与手动采样共用上述执行入口。获准接管的工作台才在原启动命令加 `--video-live-clock` 和原 `--firefox-observer`；不另注册时钟，也不能与 `--video-replay-clock` 并用。两班默认关闭，分别通过任务管理的 `video_evening`（19:00）和 `video_late`（23:45）保存北京时间排程与开关。到点从发布助手的交付目录读取 `发布记录.json`，选本班计划时刻前已有有效 BV 和实发时间的最近一期。同一期发布记录相互冲突或无法核对时，留缺项，不访问后台。无新增已确认期次时，从同一原件核对上期，不需要每日重填。

用 `GET /api/days/<北京业务日>/video-metrics/bilibili/targets/<evening 或 late>` 核对本班已选期次、预期作者 UID、BV、发布回执指纹和选择方式。只在出现异常且原班尚未领取时，用同一路径 PUT 修正 JSON `{episode,url,delivery_receipt}`。归集日和作品期次分别存放；回执在采样前变更、已知停点或无法核实账号时保留原因，不换账号或作品重试。

通过 `/api/task-admin/<任务ID>/runs` 查该班各平台结果；B 站子回执分别为 `scheduled-bili-evening`、`scheduled-bili-late`，X 为 `scheduled-x-evening`、`scheduled-x-late`。可从业务日 `video_metrics.jobs` 读各自回执和样本原件。共享窗口在核对原标签、账号及停点后才为新班刷新一次。重启仅读回已落库的子回执；结果未知的班次不再请求。

X 手动采样用 `POST /api/days/<北京业务日>/video-metrics/x`，正文为 `{episode,url,run_key}`，其中 `url` 是节目索引中该期对应的已核原帖链接。工作台结合节目索引和已存原帖作者、实发时间来选作品，既不需要历史后台数，也不依赖 B 站有无目标。启用时沿用受管 Firefox；须经交接后才在原启动命令加 `--video-x-live`。带原 `--video-live-clock` 时 X 随原两班开关和时刻执行，不注册新时钟。账号停点在打开或导航前拦截 X，B 站仍独立读自己的后台。原标签、明确可见的单位、采样时间和证据随样本入库；未显示单位或未核字段保持缺项。

`checks/video_live_clock.py` 与 `checks/video_x_metrics.py` 可用隔离库、环回 Firefox 和实际墙钟验收。X 现场登录后的实际后台页面尚待授权验证，YouTube 和微信视频号仍分别缺已核作品或后台采集入口；这版不改变原归集班次的运行权。

已经打开的发布专窗继续由原操作者使用。同一业务单要换到工作台专窗时，先确认草稿已保存或无未保存内容，正常关闭原专窗；刷新「新任务」，原占用人在原单点「重开本单专窗」。工作台确认原进程已经退出才用同一配置开新窗、保留原单和之前的操作记录。CLI 同一接口用 `{"action":"reopen","actor":"原占用人","saved_confirmed":true}`。新的业务单仍从「预留长文专窗 → 启动长文专窗」开始。原配置保持已经持久化的登录资料，不复制登录数据；若 X 要求重新登录或验证，由操作者在该专窗完成。工作台不接手仍在运行的旧窗口，也不能替它保存尚未持久化的内容。

关系工作从「任务管理」两张卡进入。00:00「到期复核」打开该班实际归属的上一业务日；09:30「关注候选」打开当日。也可在「新任务」选择原业务日、按原单领取和交付，或从「收件箱 → 关系待办」查看。采集领取与在原业务 Firefox 标签人工办理，统筹复核、签收。两条线没有脚本操作 X 页面的上线模式，也不走收费 API。

09:30 班读取原采集根下已有获准的当日原件 .scratch/workbench-growth-capture.json：格式 yangmao.growth.visible.v1，账号 @ymtuanlive，北京业务日内观测时间，原 AI 话题帖原址与正文、已核最新排序、认证回复者的回复与出处，及按同 UID 核实的活跃样本。按工作台原增长策略版本评估，保留去重、来源和理由，官号信源不作增长候选。新鲜来源缺失或不够就明确留缺，不能判「无人合格」。同班新增原件按指纹接续，只派新增对象；历史日志不能补成今日证据。正式服务不启用 --growth-live-observer。

00:00 依原班点只读当期关注底账。获准接入旧底账时，原实例沿用 --relationship-from 并加 --relationship-legacy-baseline，读取原 --reader/.scratch 已确认关注、提交未决账和宽限/排除名单。旧动作和旧队列不重放；仅给当班可核 UID 且确实到期的人建本轮复核单。旧未回关结论必须重新核实。单纯查材料不用访问平台；现有停点不影响原账对账。

采集岗从已领取的原对象单保存操作前核对：实际登录账号、对象主页、与原证据一致的 UID、当前关系和可核出处。关注只对应本班真正通过原规则且尚未关注的候选。取关要求当前仍关注、有明确未回关证据、原关注已到期且没有永久排除、宽限、更新或未决；缺徽标仍是未知。统筹在同单放行该 UID 和这份证据。再由采集按「确认开始手动关注/取关」，工作台先入账、取关前复查保护，采集人员才可在同一业务标签实际点击一次。提交后核同一账号、对象和 UID，再录人工读回。登记前后证据不会操作平台；读回未见对应变化、断线或丢回执时只对账，原单不会再次发出点击指示。

平台拒绝、验证或限流时，原单默认只暂停该项业务。已确认整账号受影响，才由原经办人在停点回执明确登记为账号范围；没有确认范围的较早记录沿用原保守处置。2026-11-29 #1 的长文编辑回执只用于拦长文流程，保留原证据、时间和恢复状态。它不拦 X 名单、关系业务、短帖或统计。本地材料筛选和到期核账照常。新 Firefox 响应观察只保存业务类别、响应类型、观测时间及明确提供的 Retry-After / x-rate-limit-reset，区分未见与未采集。复核时间不是恢复证明；不自动重试或清停。

「任务管理」入口为 /?view=task-admin。日常启用、改时刻和关闭按原开关及历史记录执行；已经领取不因改点重派。服务停机跨班记录未执行的缺口，不补做平台动作。运行记录见 /api/task-admin/<任务ID>/runs，配置变更见 /api/task-admin/<任务ID>/config-history。尚需其他系统值守的班次按原执行路径显示。


工作台从原备份回执、Windows GitHub 作业日志和免费 AI 扫描原件读有限的业务结果，显示在「查看原作业结果」。这些是原任务产物；追加日志的修改时间不充作计划、启动或成功时间，部分免费 AI 原件也不充作整个权益及中转站班次的结果。

日常登录启动沿用 Windows 指定本地用户的交互会话。切换获准后，将验收版 Rust 可执行文件和前端静态目录放到固定位置。用以下命令恢复服务；从其他目录启动也读取同一个库和原件，正式库缺失、无法读取或没有工作台数据表时停止，不会创建空库。接管时还要沿用原实例实际获准的业务开关与 `--firefox-observer` 等参数。本命令不登记 Windows 启动项。

```powershell
& 'J:/PigeonYang/yangmao-ops/state/runtime/workbench/yangmao-ops.exe' serve --daily --port 8774 --app-root 'J:/PigeonYang/yangmao-ops' --db 'J:/PigeonYang/yangmao-ops/state/ops.sqlite3' --site 'J:/PigeonYang/yangmao-web' --reader 'J:/PigeonYang/pyaireader' --assets 'J:/PigeonYang/yangmao-ops/state/runtime/workbench/assets'
```

若已获准由 Windows 任务计划在用户登录时启动，设置“只在用户登录时运行”和“现有实例运行时不启动新实例”。原服务仍在时无需重开；Rust 同库时钟锁也会阻止第二个执行者。

「新任务」可派发 X 短帖、长文、配图、发稿交接与互动记录。派单时指定负责角色和下一个接收角色。负责人用任务上的角色名领取并提交正文、说明或产物编号，接收人查看后签收。角色名是本地交接记名，用于协作归属。它不是平台授权：发稿与互动只能交接材料或记录人工回执；旧排期不会转成新任务。命令行 `yangmao-ops handoff --date <业务日>` 读同一队列，另加 `--input <请求 JSON 文件>` 处理对应派发、领取、交付或签收动作。

这些请求也可提交到 `POST /api/days/<业务日>/role-work`（JSON）。`assign` 填 `request_key`（本次派单唯一键，重试时用原键）、`kind`（`short`、`article`、`image`、`publish` 或 `interaction`）、`title`、`brief`、`actor`、`assignee`、`recipient`，可另填 `fact`。后续动作使用返回的任务 `id`：`claim` 填负责角色的 `actor`；`deliver` 另填 `result`，可给 `artifact` 产物路径或编号；`receive` 填接收角色的 `actor`。每步在任务中保留记名和时间；签收只表示收到材料。

短帖、长文、配图和发稿交接的 `deliver` 另填 `binding: {fact, channel, revision}`，用已经保存的稿版。配图须已加入该版封面或正文，发稿交接须已完成该版本的本地审批（X 长文还需装版二审）。签收带返回的 `packages[0].sequence` 作为 `package`。编辑或换图生成新稿版；旧包、原媒体和签收历史保留，旧包不再接受签收。负责人可在原任务补交最新版。过去的文字交付仍保留，未自动补成结构化绑定。互动交接可继续只交文字。定向复验 `checks/role_versions.py` 在 8774 数据库的隔离副本运行，使用真实 #2/#3 稿图，再替换图片检验 #5。

采集交写手时，在「新任务」选择「采集材料」（`kind: "material"`）。交付填核验结果、出处和可选的原件编号或路径，写手直接签收，无须创建稿件或传 `binding`。写手成稿后的短帖、长文及其配图仍用各自任务类型。既有 #1 等历史任务不改分类或签收。

本机 Rust 服务、SQLite 和 React 页面。读取原采集档案和 X 台账；页面与 CLI 使用同一个本地 API。写入仅限工作台自己的版本化草稿、晨班任务和回执索引。

```powershell
Set-Location 'J:/PigeonYang/yangmao-ops'
cargo build --locked --offline
npm ci --offline --no-audit --no-fund
npm run build
.\target\debug\yangmao-ops.exe import --date 2026-11-28
.\target\debug\yangmao-ops.exe serve
```

打开 [11/28 的今天页](http://127.0.0.1:8774/?date=2026-11-28)。其 [只读 API](http://127.0.0.1:8774/api/days/2026-11-28) 与 `yangmao-ops.exe today --date 2026-11-28` 一致。CLI 也能查 `inbox --date …`、`candidate --date … --id C-20261128-01` 或 `drafts --date …`（从工程目录调用上面的 exe）。重复导入相同资料不增加快照版本。收件箱区分原流程提交的交接、已归档但未证明送达的材料，以及从池中自动出现的待领材料。草稿在工作台保存，网站和 X 各自编号；平台上不会出现草稿。

本机业务数据在 `state/`，源材料原位读取。11/28 的历史导入不会启动采集。X 计数用原件的 24 小时边界按帖 ID 去重；候选与事实卡用当天池的标识计数。论坛或官方来源未读完时，保留原状态及原件链接。

## 审核与模拟发布

打开「选题与草稿」，选事实卡和渠道。保存标题与正文后，在本版下方选择「审核通过」或填写意见后「退回修改」。网站和 X 分开审核；改稿保存为新版后，新版需要重新审核。

在已通过的版本上点「模拟发布（丢失回执）」。本地接收方保存一次结果，工作台显示「待对账」。重开工作台后，点「对账」从原任务读回结果，再点「查看模拟回执」。如果在等待时另存了新版，原任务仍可从旧版行对账。模拟发布没有平台入口或账号连接。

在「选题与反馈」维护同一事实卡的读者、问题和负责人。网站、X 短帖与 X 长文各存各的版本。稿件可放一张封面和有序配图，设置图出现在第几段后（也可置于正文开头）。「预览成稿」按实际顺序显示。长文需先通过本地初审和装版二审；换图、换位置或改正文都会生成新版，已排的旧版不会继续投递。

YouTube 与微信视频号使用统计业务的同一受管 Firefox 窗口、各自一张标签。获准读取的实例才启用 `--video-creator-live`，19:00 与 23:45 沿用原「视频与长文归集」的开关与时钟；无单独新时钟。已核账号后，在 `PUT /api/days/<交付期次>/video-metrics/<youtube|wechat>/target` 登记 `account`、`work_id`、`title`、`published_at`（带时区的实发时间）、`studio_reference`、`evidence`、`actor`（统筹或发布岗）、`confirmed:true`。YouTube 用区分大小写的 Studio 频道 ID 和该作品的 `https://studio.youtube.com/video/<ID>/edit`；视频号须已核统计账号及稳定作品 ID，入口为 `https://channels.weixin.qq.com/platform/post/list`。不从同名或相似标题判断作品；旧记录「未找到」不作未发布证明。

手动读取用 `POST /api/days/<采样业务日>/video-metrics/<youtube|wechat>`，请求体为 `{"episode":"交付期次","run_key":"唯一班次号"}`。重复键读原回执；原定时两班在有已核实发记录时自动选相应期次。缺账号、作品、登录或明确统计区间即保留原因；只存已核的单片累计整数读数，约数、缺项和真零分开。微信视频号工作台可在受管后台读取经稳定账号/作品定位的可见卡片，不提供凭现有文字回执自动猜作品的路径。两站的样页、真后台分别记来源；实站必须有获准的账号和原始作品，才能验真实页面结构和读数。

「排期」把模拟队列与旧系统只读队列分开。选择稿件、北京时间执行窗口与模拟授权人；可手动处理到期任务、暂停渠道、撤销或交给人工。要在隔离库演练定时，可对该实例启用 `serve --simulation-clock`，或用 `tick-sim --db <隔离库>` 处理一轮。默认不开后台模拟时钟。所有投递与对账都在本机，没有运营账号授权。

受管 Firefox 的到点演练在「任务管理」分别开关「X 短帖 · 本机到点演练」和「X Articles · 本机到点演练」，两项默认关闭，仅在启用隔离站点的工作台可操作。每篇仍须单独放行，时刻和截稿按该稿放行单；关闭后停止新提交，已经记下提交意图的只对账。过窗后即使重新开启也不会补发，正式账号的人工排期不受影响。

「经营」并列展示 GSC 和 Bing 原档、X 观察、夜审旧台账与真实周报。没有明确发布时间的 X 样本保留观测数值，但不进入同龄比较；回关未知只待核。在选题登记反馈与复查日：真实观察要给原公开稿件和同条归档原件；模拟反馈要给同选题、同渠道的已确认任务及回执。在「经营 → 选题复查」可跳回原选题。

## 资讯晨班状态

正式晨采仍由旧系统执行。已有当天正式原件时，常规 `morning start` 仍显示 `legacy_observed`，不会并起正式班。Swe2 专项不在范围内。

档案导入按事实卡 ID 和内容保存首见与增量，同批重入不重复进本地收件箱。Rust 晨班入口也可启动 W1 静态来源切片：逐条保存原件和停点、边读边入「收件箱 → 采集原件」。遇限流、拒绝、验证或结果未知不会自行重发，同源停住不挡独立来源。原件标为待核，不算新的已核事实卡。论坛、其余 W1 和 W2 仍未迁移，下面的 X 单列观察也不等于接管 X 晨采，整班始终报部分。

回环可用 `morning start --date <业务日> --db <state 下独立目录的库> --public-plan <独立计划> --public-fixture`。结果未知时先 `morning reconcile-public`，再用 `morning resume` 及原计划起独立来源；监看退出但执行器还在时用 `morning adopt`，无需再启动。真实只读观察用独立状态库和 `--public-observe --grant <当日授权回执>`：限一条当日原队列已证可读的公共 URL，不加入正式排期。正式切片另外要求旧端唯一运行权已交接。

W1 沿用工作台现有时钟。正式原服务获准使用 serve --w1-native 后，现有时钟在北京时间 07:30–07:45 期间开班一次；同一入口可由采集岗通过 POST /api/days/:date/morning-w1，提交 {"action":"open_round"}。有真实旧开班原件时优先沿用；没有 Python 清单时，Rust 从官网注册表、免费领/比价目录及可核快照选源。记录实际选源时间、输入指纹，在原 SQLite 中一次冻结网址组、来源成员和队列 SHA。开班不发网页请求。缺过点的开班材料不事后重造；旧端 07:30 之后的刷新清单不冒充开班。

GET /api/days/:date/morning-w1 读取冻结的队列、逐组原件和当前停点。同一入口 POST {"action":"import_archive"} 会在 Rust 冻结队列上补取已落盘的本日回执，保持原网址组、成员、领取和交接记录；它只读原文件，不发送请求。比价补充页只在开班前已有保存原件时参与开班；开班后出现的新网址不追加到本班冻结队列。目录第三方盘点仍归目录负责人，账号或客户端入口仍不进 W1 公共请求队列。

W1 原件的 `/api/days/:date/native-material/:id` 默认返回可归档的 UTF-8 文本，gzip（包括早期未保存编码标记的 gzip）和带编码记录的 deflate 在读取时有界解码，不执行 HTML。校验原始 SHA-256 时使用同一链接加 `?representation=original`，下载原始字节；`X-Yangmao-Original-SHA256` 两种表示都指向入库字节。其他编码、损坏或非 UTF-8 正文默认返回 415，可按原件下载，不混入明文归档。

归档索引或复用记录指向的文件须核对来源与观察时间，才能当作实际读回。先前明确拒绝的原件即使在当天索引写成前也会挡住相同网址；显示、同意让出、领取和发请求前都核对。仅有索引摘要而找不到原件时标待核，不报已读或已确认停点。

正式来源默认由原采集持有。实际交接时，原采集先停止该组并从自己的执行清单排除，再在该班 `first-pass/morning/w1-native-release.json` 登记：`date`、`workflow: information-morning`、`lane: W1`、`role: 采集`、`previous_owner: legacy-w1`、`next_owner: yangmao-ops`、`released_by`、`released_at`、`legacy_stopped_for_groups: true`、`queue_sha256`、新让出的 `groups: [{url, source_ids, markers}]` 与仍由原班持有的 `legacy_remaining_urls`。接手需经正式运行权交接并启用同实例的 W1；`accept_release` 对照原队列核分割，`claim` 由采集岗按该组 ID 领取。缺件或凭证未确认时不请求。读回的网页原件进入「收件箱 → 采集原件」，逐组停因和原件链接可从同一路由读回，待采集核对再进正式选题池。

整班移交使用同一个 `w1-native-release.json`，不另设开关。统筹和原采集在旧 W1 首次选源前先确认旧派发已停、无在途，并登记 `scope: "whole_round"`、`phase: "reserved"` 和空的 `legacy_remaining_urls`，暂不填队列指纹、执行组或留置组。旧端正式入口和选择器从此停 W1；工作台沿用原时钟冻结队列，这一步不需要等待 `accept_release`。随后在同一文件写 `phase: "release"`，补准确的队列指纹及全部网址成员：可执行的放入 `groups`，有停点、已有回执或读取器不支持的放入 `parked_groups`。`accept_release` 核实完整覆盖与留置证据，工作台入账后才可领取可执行组。

旧端仍按原流程办理论坛和 W2，只在接收凭证与工作台账一致时将 W1 标为 `handed_off`，覆盖到哪里须看工作台回执。部分让出、归属不明和无法读库都不据旧清单继续派发。11/29 的临时脚本依赖正式选择器成功才会发出首次比价请求，并在刷新后再次依赖它；已持有清单的旧进程、直接调用网页的临时脚本和人工打开网页不受新判断自动控制，正式交接前须停止这些旧入口。详见原采集的 `skills/yangmao-intake/references/first-pass.md`。

到点自动承接：原采集停止指定业务日旧 W1、确认无在途后，可在班前签一次同一文件，沿原预留字段另加 `"dispatch":"automatic"`。`released_at` 是实际签署时间（含时区，早于指定业务日北京 07:30）；整个文件不含队列 SHA 或网址组，不要在开班后覆盖它。获准的原 `--w1-native` 时钟在 07:30–07:45 窗内实际选源、冻结并写独立接收回执，原始授权 SHA、实际队列 SHA 和逐组处置均可核。仅有同 URL 的历史成功原件且其中身份标记可核的组会自动领取；旧停点、已读、证据不足、读取器不支持分别留下处置，不发请求。没有授权的日期不自动接手；错过窗口只记录缺口，不补跑。到请求前还会复核原授权和停点，已发送但结果未知仍只对账。

班前从 `GET /api/days/:date/morning-w1` 的 `automatic` 可见 `scheduled`、签署人与时刻；接收后是 `accepted` 并显示自动领取/留置数量及实际接收时间，逐组真实结果在 `groups`；未开成是 `missed_opening`。任务管理晨班项 `w1_automatic` 同列今天、明天和近期回执；这些状态只属于 W1，不改变论坛、W2 或视频的开关。

W1 长期归属和真正的班次开关在 `/api/task-admin/morning_w1`，固定北京时间 07:30。新端有原执行器且已确认原采集停止派发、无本班未决后，提交一次 `{"action":"set_w1_ownership","owner":"workbench","confirmed_handoff":true,"effective_day":"YYYY-MM-DD","actor":"实际责任人","reason":"交接依据","expected_version":0}`。`expected_version` 用任务实际返回的 `version`；0 仅用于从未配置。归属与开关按生效日逐班读版本，记同一 `task_config_events`，每笔保留前后决定。尚未开班的生效日可订正；不能越过较晚的待生效安排或改已经开班、领取和已交接的旧业务日。单日交接文件优先，旧文件和回执留在原处。

关闭或恢复工作台日常班次使用 `{"action":"set_enabled","enabled":false,"effective_day":"YYYY-MM-DD","actor":"实际责任人","reason":"原因","expected_version":1}`；参数 `enabled:true` 恢复到点领取。关闭时执行权仍归工作台，旧端即使工作台服务下线也不会补跑。真的交还时，原岗确认唯一执行者和未决处置后，再用 `set_w1_ownership` 指定 `owner:"legacy"`、实际生效日、责任人和依据。此前日子的归属、已读和未决单留史；对同一天绝不重派。

`GET /api/task-admin` 的 `morning_w1` 项返回 `w1_control.{current,latest,engine_running,today,tomorrow}`、现有 `version` 和固定 `schedule`；实际运行/漏班/关闭从 `/api/task-admin/morning_w1/runs` 查，配置从 `/api/task-admin/morning_w1/config-history` 查。排班生效与实际接收是两件事。宿主启动及每日过开班窗口时补记漏班，只核本地回执，不补发；已跨日未发送的组留未读，曾发而结果未知的组只对账。

复用快照、实际读到、部分读到、访问停点、未读与证据待核分别保留。前班未解停点即使当日还未写索引，仍会阻止相关来源交接和请求；刷新不能把既有回执变回待抓。当前版本未切正式来源。

X「AI 前沿」单列观察使用相同的晨班任务入口。由获准的现场操作者在原 `yangmao-intake` Edge（9368）确认无已知访问停点、已存在唯一名单标签且位于顶部。确认监听者的命令行 `--user-data-dir` 是原专用目录，再在独立库旁保存 UTF-8 计划：

```json
{
  "date": "2026-11-28", "list": "2082851520417255750", "port": 9368,
  "browser_pid": 12345, "browser_birth": "<该 PID 的 StartTime.ToUniversalTime().ToFileTimeUtc()>",
  "target": "<原名单标签在回环 /json/list 中的 ID>",
  "profile": "yangmao-intake", "operator": "<获准的唯一现场操作者>",
  "valid_until": "<本业务日现场交还时刻，ISO 8601 含时区>"
}
```

从项目目录运行 `yangmao-ops.exe morning start --date <业务日> --db <state 下独立目录的库> --x-plan <原计划> --x-seconds 240`。用 `morning status` 读尝试和 `x_receipt`。若获准从唯一、已指定的空白标签起步，计划加 `"start_blank":true`，首次尝试才允许一次导航。若首次返回「原首跳待核」且没有平台停点，`morning recover-x-start` 仅在同文档有 200、时点相符并实际读到正常帖子时保存首批，不发导航或滚动。停在 `slice_budget` 时，保持原标签、页面和位置，再使用同样参数把 `start` 改为 `resume`，同一任务接续已存视口。窗口按北京 07:30 回看 24 小时；只有连续普通帖支持的旧尾才算该列完整，历次缺口另查。每次接入持有原互斥锁，至少等 30 秒，不刷新、不启动浏览器。若浏览器或访问状态不明，保存已有读数并停：动作未确认时不重放；429 保存 `Retry-After` 或至少一小时的下次检查时间，到点不自动请求。

原件可在独立实例「收件箱 → 采集原件」查阅，失败和部分回执也保留在库旁的 `morning/<业务日>/`。`checks/morning_x.py` 启动临时回环 Edge，复验同页接续、真实 HTTP 429、断页和原件读回；旧 11/28 名单原件另校验原 141 条去重与可接受的时间边界。

一次性近时验收：对隔离库启用 `serve --morning-clock`，再用 `morning schedule` 替代上述 `morning start`，并加 `--at <同日带 +08:00 的时刻>`。这只登记任务，由 Rust 服务根据真实墙钟领取；`morning status` 的 trigger 和 started 分别显示计划与实际，并可查回执。不修改系统时间、Windows 任务或现行晨班。

```powershell
.\target\debug\yangmao-ops.exe morning status --date 2026-11-28
.\target\debug\yangmao-ops.exe check restart
```

Rust 用业务日键领取任务，记调度进程与执行器各自的 PID、Windows 创建时间、尝试和结果。调度进程退出但执行器还在跑时，`morning status` 显示 `monitor_missing`；`morning adopt` 重新监看同一进程。部分结果退出后续作沿用原业务键；结果未回传则先读回原件。这些路径在本机独立 Rust 演练中验证，尚未以正式晨班验收。

## 社媒总览接口

`GET /api/social-overview?date=2026-11-29&days=7` 是总览与平台明细的同一个只读入口。`date` 省略时取北京时间今天；`days` 支持 7、30、90，包含结束日。结果按界面约定顺序返回 `x`、`bilibili`、`youtube`、`wechat`（视频号）、`douyin`、`xiaohongshu`、`wechat_official`。沿用原有业务 API 处理选题、稿件、排期、台账和任务设置。

待办独立读 `GET /api/role-work/open`。它按原业务日列出跨日未结原单，包括没有素材快照的业务日，不受总览日期筛选影响。每项有 `id`、`day`、`assignee`、`recipient`、`state`、`next_action`、`next_role`。待领取和待交付归执行岗，`delivered` 是待接收岗签收，`received` 不进入待办。总览链接使用 `href`（`/?date=原业务日&view=work&task=原单号`），由原任务页定位 `task`；`detail_url` 可直接读同日同单的完整记录，已签收仍可查，日号不匹配返回 404。领取、交付、签收继续使用原业务日的原写入口。

- `account_metrics[].latest` 是窗口内最近一笔有出处的账号观察；`points` 是实有观察时刻和数值，不能插造缺日。样本足够时，`change_between_samples` 表示首尾两笔之差，`change_from` 是首笔；不能当作完整时窗的粉丝净增。没有记录时值为 `null`，实测零仍为 `0`。
- `works.items` 是窗口内已核原帖；`no_new_in_observed_scope` 只限所附原班证据的日期和范围。没有范围依据时返回 `unknown`，后端未接入的平台返回 `not_integrated`。`work_metrics.observations` 是单作品采样，附作品 ID、原名、来源、数值/单位和观察时间，可在 `work_metrics.works` 对到标题、期次、实发时间。历史原件只有约时的，`observed_at` 为空，可显示 `day`，不能合计为每日平台总量。
- `work_metrics.creator_state` 区别后台样本、无后台样本、未接入；账号公示数及作品公开计数不算后台采样。B 站创作中心的稿件列表与数据分析分开留样，`runs[].surfaces` 分别记录结果；详情失败不撤销同期列表读数。历史公开归档的 `artifact` 是项目运维原件名称；新库内样本可用响应中的 `original_url` 查原件。
- 本工作台新版本持有的 B 站共享统计标签，可用 `POST /api/video-metrics/bilibili/release` 交还，JSON 正文是该版本同一实例刚返回的 `managed_tab.window` 和 `managed_tab.context`。身份不符、旧实例无法移交、重复关闭或存在未知标签时拒绝；不启动新的浏览器来交还。原采样入口和原有账号停点继续生效。

`python -B -X utf8 checks/social_overview.py` 用正式库的只读副本及原运维档案验证总览，用独立目录对照实测零的编码；不访问公网、不改现役班次。

## 定向复验

`python -B -X utf8 checks/replay.py` 使用独立浏览器和 `state/` 下新的隔离目录，核对 11/28 的真实归档及双稿。浏览器回归需要本机 Playwright 与 Edge。

`yangmao-ops.exe check restart` 启动独立 Rust 执行器，在它运行时终止原 Rust 调度进程，再由新的 Rust 调度进程认领，最后核对同一执行器、同一次业务触发和结果原件。它使用本机 Win32 进程接口，不调用 PowerShell、Python 或旧采集器。两条检查均不访问在线来源。

模拟发布回归使用单独的运行目录，避免替换正在验收的实例：

```powershell
cargo build --locked --offline --target-dir target/workflow
npm run build:legacy -- --outDir target/workflow-ui
python -B -X utf8 checks/simulated_release.py
```

②–④ 当前版本的分层复验：

```powershell
cargo build --locked --offline --target-dir target/loop
npm run build:legacy -- --outDir target/loop-ui
python -B -X utf8 checks/operations.py intake
python -B -X utf8 checks/operations.py delivery
python -B -X utf8 checks/operations.py insights
python -B -X utf8 checks/public_read.py
```

`operations.py all` 也可顺序跑三个检查并写同一份回执。检查使用私有隔离库和回环浏览器，不产生正式发布、关注或取关。仍待外部验收：真实 Rust 晨班、实际平台草稿二审/排期/链接读回、实际关系动作与完整一周的新同龄观察；现役线路不切换。

原生晨班接线版复验（不读公网）：

```powershell
cargo build --locked --offline --target-dir target/morning-joined
npm run build:legacy -- --outDir target/morning-ui
python -B -X utf8 checks/morning_public.py
$env:YANGMAO_OPS_TEST_BIN=(Resolve-Path 'target/morning-joined/debug/yangmao-ops.exe').Path
$env:YANGMAO_OPS_TEST_ASSETS=(Resolve-Path 'target/morning-ui').Path
python -B -X utf8 checks/operations.py all
```
Windows 正式宿主：由维护人在同一登录用户下，用 PowerShell 7.5+ 将 `scripts/workbench-host.example.json` 单独保存为固定路径的正式宿主配置。`user` 按 `[Security.Principal.WindowsIdentity]::GetCurrent().Name` 填写；绝对数据库路径、关系班参数和获准业务开关沿用现役。样例按现役手工启动参数保留关系日历，不开启 W1 或新增视频读取，也不启动 X。正式 W1 或视频执行权有交接后，才在受控维护时启用对应配置。

安装和维护使用同一个入口，例如在维护协调后执行：

```powershell
$cfg = 'J:/PigeonYang/yangmao-ops/state/runtime/workbench/host.config.json'
$hostEntry = 'J:/PigeonYang/yangmao-ops/scripts/workbench-host.ps1'
& $hostEntry -Action Install -Config $cfg   # 只注册现有用户登录任务
& $hostEntry -Action Start -Config $cfg     # 旧实例由持权人正常退出后再开始托管
& $hostEntry -Action Status -Config $cfg
```

任务名 `Yangmao-Workbench-Host`。指定用户登录后以普通权限运行；宿主不结束已有监听进程，端口被占时只等待。服务以正式库持有单实例锁。意外退出，包括未进入维护时的正常退出码，按 5 秒起、最多 60 秒的间隔恢复；Windows 任务计划负责宿主进程自身失败的有限重启。维护用 `Pause`，确认日志出现 `maintenance_stopped` 及旧宿主结束后再替换二进制或配置；`Resume` 恢复。退役先 `Pause`、等原进程退出，再用 `Retire` 注销该任务，保留库和日志。旧版手工起的服务不会读取维护标志，首次切换仍由原操作人正常关停。

宿主日志在 `state/runtime/workbench/host/events.jsonl`，每次子进程的标准输出和错误在同目录的 `*.out.log`、`*.err.log`。只读 `GET /api/workbench-host` 返回 `managed`、`state`、`service_pid`、`started_at`、`recent_events`；停机时应直接查本机日志。既有已接管班次继续从「任务管理」查看离线错过和中断记录；W1 的独立状态在同页晨班的 `w1_automatic` 字段，资讯的其他通道仍按原执行者记录。

论坛和 W2 可按来源交给同一 07:30 时钟。宿主配置中的 `forum_w2_native` 默认为关闭。维护人启用后，也只会读取由原采集岗在开班前明确让出的来源。签署格式、允许来源与旧端停止条件见原采集交接指引（仓外历史路径：`../yangmao-web/skills/yangmao-intake/references/first-pass.md#论坛与-w2-的单日逐源交接`）。论坛/Reddit 九条受管来源也可登记版本化持续归属；持续归属只对尚未开班的未来 07:30 生效，单日签署原件优先，不能追溯授权当天。首次认领窗口为北京时间 07:30–07:45；此后不补认领。W2 等同一天 W1 有实际处置；不影响 W1 归属或开关。

`GET /api/days/:date/morning-round` 给出归属、冻结参数、逐源回执及原件编号；收件箱的「晨班来源回执」指向同一处。原件走已有 `/api/days/:date/native-material/:id`，并区分首批、后续原件、停读、部分和未读。导航意图先落库，失回执时保留意图和此前原件，只对账。论坛目前只按实见链接有界读取；Linux DO 还没有活动排序及滚动满窗证据，V2EX 仍不因旧帖宣称完整。Reddit 保留列表和可见专题样本，HN 只采样 newest；常规搜索没有独立读取器，仅收已核的当日原件。生产采集需要工作台登记并持有相应 Firefox profile；当前论坛、Reddit 入口只接受独立且空闲的登记配置。

运行参数用 `GET /api/task-admin/morning_forum_w2/parameters` 查看最新版本、范围和历史；同一路径 `PUT` 接受 `{"action":"save","expected_version":0,"actor":"实际办理人","reason":"依据","parameters":{"request_interval_seconds":4,"reddit_topic_limit":3,"forum_page_limit":96,"forum_topic_limit":140}}`。恢复默认将 action 改为 `restore_defaults` 并省略 parameters。开班冻结值和版本，修改仅影响下一次未冻结的业务日。参数不能扩大单节点预算、解除访问停点或改变交接归属。

## 版本与发布

本仓库采用语义化版本，版本真源为根 `Cargo.toml` 的 `package.version`（`package.json` 与 `desktop/Cargo.toml` 同步位次），配置见 `.releaserc.yml`。浏览器扩展有独立版本序列（`browser-extension/manifest.json`，当前 0.3.x 线），与主版本号各自演进、互不联动。

发布流程遵循 [docs/versioning-discipline.md](../versioning-discipline.md)：

1. 每次生产换装（服务端 exe 或扩展 SW 字节上线）递增补丁版本：同步更新版本文件与 `CHANGELOG.md` 顶部段落（按 conventional commit 类型归节：新功能/修复/文档/重构/性能优化），打 annotated tag（`v` 前缀）推送私服 origin。
2. 日志条目写清什么修复、为什么、对应在产证据（exe sha256 前缀、扩展 BUILD_ID 戳、验证结论）。
3. 结构性能力变化（新通道、新管线）升中版本；破坏性变更升大版本。
4. Windows 安装包的构建内核位于 `desktop-packaging/`，编排层位于 `packaging-runner/`，统一从私有主仓 `PigeonAI-Yang/yangmao-ops` 读取构建输入和发行资产；旧仓 `yangmao-workbench` 仅保留为历史安装版兼容地址。安装包体系与服务版本各自演进，具体发版须按发布授权执行。

当前版本：**v0.3.0**（2026-12-17）。历史与明细见 [CHANGELOG.md](../../CHANGELOG.md)。
