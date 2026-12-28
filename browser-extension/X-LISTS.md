# X 六名单只读采集通道契约（x_list_intake）

本通道只读时间线：不发帖、不写平台、不关注、不点赞。服务端是唯一业务时钟
（授单、到点、串行节奏、过窗结算都在这里）；扩展只按单张工作指令读一份
名单并把原件交回。论坛行（linux.do / v2ex）不在本通道，独立标明不混报。

## 服务端接口

- `POST /api/x-list-intake`：`reserve / grant / grant_reserved / next / claim / visibility / batch / heartbeat / finish / summary / continue / revoke / clear_hold`；`reader_terminal` 只作扩展终局确认，不是恢复入口。
- `GET /api/days/:date/x-list-intake`（工作台只读总览，读前自动结算届满/失活/孤儿在办单）
- 配对/同主规则：`grant` 与 `summary` 只允许工作台页面（same_host）；
  `next / claim / visibility / batch / heartbeat / finish` 允许已配对扩展。车道开关是任务卡 `x_list_intake`
  （dispatch_channel=x-intake），关闭即拒绝新授单与新派发；在途单照旧交回，
  过窗由服务端结算，绝不补采。

## grant：交出清单是显式指定，不是默认全集

班前可由原采集岗和统筹先确认旧入口已停领且无在途，然后提交
`{action:"reserve", day, lists, actor, reason, legacy_stopped:true}`。只接受下一业务日的明确名单，早于开班。
`reserve` 只写逐列归属，不产生采集单，也不发站点请求。开班后沿 `grant` 派单，名单读口分别显示 `execution_owner`、`reservation` 和 `job`。旧入口读同一正式库，有预约交接或已有原单均不领；暂停开关不返还归属。

请求：`{action:"grant", day, actor, lists:[list_id,...]}`

已有逐列交接凭证的班次，开班后可从本机工作台明确派单：`{action:"grant_reserved", day, actor}`。服务端读取该业务日已登记的名单（不接受附带的 `lists`），仍按原授单检查车道、停点、已授单、已到界和执行窗。这个动作只入本机队列；`reserve` 本身仍不会派单。

- **只接受当前业务日**（07:30 北京为界：07:30 前属昨天班，之后属今天班）。
  跨业务日一体拒绝：昨天的缺口由今天的回补阶梯
  （history_gaps_before_read）覆盖，明天的班还没开始。
- `lists` 必填且非空：授单只落在原岗本批**明确指定交给 Chrome** 的名单上。
  未指定的列一律不授（skipped 原因 `not_handed_over`）。这是业务日+本批
  范围的交出，不能用单个布尔或固定名单代替；当天原 first-pass 班的所有权
  划分只有原岗知道，次日各班的所有权以实际签交为准、重新指定。
- 已达边界的名单即使指定也会依实读自动排除（`boundary_reached`）；当日
  已授过的名单跳过（`already_granted`，UNIQUE(day,list_id)）。
- 交出依据**持久化进原单**（`x_list_intake_jobs.handover` 列）：
  `specified_by / at / arrived_evidence`（此刻已到账的原件文件、停点原因、
  边界完整性）——不只活在当场响应 JSON 里；部分原件不构成覆盖也不构成
  交出。
- 窗口规则沿用旧班：`until` 是最早未达边界（跨日向前链接证明，最多回看
  七天；找不到证明时从最老可核边界起读，绝不凭空缩短窗口），
  `end` 是当天 07:30，`due_at=max(now,end)`，**`deadline=end+24h`（业务日
  结束，次日 07:30）**。执行窗已过的授单一律拒绝。deadline 的地平线来自
  班结构本身（收据窗 end 与 projection 截止同构），不是运营规则。领取后的
  租约另有服务端 15 分钟无进展线：领取、批次落账、可见性回执和进度前进的
  `heartbeat` 都算活动；同一代浏览器实例的新一代 Service Worker 在领取后
  启动时，旧 worker 已不可能继续控制本次采集，服务端立即按孤儿单结算。
  这让换装/崩溃造成的死租约及时释放串行位，不再等到业务日结束。

