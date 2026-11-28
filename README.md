# 羊毛团运营工作台

本机 Rust 服务、SQLite 和 React 页面。读取原采集档案和 X 台账；页面与 CLI 使用同一个本地 API。写入仅限工作台自己的版本化草稿、晨班任务和回执索引。

```powershell
Set-Location 'J:/PigeonYang/yangmao-ops'
cargo build --locked --offline
npm ci --offline --no-audit --no-fund
npm run build
.\target\debug\yangmao-ops.exe import --date 2026-11-28
.\target\debug\yangmao-ops.exe serve
```

访问 <http://127.0.0.1:8774>。另一个终端可运行 `yangmao-ops.exe today --date 2026-11-28`、`inbox --date …`、`candidate --date … --id C-20261128-01` 或 `drafts --date …`（从工程目录调用上面的 exe）。重复导入相同资料不增加快照版本。收件箱区分原流程提交的交接、已归档但未证明送达的材料，以及从池中自动出现的待领材料。草稿在工作台保存，网站和 X 各自编号；平台上不会出现草稿。

本机业务数据在 `state/`，源材料原位读取。11/28 的历史导入不会启动采集。X 计数用原件的 24 小时边界按帖 ID 去重；候选与事实卡用当天池的标识计数。论坛或官方来源未读完时，保留原状态及原件链接。

## 资讯晨班交接

正式班次须由统筹指定唯一启动方和业务日，现有调度在交接前照常运行。本工程未登记定时任务，不接管 Swe2 专项。下列命令可在界面关闭时运行：

```powershell
.\target\debug\yangmao-ops.exe morning status --date YYYY-MM-DD
.\target\debug\yangmao-ops.exe morning start --date YYYY-MM-DD --grant '完整的交接文件路径'
```

正式班固定使用工程内 `state/ops.sqlite3`。交接文件由统筹落盘，包含以下字段：`day`（明确业务日）、`workflow: "information-morning"`、`runner: "yangmao-ops"`、`sole_owner: true`、`approved_by`（授权责任人）、`site`（原采集工程全路径）；必要时记录已核实的 `v2ex_target`（同一 Edge profile 的 32 位标签 ID）。它记录人为完成的执行权交接，不能代替停用原班次的重复触发。

Rust 用一个业务日键领取任务，独立的 Rust 进程调用现有 `python -B -X utf8 scripts/yangmao-first-pass.py run --date YYYY-MM-DD --round morning`，原入口继续管浏览器、访问保护和读取游标。Rust 记调度与执行器的 PID、创建时间、尝试和结果；运行期间间隔读取新落盘的素材，结束再读一次。已有旧班次原件时，新触发只返回现有证据。若调度进程退出但执行器还在跑，`morning status` 显示 `monitor_missing`；`morning adopt --date …` 认领并等候同一个执行器的回执。连续触发只返回原任务。

得到同窗部分回执并确认退出后，可带同一交接凭证执行 `morning resume`。它重新进入原读者的续作路径，保留原读取器的访问停点；实际能省掉哪些重复工作仍取决于各源已存下的游标和回执。若进程消失且无完成记录，先进入待对账。统筹须确认原采集及其子进程均已退出，用原入口的只读 `status` 取得同窗新回执，再用 `morning reconcile --date YYYY-MM-DD --grant … --receipt …` 登记；仍不清楚时维持待对账，不发新请求。启动凭据在进程注册之前丢失也会保留“启动中”，需先查进程和尝试日志。

## 定向复验

`python -B -X utf8 checks/replay.py` 使用独立浏览器和 `state/` 下新的隔离目录，核对 11/28 的真实归档及双稿。浏览器回归需要本机 Playwright 与 Edge。

`python -B -X utf8 checks/restart.py` 启动独立本地执行器，在它运行时终止原 Rust 调度进程，用新的 Rust 调度进程认领，最后核对同一执行器、同一次业务触发和结果原件。另演练部分回执后续作、结果未返回先对账。两条检查均不访问在线来源。
