# X 长文薄壳发布链（tools/x-article-publish）

移植自 J:\PigeonYang\yangmaofabu 的 X Articles 发布引擎（lib/engine.js + lib/md.js 逐行照抄），
外加薄壳五步直线执行器。需求书：yangmao-web/docs/operations/2026-12-08-x-article-publish-rebuild-requirements.md。
站长拍板 2026-12-08：粘贴核对核心逐行照抄旧代码，只允许两处已实测的最小修补
（中文界面文案映射、文字粘贴确认判据改文本实核），其他一个字不加。

## 五步薄壳（publish-article.mjs）

开新空白草稿 → 装稿 → 逐字核对（失败即整篇放弃重来，不修中途状态）→ 点发布 → oEmbed 核验。
核对失败 = 本篇作废落账，不存在续办/形状/快照/次数授权概念。

## 运行依赖

- Use only the live workbench-selected Chrome instance. Do not start a dedicated browser or supply a debugging port. Without a verified binding the CLI refuses to operate.
- node ≥ 20（用了 WebSocket 全局、import），实测 node 24
- python ≥ 3.10（materialize-from-db.py / record-ledger.py；sqlite3 标准库）
- curl.exe（oEmbed 走代理 127.0.0.1:17890，国内直连超时是已知事实）
- ops.sqlite3 路径 J:/PigeonYang/yangmao-ops/state/ops.sqlite3（日常工作台固定路径）

## 用法

### 文件交付包一键转换（canonical file delivery，Issue #194）

文件交付目录的规范输入：

```
FINAL-TEXT.md          # 首个 H1 = 长文标题；正文图片用交付目录内相对路径
cover/cover-21x9.png   # 也接受同规格 jpg/webp/gif
images/                # 正文图；只在 FINAL-TEXT.md 被引用的图会进入发布包
hook-x.txt             # X quote 引流钩帖文案
```

一键转成薄壳链 canonical 发布包：

```
node tools/x-article-publish/final-text-to-note.mjs J:/PigeonYang/yangmao-assets/longreads/<day>/<slug> [输出目录]
```

缺省输出目录就是输入目录；产物固定为 `note.md`、`images/`、`quote-copy.txt` 和
`file-delivery-report.json`。转换器会抽掉正文首个 H1 并写入 frontmatter title/cover、
把封面复制进 `images/`、规范本地图片引用、复制 `hook-x.txt` 为 `quote-copy.txt`，
并用 `md.js parseNote` + `managed-shell material()` 做发布前 round-trip 校验；缺标题、
缺封面、缺钩帖、远程图片、交付目录外图片或图片文件不存在都会非零拒绝。

`publish-article.mjs` 发布后仍按既有链自动调用 `quote-post.mjs`：优先读
`note.md` 同目录 `quote-copy.txt`；若同目录只有 `hook-x.txt` 则兜底直读它；
`--quote-copy` 仍可覆盖，`--no-quote` 仍可整段关闭；但跳过钩帖不是交付完成，
台账会按 `quote_hook_missing` 落 `awaiting_reconciliation` 待人工裁处，CLI 也以
退出码 8 拒绝把这次交付报成成功。

```
node tools/x-article-publish/publish-article.mjs <输出目录>/note.md --mode production --fact <fact> \
  --day <day> --rev 1 --digest <current_fingerprint> --task <publish单task>
```

### 工作台签发库提取路径

```
# 1) 签发库提取 material（blocks/cover/images，复刻服务端 article_delivery.rs 语义，带权威自检）
python materialize-from-db.py J:/PigeonYang/yangmao-ops/state/ops.sqlite3 2026-12-08 D-20261208-0002 1 material.json

# 2) material → Obsidian 笔记 md + 图片写盘（round-trip 自检不过即拒输出；
#    文本块逐条 exact 比对，inline 图数量与锚位一致；hr 等无文本块是报告明示的合法省略）
node materialize.mjs material.json outdir/

#    块内软换行不是新正文块：materialize 把它序列化为 Markdown 行尾硬换行（`\`），
#    md.js 往返还原为同一段内 <br>/`\n`；连续同类 ul/ol 项之间不插空行，
#    避免一个有序列表被拆成多组重新编号。行内 strong/em/link/code 显式序列化；
#    em 首尾空白留在 * 外侧，未知 kind、无效 link 或不能安全往返的边界只保留原文，
#    绝不生成空链接。

# 3) 发布（production=真稿留网并自动落账 x_local_dispatch；手工直跑 carrier=x-article-publish-shell）
node publish-article.mjs outdir/note.md --mode production --fact D-20261208-0002 \
  --day 2026-12-08 --rev 1 --digest <current_fingerprint> --task <publish单task>
```

