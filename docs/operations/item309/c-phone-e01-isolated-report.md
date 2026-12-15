# item 309 C 修订与 E01 隔离实测

生成时间：2026-12-15（北京时间）。本文件只记录最小脱敏样本、隔离库和正式 HTTP 服务入口的实测，不写生产，不发真实通知，不发布。

## 可复验入口

1. 准备最小脱敏样本：`python -X utf8 checks/prepare-item309-isolated.py`
2. 启动隔离服务：`powershell -File checks/run-item309-isolated-server.ps1`
3. 执行全流程与五例回放：`powershell -File checks/item309-isolated-http.ps1`
4. 隔离查看地址：`http://127.0.0.1:8791`
5. 结果：`state/verification/item309-c-e01-20261215/isolated-report.json`、`effect-metrics.json`

样本只含一个业务日、一条快照事实卡、一条清单行、一个写手稿槽和一张 1 像素 PNG。脚本不复制生产库，不连接生产库，不改真实业务。

## 全流程实测结果

- 交接单：`WH-20261215-wh-x-01`；链状态：`formal_handoff`。
- 实际交付任务为 5，发布任务为 6，两张任务不同；CEO 签收前日列表只有交付任务，签收后才出现发布任务。
- 写手保存 r1、送校、校对有效会话领取交付、校对两栏、写手保存 r2、哈基米领取交付、哈基米签发、CEO 领取交付与登记、写手领取交付、CEO 按包签收、发布岗领取均返回 200；止于发布岗领取，不执行排期或发布。
- 每一步都从 `GET /api/role-work/open`、`GET /api/days/2026-12-15/role-work`、`GET /api/days/2026-12-15/writing-handoff/:id` 回读；待办对象、事件、包、版本、接收人和完成时刻都留在 `isolated-report.json` 的真实响应中。

## 正式岗位 API

- `PUT /api/days/:date/drafts/:fact/:channel`：保存写手稿版。
- `POST /api/days/:date/drafts/:fact/:channel/writing-handoff`：送校、登记校对两栏、哈基米签发、CEO 登记。
- `POST /api/days/:date/role-work/:id/advance-writing`：岗位领取、交付、签收，请求体带真实 `actor` 与 `session`。
- `POST /api/days/:date/drafts/:fact/:channel/workflow`：正式审核签发版；签发发生在 CEO 登记之前。
- 回读：`GET /api/role-work/open`、`GET /api/days/:date/role-work`、`GET /api/days/:date/role-work/:id`、`GET /api/days/:date/writing-handoff/:id`。

## 五例回放观测

- 双领取：会话 B 先领取 200，会话 A 同岗领取 409；落败会话 A 再提交交付仍 409，有效会话 B 交付 200。
- 重复送达：交付任务领取后按真实包交付，再按真实包签收；签收包号由服务端读取，不靠脚本猜数。
- 保存成功消息丢失：保存和送校请求实际返回 200；缺失通知只影响通知记录，不改变交接状态，不把通知缺失报成业务失败。
- 旧版迟到：r2 另存成功后，旧 r1 同键重放被 409 拒绝；新意图使用不同 `request_key` 返回 200，生成独立交接单。
- 提交响应丢失：同一原单和同一请求键重放返回同一结果，不生成第二张交接单。
- 外部写入次数：0。真实领取、包数和通知对象见 `isolated-report.json`，脚本不输出固定成功数。

## E01 真实脱敏基线

- 固定生效日：2026-12-15。锚点当日未完成，观察窗为空、样本 0、改善率 `null`。
- 基线：2026-12-08 至 2026-12-14 七个完整北京日，与观察窗不重叠。
- 最小脱敏样本没有历史业务单，业务单分母为 0；被迫介入率与改善率均为 `null`，不把未观察记为 0。
- 硬错计数为 0，仅来自校对记录的结构化硬错清单；不用 `note LIKE '%硬错%'` 误计。
- 按时完成数为 `null`；只有授权状态不足以证明按时，必须比较到期与完成时刻。
- 人工纠错、误拦、错版外发、重复外发和取消后重启均无可靠观测，全部为 `null`。
