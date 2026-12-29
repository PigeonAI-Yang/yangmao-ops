# First-pass intake entry point

From the project root, the fixed intake owner runs:

```powershell
python -B -X utf8 scripts/yangmao-first-pass.py run --date 2026-11-26 --round morning
python -B -X utf8 scripts/yangmao-first-pass.py status --date 2026-11-26 --round morning
```

`run` reuses the project X command and the forum reader. It works through the required X Lists, Linux DO 福利羊毛, then V2EX 优惠信息、薅羊毛、Google Gemini、分享创造. It skips sources with a verified receipt for this window and holds affected platforms with a recorded access stop, while continuing unaffected sources. No alternate reader, profile or network is used after a refusal. Use the existing source recovery procedure and resume with the same authorized operator after access is confirmed. `status` uses saved evidence only. Exit 2 still means some coverage is incomplete. The receipt's `selection_allowed` applies only to handing off the whole round's topic pool with each source accounted for. If it is false, intake keeps the missing sources open. The daily bulletin follows its own 09:30/10:30 Beijing schedule: send independently verified stories to the writer on time when their evidence is sufficient, even while the round is open. The required X, W1 and W2 receipts still follow their existing rules. Each required forum must have complete coverage, a documented fallback supported by its own original listing receipts, or a real access stop still in force for that platform. A current denial and a hold under an earlier denial are reported separately. A hold means no new read for that node; it does not certify recovery or coverage. A forum never reached and without a valid stop or listing receipt still holds the whole-round topic pool.

Before opening an X list as `@ymtuanlive`, the first pass also reads the active account stop from the local operations workbench database. The round references that stop as `access_hold`; this is not a new list response or coverage result. If the workbench record cannot be checked, leave X paused and continue unaffected sources. A recorded earliest review time is not evidence that access recovered.

The morning window is Beijing 07:30 to 07:30. Requested light rounds use the existing X sample command for the three or four due lists and use each forum's last confirmed window end for incremental reading. A light X sample is labeled as such. A forum without a confirmed prior cutoff remains open; a sample does not establish the starting point. Evidence lives in `docs/operations/runs/YYYY-MM-DD/first-pass/<round>/`, with the aggregate in `receipt.json`.

X Lists use their own intake receipts and the workbench's intake or confirmed account-wide holds. The 11/29 stop #1 observed during article editing remains attached to that workflow; it is not evidence that intake is blocked. A real denial, challenge, or rate limit encountered during intake still stops affected requests on the original route.

For a readable forum, `run` uses that forum's unique tab in the dedicated browser and leaves the other forum's tab open. It follows the visible next link, saves the observed next address with each listing receipt, and opens in-window topics from those listings to preserve their original body and visible replies. The driver processes listings and bodies in small batches, continuing while there is new work it can safely read. If the run stops, resume from its saved cursor and skip verified topic bodies. A batch size is never a coverage condition. A missing timestamp, an unproven listing tail, or unvisited in-window topics remain visible gaps. The four V2EX nodes use the site's visible final numbered page; the known mixed sort precludes inferring the cutoff from older timestamps alone.

If more than one V2EX tab is open, check the local tab list and explicitly pick the tab available for collection. Use its current Edge target ID from `http://127.0.0.1:9370/json/list`:

```powershell
python -B -X utf8 scripts/yangmao-first-pass.py run --date 2026-11-27 --round morning --v2ex-target F6A9EBBC4F889E96F0286A0BFA4CEC77
```

The example ID was the V2EX home tab in the 17:49 incident; verify it still identifies the intended tab before using it. If neither existing tab is available for collection, replace `--v2ex-target ID` with `--new-v2ex-tab`. That option opens one tab in the same verified `yangmao-forum` Edge profile, keeps the old tabs open, and reuses the new target across unfinished V2EX nodes in this invocation. New receipts record `browser_target_id`. Both options preserve saved cursors and stop before navigation if there is an active recorded denial or a visible challenge in an existing V2EX tab. Closed IDs and IDs for another host are rejected. Without either option the queue still stops on ambiguous tabs.

If a source needs an operator's individual check, the same entry point can also continue that node from the existing reader:

```powershell
python -B -X utf8 scripts/yangmao-first-pass.py forum --source v2ex-gemini --next-pages 1
python -B -X utf8 scripts/yangmao-first-pass.py forum --source v2ex-gemini --topic <id-from-saved-listing>
```

Pass the original `--date` and `--round` when resuming an earlier round. `--next-pages 1` follows the visible link from the first page to the second. The underlying forum reader opens the registered listing to reach the selected page or topic. The first-pass entry reuses a saved page or topic with reply evidence, avoids reopening it on a checkpoint rerun, and keeps relevance decisions with the collector.