## 同一采集单补缺

从工作台提交 `{action:"continue", id, actor, reason, expected_source_sha256}`。
只接受当前业务日、未过窗名单上已经落原件的技术中断，例如提前判断滚动停滞。
服务端核对上次原件指纹、同名单与未到界证据；到界、访问停点、账号暂停和
没有原件的记录均不能用这条入口补采。没有可靠的时间线续读位置时，仍用原
冻结时间窗读取，不能把上次最旧帖子的时间直接当成已覆盖边界。

对 `operator_revoked` 或 `lease_heartbeat_expired` 的未交回单，例外入口是
`{action:"continue", id, actor, reason, expected_receipt_sha256}`：散列必须
逐字绑定当前 undelivered 回执（含撤销人/时刻或租约失活证据），服务端把
`finished_at` 或回执里的 `revoked_at/settled_at` 转入 `prior_attempts` 后
重新排队。它不是免费重试，也不覆盖访问停点；重排后 `claim` 会下发
`batch_base`，扩展批次号必须在原断点账上继续递增。

仍使用原 `job_id` 和交接记录，按新登记时间排在已排任务之后、沿用同一串行
间隔。之前的租约不能领取或交回新一轮；原时间、结束原因、原件、补缺办理人
与理由逐次留在 `prior_attempts`。新旧原件都可回查，原班名单投影按帖子 ID
去重，任何一份独立证明确实到界才记完成。补缺须每次在工作台显式办理。

## 串行节奏（服务端裁决，扩展本地不排队）

`next` 三个条件缺一不可，否则答 `{"job":null}`：

1. 没有其他在办单（任何业务日；届满、失活或新一代 worker 证实的孤儿单
   已在事务开头结算为 undelivered，不占位置）；
2. 最近完成/失败的采集交回后已隔 **30 秒**（`finished_at` 起算）。
   间隔出处说明：旧班脚本 `yangmao-x.ps1` 拿到全局互斥后有 30 秒启动
   缓冲，是唯一有文献出处的时间常量；名单间的主要间隔从来是采集时长
   本身（11/28 实测相邻完成间隔 5–35 分钟），不存在"十分钟间隔"的文献
   依据，本通道不编造；
3. 单子本身到点未过窗。

`claim` 在同一事务重守全部条件（车道开关、账户级持有、他单在办、
30 秒间隔、due_at、deadline）——`next` 答出的只是那一刻可办，扩展拿到
再 claim 之间世界可以变。claim 回执含 `packet / due_at / deadline / batch_base`。

受管扩展换装激活与采集租约共用同一把写锁消除竞态：激活事务落下 `pending`
领取闸后，X 名单 `next` 答 `job:null, activation_pending:true`、`claim` 拒绝新领；
已在协议上收尾的 `batch/heartbeat/finish` 不拦。激活前若仍有未失活的
`claimed/capturing` 采集单，`runtime-activation` fail-closed 拒绝停止 Chrome；
若该单已被新一代 worker 证实孤儿或 15 分钟无进展，先在事务内结算再放行。

## 浏览器窗口不可见

已领取名单先在同一日常 Chrome 的普通窗口加载本机工作台维护页。只有本页报告
`document.visibilityState="visible"`，才导航到 X。窗口被盖住或切换标签时，
同一租约报 `visibility`：`{id, lease, phase, status}`，`phase` 为
`before_navigation` 或 `during_capture`，`status` 为 `waiting` 或 `resumed`。
窗口恢复可见后继续原页；不自行切前台、不刷新原站。已到站后仍在采样和滚动前
核可见条件；访问停点优先且不等待重试。GET 名单队列的 `job.visibility_wait` 显示
最近一次等待/恢复；到时未恢复或仍未领取的单分别如实结案，不能算采全。
浏览器未启动、主机睡眠或系统锁屏时能否工作，不能由扩展加载状态推定。

## 停点分级与车道持有

