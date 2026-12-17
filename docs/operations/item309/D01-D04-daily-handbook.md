# 日报 D01–D04 岗位手册（候选）

适用期次：从 **2026-12-17** 起的日报候选期。现网 8774 已能读到 `/api/days/:date/daily-production` 快照；本手册对应的岗位页、提交按钮与隔离回放是本 PR 候选能力，部署与岗位切换由站长统筹。历史在制期和已签发期继续走原路径，不因为本手册重派单。

共同入口：工作台「日报制作协作」页，URL `?view=daily-production&date=YYYY-MM-DD`，读口 `GET /api/days/:date/daily-production`，正式写入口 `POST /api/days/:date/daily-production`，签发包缺件预检 `POST /api/daily-package/preview`。GET 已兼容两种形状：正式快照顶层直接返回 `day/status/seq/tasks/...`，页面也接受旧 `state` 包装；缺关键字段时直接显示接口形状错误，不进入无限“正在读取”。页面显示哪版、谁在办、缺什么、下一步；详细制作动作仍走既有岗位 Skill 和命令行，工作台不替代成片审看。所有写请求带 `expected_seq`，先回读当前快照；同一业务动作的 `request_key` 由业务日、动作、岗位、任务号和版本稳定拼出，原样重试只返回当前状态，换内容返回 409，不再用时间戳生成新请求号。换会话时先回读领取人和版本，再续办。

## D01 CEO：从一个真实签发包建单

1. 收到哈基米终审文字包时，先保存她实际交来的消息或附件。岗位页可导入签发消息 JSON 留存件，也可逐项选定明确文件；页面在浏览器里直接计算 SHA-256，并列出每项缺件。登记来源（消息号或附件名）、业务日、签发版次 `daily-vN`、签发依据、重签依据和文件 SHA-256。**禁止用目录里“看起来最新”的文件猜版，禁止全零占位，禁止 CEO 自行签发或改写稿**。
2. 点「建单并派设计与剪辑」。预检有缺件时先补齐，再走正式入口；后端按同一份定版引用生成两张独立岗位单：平面设计师 bot-3 负责封面，剪辑师 bot-8 负责配音对齐、画面、简体标准、X版、繁体YouTube。封面未齐不阻塞无关配音与画面。
3. 页面按画面素材清单逐段列出缺项：主线、工具、社区各第几项，缺的是原图还是已批准文案，并标责任人。缺图由 CEO 协调资料员补采，剪辑师不得外搜替代；缺文案回哈基米重签，剪辑师不得自己补写。
4. 一期只有一条正式派单路径。12 月 13 日事项 288 的三版交付和归档回执显示完成，不重做；12 月 10 日事项 214 取消视频、文字版保留，不补派视频单；12 月 15 日签发包只作为只读回放样本，不在生产补单。

成功回读：`status=制作中`，两张 `role_work` 单均为 `assigned`，`package.revision` 与签发依据一致，`missing` 逐项可读。禁止动作：重复建单、用旧版建单、把发布任务号当来源单、在现网生产补历史单。

## D02 平面设计师 bot-3 与剪辑师 bot-8：并行领取、检查、交付、归档

平面设计师 bot-3 在岗位卡填自己的办理会话并领取，只做当期签发包指定的封面比例与文字版本。读当期签发文字、品牌正式参考和图片清单；逐张亲眼看全图，核对文字、形象、比例。页面按责任岗列出尚未交付的检查点产物，选择真实文件后由浏览器计算 SHA-256 并附检查证据；已交产物不再重复登记。只换一个平台封面时，其它未变化产物继续有效。

剪辑师 bot-8 在同一页面领取自己的岗位单，按 [日报视频 Skill](../../../yangmao-web/skills/yangmao-daily-video/SKILL.md) 和 `tools/daily-video/README.md` 办理：

```powershell
python -X utf8 J:/PigeonYang/yangmao-ops/tools/daily-video/daily_run.py plan   --date 2026-12-17 --revision daily-vN --approved <签发 SHA> --cut cut01
python -X utf8 J:/PigeonYang/yangmao-ops/tools/daily-video/daily_run.py build  --date 2026-12-17 --revision daily-vN --approved <签发 SHA> --cut cut01
python -X utf8 J:/PigeonYang/yangmao-ops/tools/daily-video/daily_run.py preview --date 2026-12-17 --revision daily-vN --approved <签发 SHA> --cut cut01 --review "<实际分镜/审片记录>"
python -X utf8 J:/PigeonYang/yangmao-ops/tools/daily-video/daily_run.py export --date 2026-12-17 --revision daily-vN --approved <签发 SHA> --cut cut01 --review "<实际手机审片记录>"
```