Record a separate verdict per node. A completed window needs (1) consecutive listings from the head to a demonstrated boundary, (2) a usable activity time for every ordinary topic (review any undated pin separately), and (3) a disposition for every topic active in the window, including older topics with new replies. Do not count the same topic twice. Preserve the available full body of relevant posts, permalink, visible replies and interaction counts at observation time. If the page reports replies but renders none, retain the gap unless the reader records the visible reason. Keep the displayed total separate from the number actually read. Only call replies “top” if the site identifies their ranking.

The driver saves its listings and topic originals in the dated run. For `listing_end`, the final listing receipt itself must show an end marker or identified last numbered page. A lost next button, timeout or blank page cannot certify it. Linux DO may instead use `chronological_cutoff`: each saved batch must belong to this window and show the Activity column set to descending, on the corresponding sorted URL. The final batch must contain two distinct ordinary topics at or before the start. Exclude pinned rows from this time proof. A view-count tooltip or closed-topic notice is not a time.

V2EX's default node list mixes activity dates. On November 26, 分享创造 pages 9–22 yielded 11 distinct topics in the window, including later hits after pages 14 and 15 yielded zero. Short nodes can reach an actual final page. For longer lists, [forum limits](../../../scripts/yangmao-forum-policy.json) set each node's minimum page count, target for verified material and consecutive zero-yield threshold. 分享创造 starts evaluating either fallback at 22 pages; 优惠信息 starts at 12. Missing timestamps do not count as a confirmed zero-yield page. Since December 13 the owner removed all page and topic count allowances: the only cap left is time — linux.do and the four V2EX nodes are separate channels, each limited to one hour per round (the V2EX nodes share one channel clock because they scan serially). Exhausting that hour is a valid `budget_stop` partial, not a failure.

A numbered V2EX page can contribute zero new IDs and still advance the cursor. The saved prior link, actual address and visible page marker must agree, and a page composed entirely of known IDs must show a different set of topics and either a visible next-page link or the real tail. Repeated views, backwards redirects and missing pagination evidence do not advance the cursor. For the 11/27 分享创造 stop on page 7, resume from page 6's saved link in the same owned tab. Do not construct a page 8 URL from the old page 7 receipt, which has no observed next link. Same-window V2EX topics with a saved body-read failure or a mismatched topic destination stay in `deferred_topics`; routine resumes do not reopen them or count them as read.

Each node's `progress.json` links the original listing receipts and gives the verified topic body and visible reply receipts, pending topics, page yields and stop reason. `material_target` needs saved bodies and evidence for the original post or a visible reply inside the window. The receipt reports new posts, old posts with new replies, and cases whose activity type remains unconfirmed separately. `low_return` needs the configured minimum depth and a traceable run of pages with no newly seen in-window topics. `budget_stop` records the exhausted time allowance. These three outcomes can hand off the available material without claiming the whole window. A resumed run starts from the saved cursor and reuses verified bodies in the same window. A larger window or a full crawl of the 1,975-page archive is not part of the daily fallback.

When an access challenge appears, pause requests to that host and preserve its tab and cursor. Intake identifies the actual visible window, checks that a local dialog is not blocking it, then shows the owner the actionable page and asks only for the displayed human step. After the owner confirms, use the same authorized profile, verify a real list and topic, and resume outstanding work from receipts. A working login, one successful click or an engineer's acknowledgement closes neither the window nor the incident. The coordinator checks the next receipt and keeps the missing source visible in the whole-round handoff. This does not delay a separately verified bulletin story.

In `in_window`, use `{"decision":"read","receipt":"..."}` for a relevant topic with original body and visible reply evidence, or `{"decision":"screened_out","reason":"..."}` for a reviewed non-candidate. An empty map is meaningful only after the listing window has actually been proven. Anonymous historical reads cannot close a dedicated browser window. The reader's page count and process exit code alone do not certify coverage.

