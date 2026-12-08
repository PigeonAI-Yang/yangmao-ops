# 明晨四岗短帖试车：值守操作说明

这个入口由 CEO（或指定值守人）在一个前台控制台操作，接收四岗各自的试车输入。服务用临时测试身份区分写手、校对、品牌终审和 CEO；凭据不显示、不写文件、不经聊天转交。它没有生产身份能力，也不能让四个 bot 各自登录操作。它不会常驻，不能排期或发布。

在 PowerShell 进入 `J:/PigeonYang/yangmao-ops/workbench-role-api-20261204`。选择已封存、没有 WAL 的业务副本。先列出 CEO 指定业务日的事实卡；同一业务日必须在副本中已有入台记录。如果副本没有明晨新卡，改选 CEO 批准的历史卡，或由值守人先取得含明晨卡的独立封存副本，再重开；不要把正式库当副本传入。已存在短帖岗位原单的卡不能用于这个入口，防止误办历史单。

```powershell
# 示例为现有历史副本；明晨替换副本路径、业务日和卡号。
$fixture = 'J:/PigeonYang/yangmao-ops/checks/writeoff-copy.sqlite3'
python -B -X utf8 checks/role_api_operator.py --fixture $fixture --day 2026-12-01
python -B -X utf8 checks/role_api_operator.py --fixture $fixture --day 2026-12-01 --fact P-20261201-11
```

首行应显示 `ISOLATED / 禁止排期发布 / http://127.0.0.1:<临时端口> / 副本 …/target/role-api-trials/…/trial.sqlite3`。端口不能为 8774。全过程留在这一个控制台，输入 `quit` 或按 Ctrl+C 会终止副本服务并释放临时库；重新启动不会沿用上次副本，但签收证据保留在 `target/role-case-*.json`。

| 谁给出输入 | 控制台命令 | 核对什么 |
| --- | --- | --- |
| 写手 | `read` 后 `save "草稿 JSON 的绝对路径"` | JSON 含 `title`、`body`、`expected_revision`（未写首版时填 0；已有稿按 read 显示填）；回读稿号、正文和版次。 |
| 校对 | `fact-check 事实意见` | 单独回读事实意见，不构成终审。 |
| 品牌负责人 | `approve 终审意见`，或 `return 退回理由` | 沿相同稿版回读终审决定；退回后等新版。 |
| CEO、写手 | CEO 确认 `assign`；写手确认 `claim` 后 `deliver` | 回读同一岗位原单、当前稿版与交付包号。 |
| CEO | `read`，核对业务日、稿号、渠道、版次和包号后执行 `receive 包号` | 控制台再次独立读取原单，显示当前稿版、原包、签收人和时间，写入本地证据。 |

回执没读到先执行 `read`；不要换稿号、换角色或另开副本重做。不在有人办理时关闭窗口；关闭会释放试车数据。该入口没有安排发布时间或对外提交的选项。