针对本名单的请求拒绝只结本单（`stop_scope:"job"`）；已实见的账户级信号
持有整个车道到业务日结束（`stop_scope:"account"`），同一 Chrome 账户派
下一列只会撞同一堵墙：

| 信号 | 级别 |
| --- | --- |
| `x_login_required`（登录墙） | account |
| `x_captcha_required`（页面挑战） | account |
| `x_forbidden`（访问拒绝） | account |
| `x_account_mismatch`（名单页直接看见登录身份与本单账号不符） | account |
| `x_safety_cooldown` 且网络证据为主文档级 429 | account |
| `x_safety_cooldown` 分页等子请求 429（含无证据） | job |

账户级持有记 `x_list_intake_lane`（持有到次日 07:30，不跨日传染）；
持有时 `next` 答空并附 `lane_hold`，`claim`/`grant` 拒绝。操作岗用
`clear_hold`（工作台，需 actor）显式解除——原班核实账号恢复后的同构动作；
新的账户级停点会重新持有。账号字段只比对，不发登录不重试。

`revoke`（工作台，需 actor+原因）：人工判定出口，把 queued/claimed/
capturing 在办单结算为 undelivered，写 `finished_at` 并留痕（撤销人/时刻/
原状态）。已终结的单不接受撤销；撤销不会重新授单，也不自动重排。若随后
确认这是采集通道中断而不是访问停点，只能用上节 `expected_receipt_sha256`
的 continue 入口显式补缺。

## 届满/失活结算（claimed 无回执）

任何读写事务开头惰性执行三类结算：queued 超过 `deadline` 未领取；claimed/
capturing 超过 `deadline` 未交回；或 claimed/capturing 租约 15 分钟没有
进展证据。进展证据取领取时刻、批次 `received_at`、可见性回执 `observed_at`
和 `heartbeat.observed_at` 的最大值；`heartbeat` 只有 `progress` 序号前进
才续租，同序号只证明 worker 活着、不证明采集前进，不得延长租约。若同一
`browser_engine` + `browser_instance_id` 的新一代 worker `booted_at` 晚于
`claimed_at`，立即按 `detection:"worker_restart"` 结算；否则到 15 分钟线按
`detection:"inactivity_timeout"` 结算。扩展 Service Worker 启动时先把本次
boot 遥测落库，再发起本轮 `next`，不让孤儿识别退化成请求竞态。提前失活/
孤儿结算的 reason 固定为
`lease_heartbeat_expired`；届满未交回仍是 `claim_expired_without_receipt` 或
可见性等待族。receipt 记录清算时刻、检测方式、批次计数、最后批次/活动时间、
原 claimed_at、租约前 8 位证据与原租约 SHA-256；**活动 lease 列与
lease_heartbeat 清空**，package 与原单身份事实保留。结算写 `finished_at`，
该单不再占用全局串行位，其他名单照常放行；同日 UNIQUE 依然阻止重授，
绝不自动补采。

终态后的迟到交回（休眠唤醒的浏览器回来）：服务端用回执里的原租约
SHA-256 识别这枚已释放 lease；不改单、不落账，但把 `late_delivery` 事实
（到达时刻、outcome、到达时状态）记进回执证据，响应 `{ok:false, late:true}`。
已 `received` 的单幂等重交直接回回执。

## finish 交回

`{action:"finish", id, lease, outcome, ...}`，outcome ∈ `capture / failed / stop`：

- `capture`：**落盘前先验捕获账身份**——`list_url / morning.date /
  morning.start / morning.daily_start / morning.end / boundary.until`
  必须与本单冻结包逐字一致，验不过不落文件（错误名单或错误窗口的原件
  一旦落进 raw/，就可能被投影规则当作别的班的材料）。验过后服务端原子写
  `docs/operations/sources/x/raw/<day>-list-<id>-morning-<HHMMSS UTC>-<hash8>.json`
  （tmp+rename，hash8 是落盘字节的 SHA-256 前缀），随后用与投影相同的
  inspect_x 规则校验窗口/名单/边界证词，receipt 记 file、window_count、
  boundary_reached、stop、stop_scope。边界未达、滚动停滞、挑战/限流中断
  这些真实的局部结果照样保留——它们是对的材料，只是不完整；inspect_x
  不会把半成品当作已覆盖。