从 2026-12-15 起，核心故事后先免费实用工具精选至少 5 项，再社区资讯与福利速览至少 5 项，最后固定结尾。每项一条已批准文案配一张已核实原图，逐项直切；工具第 5 项缺失就报「工具第5项缺原图」，其余段继续。剪辑师检查成片本身：固定开场、两段交界、最后一条转结尾、简繁文字、当前句下方细线、口播同步、手机可读性；封面由设计师核文字、形象、比例。仅有文件名不算看过。

常规交付回读简体标准、X版、繁体 YouTube 三版 MP4、当期封面、预览、三份闪帧日志及检查回执。页面必须先逐项勾选验收项并填实际依据，漏一项返回 409，不能一键全 true。剪辑师**本人归档**成片与证据，归档位置参照只读核对过的实际格式：`G:/Yangmao-Media/video/2026-12-16-daily/daily-v2/delivery/`，含三版 MP4、SRT、分平台文案、`publish.json`、`episode.json`、五张比例封面和 `YouTube-繁中/` 子目录。归档入口提交当前 `task_id` 和当前领取 `session`，服务端核对剪辑师角色、任务号和领取会话；CEO 代办、错误会话、过期任务均返回 409。归档是交付与存证，**不是发帖，也不要求先取得平台发布回执**；归档后只通知 CEO，通知其他岗位或站长手动发布动作都不由归档触发。

成功回读：两岗状态均为 `received`；页面产物表显示封面、配音对齐、画面、简体标准、X版、繁体YouTube 的文件指纹与同版号；归档证据先落，平台仍按各自结果显示。

## D03 变更与恢复：只重做受影响部分

| 触发 | 失效或待复查 | 保留 |
|---|---|---|
| 签发口播改版 | 先由哈基米重签；依赖该稿的配音对齐、简体标准、X版、繁体YouTube 按规则重做 | 未变化的已核原图 |
| 只换某张图 | 对应画面及引用它的输出与复查 | 未变化口播与对齐 |
| 只换平台封面 | 该封面与嵌入它的版本，如 X 片头 | 不依赖该封面的成片 |
| 会话中断 | 核对 checkpoint 与实际输出是否同版、完整，从首个缺项恢复 | 同版可用成果 |
| 取消视频 | 停止该范围派单和恢复，旧消息不能重启 | 文字版、历史证据 |

登记改版必须用更高的真实签发版次、新的签发依据和新的签发留存件；页面从当前包生成编辑草稿，不自动只增版号，后端也拒绝相同依据或相同重签消息。旧会话迟到提交返回 409，不覆盖新版。取消需站长明确依据，取消后旧载荷不能复活任何任务。每项在隔离库用既有或真实历史文件核对「应该变」与「不该变」两列，不用自动重渲染或真实重发测试。

## D04 按平台分别收尾与独立确认

平台列为 X、B站、视频号、YouTube，各自记录：成片已交、谁负责发布、归档证据、平台结果、平台证据和发布时间。剪辑师先归档，各平台状态为「待交付 / 已交付并归档（未发帖） / 已排 / 待核 / 已确认」；`archived` 是独立布尔字段，与平台结果分开显示。已交付并归档不代表已发帖；已确认只能来自平台证据。

页面把「剪辑师本人登记归档」和「站长登记平台结果」分成两张表单。站长手动发布。平台结果未知、提交意图未确认、回执缺 permalink 时只能标「待核」，待核不影响已登记的归档；标「已确认」必须填该平台的有效发布链接或平台凭据，并按完整 URL 解析核对域名边界、路径和帖子编号：X 为 x.com/twitter.com 的 `/用户名/status/数字`，B站为 bilibili.com 的 `/video/...`，视频号为 weixin.qq.com/wechat.com 的含 `sph` 路径，YouTube 为 youtube.com 的 `/watch` 或 youtu.be 短链。主页、错平台链接、占位域名、域名后缀混淆（如 fox.com）、`x.com.evil.test` 和非数字帖子编号一律 409；已确认后再次提交也重新校验，不能绕过。不能写成已发，也不能自动重发或借归档 reverse trigger 发帖。一个平台成功不自动更新其它平台。历史回放样例：`站长已发、目录待发` 只建议修正归档或核对平台；`一个平台未知其余完成` 只核对该平台，均零新增发布。