In the morning, once the W0 sources have a disposition, continue W1 using `w1-queue.json` and the original [official source procedure](../SKILL.md#round-procedure). The selector only lists work. Save the actual reads or stops in the existing dated official index, with the original content linked. Then continue the routine W2 community/search read, preserving the four regular Reddit results in `reddit-morning.json`. Link the HN and routine-search receipts in `<round>/w2-checks.json` under `HN` and `routine-search`, each with `outcome`, `scope`, `observed_at` and a dated-run-relative `receipt`. W2 remains open if any required source lacks evidence. Continue unaffected W1/W2 work even when W0 is incomplete; keep selected-topic research in the second pass.

### Dated handoff of individual morning X Lists

The original collector and coordinator confirm the exact business date, List IDs, and that no old reader has a request in flight. The workbench's `POST /api/x-list-intake` supports a next-business-day `reserve` action with `day`, `lists`, `actor`, `reason`, and `legacy_stopped: true`. Reservation records ownership only. From 07:30 Beijing time, the operator uses the existing `grant` action for that date and those IDs to release the reads. Check ownership and queue status in `GET /api/days/:date/x-list-intake`; check actual coverage separately in `GET /api/days/:date/morning-x-lists`.

自 2026-12-24 晨采起（站长 12-23 定性，CEO handoff msg_3d043cdf845b）：X 六列授单是本岗每天 03:30 的确定性职责与固定第一步，不再向 CEO 或站长逐日请示审批。03:30 预检 CLEAR 后第一时间用既有 `grant` action 把当日六列一次授齐（`actor` 自报采集），随后确认扩展领取并盯六列跑到终态；授单失败有限重试并立即告警 CEO，不等人、不停摆。操作机制（接口、参数、状态查询）全照本段既有规格不变。

The legacy morning runner and direct morning List command read the same official SQLite record. Either a reservation or an existing workbench job bars the legacy reader for that date and ID, regardless of whether the workbench is paused or the job is partial. A known original still counts at its actual coverage. Unreadable ownership stops the affected legacy List for reconciliation; keep unaffected sources running. Light-round samples, W1, forums, and W2 keep their separate ownership.

### 论坛与 W2 的单日逐源交接

只有统筹和原采集岗确认工作台可接相应来源后，才办理让出。先停止当日该来源的旧班派发、重跑及临时直接读取，核实没有未决请求。北京时间 07:30 前，把签署的 UTF-8 JSON 原子保存到当日 `first-pass/morning/native-forum-w2-release.json`。原件需要 `date`、`workflow: "information-morning"`、`previous_owner: "legacy-intake"`、`next_owner: "yangmao-ops"`、`role: "采集"`、实际 `released_by`、带时区的 `released_at`、`legacy_stopped_for_sources: true`、`no_requests_in_flight: true` 和不重复的 `source_ids`。来源可登记 `linux-do-welfare`、`v2ex-deals`、`v2ex-coupon-hunting`、`v2ex-gemini`、`v2ex-create`、`LocalLLaMA`、`ClaudeAI`、`cursor`、`GoogleGeminiAI`、`HN`、`routine-search`。不包含 X 或 W1。

晨班、晨班续读和独立单页命令的晨班收据目录会核对记录；直接打开页面办理 W2 前，采集岗也必须核对同一份记录。已让出该来源就不在旧班读；归属不符先对账，别把接收者尚未认领当成旧班恢复权限。未让出的来源继续由旧岗办。签署后不要修改或删除原件；看 `/api/days/:date/morning-round` 和当日收件箱，确认接收和实际采集是两件事。工作台 HN 最新页采样不替代原有专题检索；常规搜索还没有在线执行器，需要继续做检索的来源留在原岗。

论坛和 Reddit 全量迁入受管 Chrome 后，工作台可用版本化任务配置保存持续归属：只对尚未到 07:30 的未来班次生效，固定覆盖 Linux DO、4 个 V2EX 节点和 4 个 Reddit 板块，不接管 HN 或 routine-search。单日 `native-forum-w2-release.json` 仍优先；持续归属存在时，工作台不再要求每天重复签署同一来源集。持续归属不能追溯授权当天；开班后缺车道的恢复只能走工作台逐源授单。旧端论坛/Reddit 浏览器入口已停止直读，只能回读工作台原件；缺单日文件不再被解释成旧端可以重启这些入口。

For a distinct morning rerun, save W1 in `docs/operations/sources/official/raw/YYYY-MM-DD-redo/index.json` and new Reddit reads in `first-pass/morning/reddit-fresh.json` under the dated run. Use `status --redo` before either file arrives. To explicitly reuse an earlier verified same-day source, put the individual source in `first-pass/morning/reuse-w1-w2.json`, for example `{"w1":{"S01":"sources/official/raw/2026-11-26-morning/index.json"},"w2":{"ClaudeAI":"reddit-morning.json"}}`. W1 paths are relative to `docs/operations/`, and W2 paths to the dated run. The checker labels new reads and reuse per source, retains the actual observation times, and will not substitute an earlier successful read for a new access stop. If the dated run has a `first-pass-morning-run.log` with a `START` timestamp, a new read must be at or after that start.

### Transferring the whole W1 round to the workbench

The original collector owns W1 when the dated release and the workbench's accepted record are both absent and the ownership store is readable. Partial or inconsistent records stop legacy W1 for reconciliation. They do not imply that the workbench received a whole round. `run`, `status`, `--redo` and the official selector report the dated authority and receiver; W0 and W2 keep their own coverage rules.

1. The coordinator and original collector choose an unopened business day. Stop any old W1 dispatch, refresh or recovery entry for that day, including direct temporary readers, and confirm that no W1 request is in flight. Before the first W1 selector or comparison-index fetch, atomically save the existing `first-pass/morning/w1-native-release.json` for that date with `scope: "whole_round"`, `phase: "reserved"`, `legacy_remaining_urls: []` and the same dated role, owner and signature fields as the final release. Leave `queue_sha256`, `groups` and `parked_groups` absent at this phase. The old side stops immediately; a reservation does not authorize workbench requests.
2. The workbench uses its existing W1 opening to freeze the business day's queue. Use the same file for `phase: "release"` and add the frozen `queue_sha256`. Cover each frozen URL with its exact `source_ids` once: put executable groups with their page markers in `groups`, and groups with a verified stop, existing receipt or unsupported reader in `parked_groups`. Keep `legacy_remaining_urls` empty. The Rust `accept_release` action verifies the partition and the parked evidence; the intake operator then claims the runnable groups in the original workbench entry.
3. The old runner reports `handed_off` only when the final file matches the workbench's accepted copy. It never reports this as website coverage. Follow the indicated workbench receipt for readings and stops. If the file or accepted record disappears, differs, or cannot be read, reconcile the same records; do not use an old queue, missing cache, temporary fetcher or another client to restart W1. The existing temporary reader calls the guarded selector before the first index request and again on refresh; a process that already obtained URLs, or a direct HTTP/browser reader, cannot be stopped by an exit code from a different process.

For an authorized automatic day, add `"dispatch":"automatic"` to that day's same `phase:"reserved"` document before 07:30 Beijing time. `released_at` is the actual signing time and can be the prior day. Leave the document unchanged: the workbench clock freezes the actual queue and separately commits a receipt bound to the reservation hash. The old path stays stopped; it reports acceptance only after that receipt matches all frozen groups. The operator does not claim URLs one by one. Groups without verified page markers and existing stops stay unrequested. W0 and W2 continue as usual.

For ongoing W1 ownership, the workbench keeps the dated decision and version in its existing task configuration history. If there is no single-day handoff document, the legacy selector reads that history directly from the official local database before initial selection, redo, refresh and recovery. Workbench ownership blocks legacy requests even while the workbench service is offline or its W1 switch is off; only a dated, confirmed handback returns authority for a not-yet-started day. An existing receipt or unknown result for that day prevents replay. A single-day document, where present, retains priority.

## Morning material handoff to the workbench

The active morning collection round (the single enabled morning-intake automation, Asia/Shanghai) remains the sole collector. Use the Beijing business date and the existing round. Once the dated main pool and community-tool pool have been saved with the first verified batch, import both immediately into the daily workbench. Do this before the 09:30 handoff when the batch is ready; do not wait for unrelated source gaps. Use the same import for each material addition or correction. Missing work stays visible in the first-pass receipt. Do not create an empty business day, open another collection run, or reread websites for this import.

Run from the local workbench repository. Confirm the sole loopback listener belongs to the daily Rust service on port 8774 and uses the canonical database before using its executable. If the listener or binding is unclear, record the handoff as pending and tell the coordinator; continue the verified archive handoff through its existing path.

```powershell
Set-Location 'J:/PigeonYang/yangmao-ops'
$businessDay = '<YYYY-MM-DD>'
$dailyListeners = @(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort 8774)
if ($dailyListeners.Count -ne 1) { throw 'Expected one daily workbench listener.' }
$dailyWorkbench = Get-CimInstance Win32_Process -Filter "ProcessId=$($dailyListeners[0].OwningProcess)"
if ($dailyWorkbench.Name -ne 'yangmao-ops.exe' -or $dailyWorkbench.CommandLine -notmatch '--db\s+"?(?:[A-Z]:[/\\]PigeonYang[/\\]yangmao-ops[/\\])?state[/\\]ops\.sqlite3(?:"|\s|$)') {
    throw 'Port 8774 is not the daily workbench on state/ops.sqlite3.'
}
& $dailyWorkbench.ExecutablePath import --date $businessDay --db 'state/ops.sqlite3'
if ($LASTEXITCODE) { throw 'Import failed; check the actual workbench receipt.' }
$dailySnapshot = Invoke-RestMethod "http://127.0.0.1:8774/api/days/$businessDay"
$dailySnapshot.facts | Select-Object id,title
$dailySnapshot.material_handoff | Select-Object fact,digest,snapshot_revision,recipient,delivery
$dailySnapshot.inbox | Where-Object role -eq '写手' | Select-Object id,fact_ids,status
```

Check the returned date, both pool states, the expected fact IDs and the matching current fact entries. In `material_handoff` the same fact ID and content digest must appear once; a material edit keeps its ID and adds a new version. Confirm the writer's inbox or its "工作台收到的事实版本" view can read the relevant IDs. This proves local visibility, not that the writer opened or accepted them. Record the snapshot revision, new or corrected IDs, and any missing entries in the dated intake receipt. An unchanged import can return `changed: false`; do not import again to force a revision. This is a handoff of archived evidence, not a Rust-native morning acquisition.