- `failed / stop`：诚实终结，绝不自动重试；receipt 记 outcome/reason/
  detail/stop_scope，账户级停点同时持有车道。
- 幂等：`received` 后重交回同一回执，不重复写文件。

`POST /api/x-list-intake` 的 body 限额 18 MiB（16 MiB 原件上限 + JSON
开销）；跨日长回补的原件不会超过这条线。

## 429 / 401 / 403 分级（采集通道）

采集通道里，名单分页 graphql 请求、主文档、页面挑战**就是采集本身**，
任何 401/403/429 都立即停本次读取（与退役 `x_list_collect.py:197` 的
`http_stop` 映射一致：401→x_login_required，403→x_forbidden，
429→x_safety_cooldown），不像发帖通道那样把子请求 429 降级为旁证。
挑战/拒绝停手后不重试、不换浏览器。

## 扩展模块接线契约（background.js，共享文件）

模块：`browser-extension/x-lists.js`，classic worker 全局
`YangmaoLists.run(grant, adapter)`。grant 是后台派发的
`{jobId, lease, packet, tabId}`（packet 为服务端 intake_packet 原件，
扩展不推断窗口）。

adapter 由共享后台提供，不暴露给页面：

| 方法 | 语义 |
| --- | --- |
| `evalIn(tabId, fn, args)` | 在已绑定标签执行页面函数，返回结构化克隆结果 |
| `navigate(tabId, url)` | 仅在原绑定标签导航，等主文档载完 |
| `scroll(tabId, distance)` | 受控滚动（debugger/脚本），返回实际位移 |
| `guard(tabId)` | 核对停点账与绑定，主文档停点抛错 |
| `networkStops(tabId)` | 读网络停点账 `{full, narrow[]}`（只读） |

接线要点（归共享 background.js 所有者实施）：

1. 本 lane 启动时重置该 tab 的 stops 账（与发帖 lane 相同做法），避免上一
   张单的旧证据串进本单；`networkStops` 只读不消费。
2. `networkStops` 把现有 stops Map 的 `{full, narrow}` 原样透出即可——本
   模块自行决定 narrow（子请求 429）在本通道构成全停点。
3. 模块未接 `networkStops`（旧 background）时照样工作，但回执
   `boundary.network_stops="adapter_not_wired"`，绝不冒充已核。
4. 采集不注册消息/标签管理；派发、领取、批次、续租与交回全部走
   `POST /api/x-list-intake` 的 next/claim/batch/heartbeat/finish。运输层
   可用一个本地计时器发送 `heartbeat`：`progress` 只在页面脚本/批次处理
   真实前进时递增；服务端对同序号返回 `renewed:false`，不续租。
5. 停点交回（`outcome:"stop"/"failed"`）时把网络证据放进
   `detail.network_evidence`：`{http_status, endpoint, request_type,
   retry_after, reset}`——服务端按它区分主文档级 429（账户级）与分页等
   子请求 429（本单级）。局部 401/403 标 `x_list_request_denied`，
   页面挑战标 `x_captcha_required`，账号不符标 `x_account_mismatch`。
   账户级信号来时适配端即结束该次采集，不用另一浏览器。

## 当前缺口（如实记录）

- background.js 的采集 lane 接线（派单循环、adapter 实现、importScripts）
  未实施：共享文件操作权归 CTO，待写权对齐后接线。
- 授单入口目前为手动 grant 动作；是否接 07:30 自动授单待 CTO 定夺，
  时钟文件不在本通道范围。
- 模块在真实 X 页面的运行验证未做（遵循不碰平台指令）；组件级行为
  （批量提取/边界证明/停滞判定）移植自退役 x_list_collect.py 并逐段对照。