落账分两段关门：长文在网后先把同一 dispatch row 写成 `awaiting_quote_closure`
（手工补账新 row 才是 `carrier=x-article-publish-shell`；工作台排期 row 保留
`carrier=article_workbench` 与原 due/granted），quote 钩帖闭环后 `update-quote-ledger.py`
才结算终态。文章+钩帖齐且封面实读通过 = `published`；封面缺陷、钩帖缺失/未知或
闭环中断 = `awaiting_reconciliation`，属于事故待裁，禁止自动重试。发布后不做公开逐字回读——
编辑器只读核对是正文完整性最高证据（CTO 裁决 msg_076c8cacdd29），oEmbed type=rich+author
正确即公开判据终态。

工作台排期自动派发不复制本引擎：`x_dispatch` 时钟只在 row 到点且受管 Chrome 活实例在线时
原子把 `ready_for_browser` 改成 `shell_dispatching`，随后异步按本目录同一三段命令
（materialize-from-db.py → materialize.mjs → publish-article.mjs）执行。缺 quote 钩帖文案
不能排期；执行准备失败写 `blocked`，其中 direct 排期行的 `stage` 为 `workspace`/`materialize`/`package`
且未写 intent/payload/post 时，canonical 补发入口是原发布单 article_workbench `retry_direct`；`publish` 阶段退出非零走后
`awaiting_reconciliation`，但 `publish-evidence` 最新一份 `ok=false` 且 `stage` 仍是
`create`/`load`/`client_verify`/`server_verify`（尚未点发布）且无 `postUrl`/`postId` 时，`retry_direct` 同样受理并沿原行补发；
`stage='transport'` 的未领取 result 409（`reason` 为 `local_result_article_shell_result_409_<digits>ms`、`steps=[]`、
`70000≤elapsed_ms<120000`、无 `postUrl`/`postId`）也按同一未提交形状受理；过短/过长、非空 steps、submit 超时/回执丢失前缀和其它 transport 错误仍按结果不明拒绝。
未提交即过窗的 direct `missed` 行（`reason='window_elapsed_before_submit'`、`intent/payload/post` 全空）也可由 `retry_direct` 沿原行重排
（只重置同一 dispatch row 的窗口，不新增行）；提交后任何未知都写 `awaiting_reconciliation`。

Create 阶段不是盲点重试：薄壳先扫描 create home 草稿 ID 基线并要求其连续稳定、create 控件 exactly-1；nav 自链与同页 compose/articles 链接不算创建控件，点击分支/target 留 outcome.createClick 证据；点击后有界等待编辑器 URL。网络账本覆盖 `x.com`/`api.x.com` GraphQL。创建 mutation 已 2xx 但前端未跳转时，只有 exactly-1 个点击后 snowflake 新 draft 出现在列表才接管；8–20 秒窄窗口内无文章写入且无 pending 创建 mutation、控件身份连续稳定时最多补点一次 create。其他 `no_editor` 都是未提交失败，不写稿、不点发布；`createWait`（含末轮 URL、alert/toast 与 mainCandidates 快照）证据随 outcome/publish-evidence 留账。孤儿草稿不自动复写，恢复走 `retry_direct` 新建草稿或人工只读对账。封面裁剪兼容 X 嵌套 dialog shell，但只在裁剪链归属明确、启用 Apply/Done/Save/Confirm exactly-1 时点击；独立兄弟 dialog/多候选不点。`cropSeen` 只认裁剪链，瞬态非裁剪弹层不永久死锁；dialog 未关不放行，关闭后封面稳定可继续；已 applied 后只读 dialogScan 复核，不重复点击。apply/buttons/dialogTitles 与末轮 final 证据写入 `coverUpload`。

正文装载不是单次命中即放行：每段 HTML 逐字命中后再静置 2 秒并连续两次读取一致；回滚或读数不稳按同一 `attempt <= 3` 补贴，完整回滚等同零插入，不用 undo 吃前序正文。每次 `pasteImage` 前先核验 `loaded` 前缀并把 `expected/actual/diff` 写 `imageEvidence.before`。段前缺失报 `pre_image_text_reverted`，插图后缺失才报 `image_changed_text`；只要 publish-evidence 仍是 `stage=load` 且无 `postUrl`/`postId`，两者都仍是未提交失败。

`server_verify` 不得并发打开两个同草稿编辑标签。`client_verify` 通过后薄壳先等待编辑器内容与文章写网络空闲稳定（`autosaveWait`），确认关闭旧 `main`（`serverVerifyClosure`；关不掉报 `main_close_unconfirmed`），再让唯一探针标签打开 `draftUrl` 做服务端回读。探针通过 `missing=0 && mismatched=0 && title_ok && cover_ok && imgs` 后直接被收养为后续 publish 的唯一 `main`（`serverVerifyTabId`）；发布前仍必须在同一标签页复验（`postServerVerify`），失败报 `post_server_verify_main_mismatch` 或 `post_server_verify_cover_missing`。该复验是 fail-closed 闸门，任何缺失都不点发布。

