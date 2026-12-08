# X 普通短帖发布额度

原配置以 `pyaireader/src/pyaireader/platforms/x/action_budget.py` 的 `_DEFAULT_LIMITS["post"]` 为准：滚动 24 小时 60 条、滚动 1 小时 20 条、间隔基准 180 秒。文件开头的旧示例 50/12 不是运行默认；北京时间零点不会清空滚动窗口。原 `scripts/x_executor_publish.py` 的 `reserve('post')` 在操作前预占，未到提交意图可归还，提交后未知不能重投；`record_success()` 清的是旧失败等待，不再扣一次额度。新台按固定间隔算业务最早时刻；没有迁旧随机等待或输入动作，不从发布成功推断平台停点已经解除。

## 工作台读写

`GET /api/task-admin/x_short_local_dispatch/parameters` 沿原任务配置读取 `defaults`、`latest`、`history`、`limits` 和 `budget`。默认版本是 0。保存和恢复仍用同一路径的 `PUT`，分别为 `action:"save"` 和 `action:"restore_defaults"`，都带 `expected_version`、`actor`、`reason`。保存时的 `parameters` 为 `{rolling_24h_limit:60, rolling_1h_limit:20, min_interval_seconds:180}`。可收紧旧默认；小时上限不得超过 24 小时上限。新版本从下一次提交意图生效，已记意图的单不变，`budget.last_applied` 可查实际采用版本。

`budget.queued`、`due`、`preparing` 是原短帖队列数量，不扣额度。`budget.windows` 中 `used = confirmed + unresolved` 表示本工作台普通短帖的提交额度占用，其中只有 `confirmed` 是已核实的发布。超过滚动窗口的未知单不再占当期额度，仍留在 `budget.unresolved` 中，只能对账。查询不合并长文、引用、回复、试投迁移单、平台原生预约和旧外部作业，也不把本地预算报告成整个 X 账号的全部发布记录。

`budget.next_allowed_at` 是额度及最小间隔算出的最早时刻，使用 RFC 3339，应显示为北京时间。已有明确领用时间时按本次领用计算首次等待；空账且尚未领取时 `next_allowed_is_estimate=true`，表明以现在领取估算。原因见 `reasons`，不能把这个时刻视为稿件放行或平台解除停点。

## 短帖后台接点（由原短帖实施接入）

- `task_parameters::short_post_budget::for_claim(c, now, claimed_at, deadline)` 返回 `allowed`（现在可记录意图）、`may_prepare`、`can_fit_window`、`next_allowed_at`、`reasons`、`parameter_version`。领用前的 `claimed_at` 传 `None`。首次无历史占用允许先领准备，领用后按持久的 `claimed_at` 等间隔；不能在等待额度时退单建新副本。超过窗口不安排补发。
- `admit_intent(&tx, job, now)` 在原 `BEGIN IMMEDIATE` 事务内调用：完成本任务、稿版、账号、标签和访问停点的检查后，与设置原 job 的 `intent_at` 用同一个 `now` 一起提交。事务未落盘，两者一起回滚；意图一旦落盘，回执丢失不能归还额度或重投。领取、预填、批准、未到期排队均不扣额度。原工作台时钟派单，浏览器只收本单。
- 原 `intent_at` 是占用的唯一事实，参数决定表只保存决策采用的版本和参数。执行端收到重启或未决状态仍只读原帖，确认状态更新已占用的一条。

本件交付 Rust 参数、读回和接点；在调用方接入前，现有短帖执行不受此模块约束。