## 现网与候选差异

- 现网 8774：`GET /api/days/2026-12-17/daily-production` 可读空快照；岗位页、逐岗位按钮和本 PR 的隔离回放尚未部署。现网 POST 可写，验证不得拿现网做写探针。
- 候选分支：新增岗位页、逐岗位提交按钮、归档与平台分列状态、变更矩阵，以及只跑隔离库的 D 回放。
- 隔离页面入口（本候选）：`http://127.0.0.1:8793/?view=daily-production&date=2026-12-16`。启动参数：`J:/PigeonYang/yangmao-ops/leaffish/target/debug/yangmao-ops.exe serve --port 8793 --db J:/PigeonYang/yangmao-ops/state/verification/item309-d-real-requests/isolated.sqlite3 --site J:/PigeonYang/yangmao-ops/leaffish --reader J:/PigeonYang/yangmao-ops/leaffish --app-root J:/PigeonYang/yangmao-ops/leaffish --assets dist-next --daily`。当前生产换装后隔离实例已关闭；历史隔离 PID 为 `616052`，记录在 `J:/PigeonYang/yangmao-ops/state/verification/item309-d-real-requests/server.pid`；安全停法：`$p = Get-Content 'J:/PigeonYang/yangmao-ops/state/verification/item309-d-real-requests/server.pid'; Stop-Process -Id $p -Force`；只停该 PID，再用 `Get-NetTCPConnection -LocalPort 8793 -State Listen` 确认无输出。该地址只绑定本机、只写隔离库，不写生产。复验时可用未开工日 `date=2026-12-17` 与已验收日 `date=2026-12-16` 对照。
- 已证实（2026-12-16 隔离回放）：`node checks/item309-d-isolated.mjs` 对隔离服务 `127.0.0.1:8792` 走正式 GET/POST 入口，106 个事件、0 个断言失败。记录位于 `J:/PigeonYang/yangmao-ops/state/verification/item309-d-20261217/isolated-report.json`。重复建单与原样重放保持两张岗位单；同请求号换内容 409；缺工具第 5 项显示具体缺件；旧会话提交 409；旧序号迟到 409；取消原样重放成功而取消后改版 409；口播改版只失效配音、简体标准、X版、繁体YouTube，封面与画面保留；只换封面保留同版配音；归档与平台结果分列，未知平台标待核；跨日包提交 409 且不改变原快照。
- 已证实（真实页面组件渲染）：`node checks/item309-d-page-ssr.mjs` 只替换 `useRead` 数据来源，直接渲染正式 `DailyProduction` 组件和正式共用展示组件 `DailyProductionView`，对应 12-17 未开工与 12-16 已验收两期真实 GET 快照；断言六种产物行、两种责任岗、归档按钮和状态文字均出现。曾复现旧表达式 `ROLE_OUTPUT["封面"].includes(...)` 抛 `includes is not a function`，现改用 `ROLE_OUTPUT["平面设计师"]` 后两期均通过。
- 已证实（真实文件请求回放）：`node checks/item309-d-isolated-requests.mjs` 对隔离服务 `127.0.0.1:8793` 走页面共用的预览与正式入口，读取 2026-12-16 真实签发文件、三版 MP4 与归档文件现算 SHA-256，60 个事件、0 个失败。记录位于 `J:/PigeonYang/yangmao-ops/state/verification/item309-d-real-requests/isolated-report.json`。确认全零占位 409、真实包预览 200、原样重试幂等、三版指纹一致、漏验收项 409、剪辑师本人有效归档 200、CEO 代办归档 409、错误会话归档 409、过期任务归档 409、平台待核 200、无链接确认 409、合规 X 原帖确认 200、错平台/fox 后缀/域名后缀混淆/主页/非数字编号确认均 409、只自增版号伪造重签 409。
- 未测项：真实 2026-12-17 生产期次办理、桌面壳视觉验收、站长手动发布后的平台回执、跨会话真人续办。这些不能从隔离回放或接口 200 推成已上线。