排期行的来源不由本引擎区分：原发布单对已办旧装版的稿件用 `schedule`，对已审定但从未
办旧装版的稿件用 `schedule_direct`；两者都写同一条 `x_local_dispatch`
（`carrier=article_workbench`），`schedule_direct` 的行没有 `firefox_article_work`
记录、`object` 记哨兵 `direct:article-workbench`，薄壳链照常新建草稿并闭环钩帖。

## 反模式硬约束

严禁 GUI/DevTools 手贴脚本、点屏幕或抢焦点绕过 `publish-article.mjs` + `/api/article-shell`；
缺规范转换工具立即停下上报。长文发布唯一通道是受管扩展 + 本目录 CLI；人工浏览器操作只会制造
未落账、未核验、不可幂等恢复的孤儿帖。

## 封面核验规矩（B-014，2026-12-14 起强制执行）

事故：外挂大合集装版 verify 报 cover_ok=true，发布后文章在网无封面——前端编辑器
「移除照片」按钮只证明客户端本地选中过图片，服务端保存失败时它照样存在。
规矩两条，都在 publish-article.mjs 里硬执行（cover-verify.mjs）：

1. 装期：cover_ok 只认服务端持久化证据。旧编辑页关闭后，唯一探针/发布页从
   服务端草稿水合并读 state+texts；还能看到的封面与正文只可能来自服务端草稿。
   服务端封面缺失按 `server_cover_missing` fail-closed，整篇放弃、非零退出，
   绝不带病发布。
2. 发布后：必须实读在网文章页首图——twitterArticleReadView 内
   pbs.twimg.com/media/ 图片出现在 twitter-article-title 之前即封面在网。
   读不到封面（missing_live）或页面核验不了（unverifiable）：台账照写保幂等闸、
   钩帖停发、退出码 7 交人工走「编辑文章」补封面（URL 不变，12-14 实证通道）。
   故障场景用 checks/article-shell.test.cjs 离线验证。

## Managed article transport

Use the paired extension (r57 or newer) and the matching workbench service. The CLI
submits Markdown and media to /api/article-shell, never JavaScript or a debug port.
Add --verify-only to create and verify a fresh draft without publishing, quoting or
writing the dispatch ledger. Provide a full 64-character SHA-256 digest.
Before the final click the service creates a durable submission marker. If the
result is uncertain, inspect the original post and receipt; never force a retry.
The optional quote runs after ledger confirmation and has a separate receipt. This is a live draft action, not an offline test.
Within the extension alarm, an empty following-scan probe settles before the article
gates are evaluated; only a scan that is actually executing blocks the editor
foreground lane.
The editor stays open if there may be unsaved changes. A transport interruption
after confirmation is unknown: do not retry or reuse a draft.
The old CDP harness and --tab / --reuse options are retired.

### Expired intent cleanup

confirm 时建立的 intent 文件是永久幂等闸；确认失败的预留不会自动回收，
同 quote/article 会被永久挡住。本地维护入口：

```bash
# 只诊断，不动文件
node cleanup-intent.mjs --intent-key "quote:2133618836264059244" --dry-run
# 人工核实无在网帖/无活跃提交后才可真释放，attest 依据写入 audit.jsonl
node cleanup-intent.mjs --intent-key "article:2026-12-17:<fact>" --attest "已核实"
# 历史「点击结果未知」receipt 必须再加显式操作员开关
node cleanup-intent.mjs --intent-key "article:<day>:<fact>" \
  --attest "已在 X 主页/History 核实无此帖，允许重发" --allow-uncertain
```

服务端只释放「确认失败且过期、无活跃 SLOT、无成功回执」的 intent；
未知提交、提交超时、result 未决默认仍拒绝。确属历史误吞异常或人工已核实
无在网帖时，`--allow-uncertain` 是唯一重发通道，判定、caller、attest 与该
开关全部追加到 state/article-shell/audit.jsonl；已有发布回执、dispatch 记录、
tweet_rest_id 或活跃 SLOT 不因该开关放行。

Regenerate the extension core after editing the source modules:
node tools/x-article-publish/build-extension.mjs
Check it with node --check browser-extension/article-core.js, then run
node checks/article-shell.test.cjs and node tools/x-article-publish/article-blocks.test.mjs
(both behavior suites are also wired into scripts/check-all.ps1 and CI).
