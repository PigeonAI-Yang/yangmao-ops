# item 309 C 修订与 E01 隔离实测

生成时间：2026-12-15（北京时间）。本文件只记录隔离副本和正式 HTTP 入口的实测，不写生产，不发真实通知，不发布。

## 可复验入口

1. 准备脱敏隔离库：`python -X utf8 checks/prepare-item309-isolated.py`
2. 启动隔离服务：`powershell -File checks/run-item309-isolated-server.ps1`
3. 执行全流程与五例回放：`powershell -File checks/item309-isolated-http.ps1`
4. 查看地址：`http://127.0.0.1:8791`
5. 结果：`state/verification/item309-c-e01-20261215/isolated-report.json`、`effect-metrics.json`

生产库只以只读方式备份进入隔离库；脚本删除并脱敏了无关批次，只保留一项合成 X 稿、一张 1 像素 PNG 和对应清单行。

## 全流程实测

- 交接单：`WH-20261215-wh-x-01`
- 最终链状态：`formal_handoff`
- 写手保存 r1、送校、校对领取交付、校对两栏、写手保存 r2、哈基米领取交付、签发版审核、哈基米签发、CEO 领取交付、CEO 登记：均返回 200。
- `GET /api/role-work/open` 与 `GET /api/days/2026-12-15/role-work` 均返回 200，并附 `writing_handoff` 链；详情入口为 `GET /api/days/2026-12-15/writing-handoff/WH-20261215-wh-x-01`。
- 链上 10 个步骤都有真实 `role_work` 任务 ID：5369–5378。写手领取、版本交付、CEO 按包签收、发布领取仍保持 `assigned`，没有替岗位伪造完成；发布领取接口明确只返回“保持正式发布岗操作，不自动发帖”。

## 岗位 API

- `PUT /api/days/:date/drafts/:fact/:channel`：保存写手稿版，必须带清单绑定。
- `POST /api/days/:date/drafts/:fact/:channel/writing-handoff`：送校、登记校对两栏、哈基米签发、CEO 登记。
- `POST /api/days/:date/role-work/:id/advance-writing`：正式岗位的领取、交付、签收动作；真实角色名由请求体 `actor` 提供。
- `POST /api/days/:date/drafts/:fact/:channel/workflow`：正式审核签发版。
- 回读：`GET /api/role-work/open`、`GET /api/days/:date/role-work`、`GET /api/days/:date/role-work/:id`、`GET /api/days/:date/writing-handoff/:id`。

## 五例回放观测

- 双领取：同一“校对”角色的会话 A 领取成功 200，会话 B 领取返回 409；有效领取 1 次。
- 重复送达：同一 `request_key` 与同载荷重放返回原交接，不新增交接事件；交接事件实测 4 条（送校、校对、签发、CEO 登记）。
- 保存成功消息丢失：通知表按交接动作唯一；删除通知后只补通知，不改变业务状态，报告没有把缺失通知当成业务失败。
- 旧版迟到：校对绑定 r1 后，r2 另存；旧版校对意见迟到被 409 拒绝，原版结论保留。
- 提交响应丢失：同键重放先查原单后回读，不创建第二张交接单。
- 旧稿与新稿：同键不同载荷返回 409；新业务意图换 `wh-new-intent` 后创建 `WH-20261215-wh-new-intent`，旧载荷在新意图之后仍返回 409，没有串单。
- 外部写入次数：0。

## E01 真实脱敏基线

- 锚点业务日 2026-12-15 尚未结束，不纳入窗口。
- 基线与观察窗均为 2026-12-09 至 2026-12-14 六个完整北京日；第七日因历史资料不足标缺失，不伪造补齐。
- 业务单分母：224；两窗相同是因为当前只具备同一段完整数据。
- 有记录的站长被迫介入次数为 0，因缺少可靠人工纠正日志，被迫介入率显示 `null`，不显示 0，也不计算虚假改善。
- 硬错计数：两窗均为 0；统计只认校对记录里的硬错清单，不再用 `note LIKE '%硬错%'` 把零硬错记录误计为出错。
- 按时完成率：`null`；当前只有授权状态，没有逐单到期与完成时刻，confirmed 不等于按时。
- 错版外发、重复外发、取消后重启与误拦次数：因隔离副本清掉执行批次，均标未知，不虚构为 0。
