# 8774 间歇性全端点瘫痪根因诊断（2026-12-12 程序员）

## 结论

不是外部病毒、不是磁盘、不是浏览器冻结、不是某个闸门——是服务端自己用「每秒十几次开闭连接加立即写事务」的方式空转，把 SQLite 的 WAL 机制逼进了永远清不干净的死循环，再用一把全局写锁把所有请求串成一串，任何一个几秒的抖动都会被放大成全端点几分钟的瘫痪。

## 病根：数据库层设计缺陷三重奏，单次小抖动引发自我雪崩

### 第一重：连接白磨，每秒空转

服务端没有任何连接复用——`connection()` 函数（`src/main.rs`）被 154 个调用点使用，每调一次 `Connection::open` 一次。核心是 `morning_schedule.rs` 的 operations-clock：**每秒一轮、一轮最多 11 个 tick，每个 tick 的第一行就是开新连接加 BEGIN IMMEDIATE 写事务**。

实测证据：当前生产实例（pid 39664，2026-12-12 20:19 起跑）起跑 79 分钟后，`CONN_OPENS` 计数器已到 17906——**健康状态下每分钟约 215 次连接开闭**，高峰期一小段内曾从约 900 暴涨到 7900+。这些连接绝大多数一无所获：查一遍"没活干"，提交一个空事务，关闭。

### 第二重：连接生灭驱动 WAL 文件生灭，每次生灭都是一次全量 checkpoint

WAL 模式下最后一个连接关闭时 SQLite 会做完整检查点（把 WAL 内容搬回主库 + fsync + 删文件）。实测生产现场：90 秒观察窗内 WAL 文件经历「不存在→出现→写几个字→再被删掉」两个完整轮回；主库 834MB 在这种节奏下每天被反复搬动。由于每秒十几个连接川流不息，永远有读者钉着 WAL——**正常自动检查点永远走不完，WAL 只胀不缩**。2026-12-12 当天胀到过 747MB。

### 第三重：全局写信号量 convoy + 线程池窒息，把整个服务拖死

所有写路径都挤一把进程级单许可信号量（`write_gate`），连每秒 tick 的空事务也不例外。同时 `blocking_write_gate` 中间件让每个 HTTP 请求各吃一条 spawn_blocking 线程。一旦有一次大的 checkpoint（几亿字节搬运）或一次写事务变慢（比如 12-12 下午 13:34-14:45 的磁盘 IO 风暴），写 convoy 立刻堵死——请求线程全部原地等待、越积越多，**最后连 health 这种几乎不查库的端点也因为排不进线程池而超时**。这就是"health 都 8 秒超时但库文件锁空闲（BEGIN IMMEDIATE 0.001s 瞬获）"的谜底：不是锁死，是线程饿死。

## 为什么读端点也慢

day 接口本身有真实的慢查询基线。隔离实验证明：无任何负载的干净副本库上，day 端点也要约 1 秒，其中 `mid_enrich` 一段占大头。发作期这些慢查询再叠加上述三种拥堵，dayprobe 日志实测：p95 到 30 秒、最大 220 秒（`get_day 219527ms`），`auth` 段单独最大 38 秒（排队等非 DB 工作的证据）。

## 为什么"之前好好的，12-12 14:12 突然坏"

这不是环境突变，是雪球过临界点。库在长大、查询在变贵、WAL 在胀，13:34 那场磁盘 IO 风暴是第一推力，之后系统进入「抖动→拥堵→堆积→更大抖动」的自激循环。每次"自愈"都精确对应一次 checkpoint 终于走完：21:07 那次 WAL 从 747MB 清零的瞬间，health 立刻从 8 秒超时变回 139ms。这个对应关系本身就是定罪证据。

## 扫描链为什么陪葬

扫描扩展每次轮询、取单、交回执都要打这个服务端。服务端一冻，扫描循环就停摆；浏览器后台标签的加载本来就被 Chrome 降优先级，叠加循环停摆后 x.com 页面 388 秒才加载完（batch 83 收据实测，平时 1-3 秒），水合三次刷新用尽判死——`hydration_retries_exhausted`，`finished_at` 21:07:39 恰好是服务恢复那一秒。**扫描本身的功能没有病，它是被服务端冻结波及的**，这解释了人工手动刷新一切正常（手动浏览不依赖 8774）。

## 关键实测数据汇总

| 证据 | 数值 | 来源 |
| --- | --- | --- |
| 连接开闭速率（健康空闲） | 约 215 次/分钟 | err.log CONN_OPENS 计数 |
| 进程 79 分钟累计连接开闭 | 17906 次 | err.log conn_opens 计数器 |
| 高峰段暴涨 | 约 900→7900+（一小段内） | err.log dayprobe 行 |
| WAL 文件当天峰值 | 747MB | 文件系统实测 |
| WAL 生灭轮回 | 90 秒内 2 个完整轮回（健康期） | 现场采样 |
| day 端点慢查询基线（干净副本零负载） | 约 1000ms | 隔离复刻实测 |
| 发作期 get_day p95 / 最大值 | 30s / 220s | dayprobe 分段统计 |
| batch 83 x.com 加载耗时 | 388 秒（平时 1-3 秒） | 批次收据 opening trace |
| 恢复时刻与 WAL 清零时刻 | 21:07 完全一致 | health 实测 + 文件系统 |

## 排除项（已证伪，不要再回头查）

- 不是 Windows Defender / magpie / 磁盘硬件问题：J 盘是 NVMe SSD，64GB 内存，干净副本上查询全快。
- 不是数据量或索引缺失：生产库直接 count 全表毫秒级，snapshot 按日查 5-6ms。
- 不是窗口冻结：chrome 三个抗冻结参数在，扫描窗内人工导航 DOM 完整水合。
- 不是浏览器渲染问题：人工手动浏览 x.com 正常。
- 不是僵尸双实例（曾为诱因之一，已加单例锁）：单实例后故障依旧复发。

## 修复方向（待站长定夺，未动手）

1. 连接复用：进程级共享连接或连接池，消灭每秒十几次开闭。
2. tick 无活不写：各 tick 先读判活，无活不开启写事务、不抢写闸。
3. checkpoint 纪律：写路径不再依赖"最后一个连接关闭"触发检查点，WAL 有界。
4. 慢查询治理：day 接口 mid_enrich 等段针对性优化（基线 1 秒本身就该治）。

## 外部最佳实践对照（2026-12-12 补录）

查阅 SQLite 官方文档与 Litestream（SQLite 生产复制的事实标准工具）后确认：本项目三格病根的处理方式与业界实践全部相反，修复路径没有悬念，全是成熟模式。

### 连接管理：业界共识是连接长命，不现开现关

- rusqlite 官方文档指出连接带有 per-connection 状态（如预编译语句缓存），频繁开闭既丢缓存又付全量打开成本。生产 web 服务的标准形状是「每进程持有长连接」或连接池预热复用。
- Litestream 系使用 `SQLITE_FCNTL_PERSIST_WAL`：设置后最后一个连接关闭时仍跑 checkpoint 但**不再删除 WAL 文件**（sqlite.org/walformat.html 原文确认）。本项目观测到的「WAL 文件每分钟创建→写入→checkpoint→删除→再创建」轮回可用此机制一刀切掉；等价做法是让连接池永远至少保留一条空闲连接（last close 永不发生）。

### checkpoint 纪律：Litestream 三层策略是最成熟模板

- SQLite 官方文档明确承认 checkpoint starvation 病症：只要有读者持有读事务，checkpoint 就不能重置 WAL，WAL 无界增长（sqlite.org/wal.html）。官方同时指出：为最大化写性能，checkpoint 应尽量少跑、让 WAL 长大再一次性搬。本项目的形状恰好两头都错——空转连接触发高频小 checkpoint，真正需要走完的 checkpoint 又被读者钉死。
- Litestream 的对策三层：
  1. 每分钟一次 PASSIVE checkpoint（`checkpoint-interval` 默认 1m）——非阻塞，搬得动多少搬多少，被钉住就跳过记日志，绝不干扰写；
  2. 紧急截断：WAL 涨到约 500MB 时先试 PASSIVE，压不下去才强制 TRUNCATE——只有这一格会阻塞读写，但它保证 WAL 有硬顶；
  3. 应用侧 `PRAGMA wal_autocheckpoint = 0` 关闭自动 checkpoint，由有纪律的角色统一驱动。
- 对照本项目：自动 checkpoint 开着（默认 1000 页约 4MB），又叠加连接生灭触发的 close-checkpoint，checkpoint 毫无纪律、随机砸在写路径上。

### 写序列化与超时：写要少而集中，失败要快

- Litestream 故障排查页面对 WAL 胀大/写超时开出的头两条：查有没有长命读事务钉住 checkpoint；busy_timeout 它们默认只有 1 秒（本项目 15 秒——15 秒等待乘以堆积请求数，本身就是线程池窒息的放大器）。
- SQLite 官方文档点明 WAL 最适合小事务，且 `synchronous=NORMAL` 下 fsync 只发生在 checkpoint 时——这是官方认可的 WAL 常规配置，每次小 commit 的 fsync 成本可省，抖动敏感度再降一档。

### 对照总结

| 格子 | 业界实践 | 本项目现状 |
| --- | --- | --- |
| 连接 | 长命连接/池化预热 | 每次操作现开现关，215 次/分钟空转 |
| WAL 文件 | PERSIST_WAL 不删不灭 | 每分钟生灭轮回，每次生灭一次全量 checkpoint |
| checkpoint | 集中驱动、非阻塞优先、硬顶兜底 | 散落在每个连接关闭的随机时刻，starvation 后无界胀大 |
| busy_timeout | 1 秒快速失败 | 15 秒排队放大 |
| synchronous | NORMAL（WAL 常规） | 未显式设置（默认 FULL） |

资料来源：sqlite.org/wal.html、sqlite.org/walformat.html、litestream.io/guides/wal-truncate-threshold、litestream.io/reference/config、litestream.io/docs/troubleshooting、docs.rs/rusqlite。

## 修复方案（2026-12-12 程序员提案，待站长定夺）

### 总原则

照抄业界成熟模式，不发明新机制。四格按依赖排序：A 连接池化（承重墙）→ B checkpoint 纪律 → C tick 无活不写 → D busy_timeout/synchronous 调参。慢查询治理（day 端点基线 1 秒）独立成第五格，不进本批，单独排期。

### A. 连接池化（核心，消灭连接白磨和 WAL 生灭轮回）

- 引入 `r2d2` + `r2d2_sqlite`（rusqlite 官方生态的标准池，成熟小依赖），池大小 4-8，min_idle 至少 1。
- `connection()` 函数改造为从池取连接（PooledConnection 与现 Connection 同为 Deref<Target=Connection>，154 个调用点零改动或近零改动——这是选池而不是手写的关键理由）。
- 池化后进程永远持有至少一条空闲连接 → SQLite 的 last-close 永不发生 → WAL 文件不再被删除重建，生灭轮回根治（等价于 PERSIST_WAL 效果，且不需要 rusqlite 不暴露的 file_control 接口）。
- 每条池连接创建时统一设置：`PRAGMA wal_autocheckpoint = 0`、`PRAGMA synchronous = NORMAL`、`busy_timeout` 调小（见 D）。

### B. checkpoint 纪律（集中驱动、非阻塞优先、硬顶兜底）

- 在 operations-clock 线程内挂一个 checkpoint 角色（复用现有每秒循环，60 秒一拍）：
  1. 每分钟一次 `PRAGMA wal_checkpoint(PASSIVE)`，被钉住就跳过记日志，绝不阻塞写路径；
  2. 观测返回的 (busy, log_frames, checkpointed_frames)，连续多次 passive 无法复位且 WAL 超阈值（建议 32MB——本项目写入量小，不需要 Litestream 的 500MB 量级）时，做一次 `wal_checkpoint(TRUNCATE)` 兜底；
  3. 每次 checkpoint 的实际耗时和帧数打日志，发作期可直接定罪。
- 效果：checkpoint 从「随机砸在每个连接关闭时刻」变成「集中在空闲节律上、非阻塞优先」，写路径不再被随机checkpoint 砸中。

### C. tick 无活不写（消灭写闸 convoy 的空转流量）

- 改造 operations-clock 的 9 个每秒 tick（task_admin、x_dispatch、extension_jobs、follow_queue、unfollow_queue、morning_w1、morning_round、x_lists、x_shadow）：先用普通只读查询判断有没有活，**没活直接返回**——不开 BEGIN IMMEDIATE、不抢 write_permit；
- 有活时才走原来的 write_permit + 立即写事务路径，业务逻辑零改动；
- write_gate 信号量保留不动——SQLite 单写者串行化本身是正确设计，要消灭的是空转流量而不是串行化本身。
- 预期效果：空闲期写闸流量从每秒约 10 次降到接近零，真实业务写入（每分钟几次到几十次）独占写路径。

### D. 参数调整

- `busy_timeout` 15 秒 → 5 秒：checkpoint 纪律落地后写等待本该毫秒级，5 秒等不到就是真故障，快速失败比排队放大好（Litestream 用 1 秒，我们保守取 5 秒）；
- `synchronous = NORMAL`：WAL 模式下官方认可的常规配置，fsync 只在 checkpoint 时发生，每次小 commit 不再各付一次 fsync，抖动敏感度降一档。持久性影响如实说明：WAL 模式下 NORMAL 不损一致性（无损坏风险），只在操作系统/机器崩溃时可能丢最后几秒已提交事务——对业务（发帖回执、扫描批次）可接受，因为所有关键路径本就有 unknown/重扫兜底语义。

### D 格的更正与外部实证（2026-12-12 深夜补录，站长要求查外部最佳实践后修正）

查阅 SQLite 官方文档、Litestream、PocketBase 源码与独立实测后，**synchronous 一格的建议撤回 NORMAL、改为保持默认 FULL 不动**。理由链：

**外部资料怎么说：**

1. 语义边界（SQLite 官方 pragma 文档与 wal.html 明确）：
   - NORMAL 在**应用进程崩溃**下不丢数据（OS 内存里还拿着 WAL 页，文件完好）；只有**操作系统崩溃/断电**才丢最近未 sync 的已提交事务；
   - 两种模式下**数据库都不会损坏**——WAL 帧校验码让恢复时干净丢弃未 sync 的尾部，丢的是"整笔事务"，绝不是半个字；
   - FULL 在 WAL 模式下是完全 ACID，断电也不丢已确认提交。
2. 谁在用 NORMAL：PocketBase 生产默认就是 `synchronous=NORMAL`（core/db_connect.go 原文）；Litestream 官方 tips 明确推荐 NORMAL；SQLite 官方说 NORMAL 是"WAL 模式下大多数应用性能与安全的最佳平衡"。
3. 但决策规则不是"大家都用 NORMAL"，而是**写入频率 × 丢失承受能力**（productionhardening.org 的对照矩阵和 IoT 零丢失教材都按这条线划）：高频写入（每秒成千上万笔）场景 fsync 每commit 成为瓶颈才选 NORMAL；"丢一笔已确认写就不可恢复"的场景必须 FULL。
4. 关键实测（mitjamartini.com 断电实验，2026-10 发表）：**本地 NVMe 上 FULL 每次 commit 的 fsync 只要 0.28-0.38 毫秒**；NORMAL 是 13 微秒但只在极高频写入时有意义。实测者结论原话：NORMAL 能挺过应用崩溃，挺不过断电；云主机宿主机故障算断电。

**为什么我们该保持 FULL：**

- 本项目真实写入流量是每分钟几笔到几十笔（发布回执、扫描批次、心跳），不是每秒几千笔。FULL 的 fsync 成本约 0.3ms × 几十次/分钟 ≈ 可忽略，换 NORMAL 省下的几乎为零；
- 当初把 NORMAL 列进方案的动机"fsync 抖动敏感"其实定性错了：今天的故障链条里钝刀子从来不是 fsync 本身，而是 convoy/checkpoint 堆积——那两格由 A/B/C 治，不需要牺牲持久性去治；
- 风险矩阵不对称：FULL 保持现状=零行为变化、零持久性妥协；NORMAL=引入一个（很小的）断电丢尾概率换几乎为零的性能收益。这买卖不成立；
- 团队架构本身对"丢已确认写"确实有兜底（幂等消费、重扫核对、unknown 对账），这层兜底让 NORMAL 变得"可以接受"，但"可以接受"不等于"值得"——收益约等于零时任何风险都不该引入。

**结论：D 格最终版只做 busy_timeout 15s→5s 一项，synchronous 保持 SQLite 默认（WAL 下即 FULL）不动。** 若未来写入流量量级跳变（比如遥测级高频写入上线），再按"写入频率 × 丢失承受"矩阵重新评估，届时 Litestream 式 NORMAL+复制 才是正解。

### 明确不改的部分

- `blocking_write_gate` 中间件和 spawn_blocking 结构不动：线程池窒息是 convoy 的结果，convoy 消失后它自然通畅；
- 扫描链/扩展侧零改动：它们的停摆是服务端冻结的波及，服务端修好后自然恢复；
- day 端点慢查询基线（mid_enrich 等）独立排期，不混进本批。

### 验证方案

1. cargo test 全量（现有 75/75 基线）；
2. 隔离复刻 soak：生产库副本 + 模拟流量脚本（并发打 day/health/扩展端点），对照指标——CONN_OPENS 应停止增长（池化后计数器变平）、WAL 文件不删不灭且尺寸有界、checkpoint 日志每分钟一条、day 端点延迟分布收敛到基线；
3. 人为加压测试：模拟一次大写入突波，验证 WAL 超阈值时 TRUNCATE 兜底按设计触发且不造成全端点超时；
4. 生产换装后观测：err.log 里 conn_opens 变平（从 215/分钟降到接近零）、health 延迟稳定在毫秒级、扫描链批次恢复分钟级滴灌。

### 风险与回滚

- 最大风险是连接池化的语义变化：154 个调用点共享池连接后，「一个连接同时被两处使用」的互斥由池的借用机制天然保证（取不到就排队），但若有代码路径在长事务中嵌套取第二条连接，理论上可能池耗尽自锁。缓解：池大小 8 远大于嵌套深度（实测代码嵌套最深 2 层），且 cargo test + iso soak 会暴露；
- 回滚路径：二进制整体回滚到当前在产版本（备份机制沿用既有换装纪律）；
- r2d2_sqlite 版本需与 rusqlite 0.32 精确匹配（r2d2_sqlite 0.25.x），cargo 解析冲突时降级方案是手写 30 行极简池，不换架构。

### 施工顺序与边界

按站长「修复即走」纪律：实现 → 隔离验证 → CTO 验收 → 车流低谷一次换装，不与扩展侧任何改动捆绑。工作量预估：A+B+D 集中在一两个文件（main.rs/morning_schedule.rs），C 涉及 9 个 tick 文件各数行，总体一到两小时内可完工含验证。

## 在途状态（2026-12-12 21:40 时点）

- 服务端当前自愈中，health 约 139ms，CONN_OPENS 每分钟约 215 的空转仍在继续。
- 扫描链 batch 84 待确认是否开跑（dispatch 评估 21:37 到点）。
- 代码未 commit 未推远端；CEO 数封邮件未回；item 273/275 状态未更新。

---

## 附录二：修复方案逐决策点外部审计（2026-12-12 22:15，站长亲令复核）

站长对 synchronous 首案建议错误提出合理质疑：方案全部技术决策点逐格用外部最佳实践复核，认错纠错。以下为逐格裁决，证据来源注明。

### 格 1：连接池化本身——VALID，外部实证强

- PocketBase（Go）：双池设计，读池按 CPU×2、写池固定 1 连接，官方注释写死「用读连接写会阻塞并发读者」（scaler.com/golang/sqlite 实测复核）。
- Rails（Ruby）：连接池默认 5。
- productionhardening.org/sqlite-wal（2025-11，含断电实验与并发实测）：设 max open conns 并保证至少一个连接常驻，正是我们 PERSIST_WAL 格的替代解。
- 反证检索：未发现任何「SQLite 高并发应免池化」的实证来源。定罪成立。

### 格 2：读/写池分离——修正后 VALID

- PocketBase 即双池分离（读 CPU×2 / 写 1）。WAL 模式的标准并发形状。
- 修正点：读池用 OpenFlags READ_ONLY 属于额外硬化，语义收益有限（读者本就持共享读锁，只读连接不参与 checkpoint 发起、不可能误写），本批不引入——先把角色分离落稳，READ_ONLY 属后续硬化。

### 格 3：写池=1 取代全局写信号量——VALID 且必须

- PocketBase 写池=1 同型。池本身即写序列化机制，吞吐与现信号量一致（单写者）。
- 删掉 write_gate 中间件+blocking_acquire 的理由：信号量跨层握持与池排队可以互相死锁（中间件持闸等连接、tick 持连接等闸），这是修订后新引入的实害风险。r2d2 池自有 connection_timeout 排队上限，故障显式化，比信号量的死等更安全。
- 写池=1 的副作用：同一调用栈嵌套取第二个写连接必死锁——动工前必须机械审计嵌套取连接（见格 9）。

### 格 4：checkpoint 纪律——重大修正

- Litestream 官方文档：TRUNCATE/RESTART 若在读者钉着时执行会阻塞写者；RESTART 化被动 checkpoint 会引入反常的 checkpoint 卡顿。其 wal_autocheckpoint=0 是复制场景专用（为拿到完整 WAL 复制机会），非复制应用不该照抄。
- SQLite 官方 9.3 节白纸黑字坐实我们的病名「checkpoint starvation（检查点饿死）：永不结束的并发读者重叠，导致重置永远不可得、WAL 无界增长、写变慢读也跟着慢」，官方药方就是持久化连接+手动 checkpoint。
- 修正后纪律：
  1. wal_autocheckpoint 保持默认 1000 页（安全网，它在写者提交末尾做被动 checkpoint，不会等读者，因此不会阻塞任何人——阻塞的只有重置尾巴）；
  2. 每分钟手动 wal_checkpoint2(PASSIVE) 推线+记 counters；
  3. 只有 counters 显示重置饥饿超过 30 分钟（busy 恒非零）才升级 RESTART；
  4. TRUNCATE 后备保留但阈值从 32MB 提高到 100MB，且触发条件改为「连续饥饿+尺寸双条件」，宁可 WAL 大一点（NVMe 上读放大代价低）也不给写者添堵。
- 原方案「wal_autocheckpoint=0+固定 TRUNCATE」撤回：被动提交点 checkpoint 在写者自己事务尾部执行、不阻塞别人，反而是免费的推线力。

### 格 5：busy_timeout 15s→5s——VALID，恰好落在区间正中

- Rails 默认 5000ms；productionhardening 建议 2500-5000ms；PocketBase 未改默认。
- 注：SQLITE_BUSY_SNAPSHOT 与 busy handler 的关系外部说法矛盾（有说立即失败、有实测说会重试），但在写池=1 的形状下该冲突物理消失，此格作废不成为风险。

### 格 6：synchronous——已定案保持 FULL，见附录一 D 格更正。Rails 默认也不动它。

### 格 7：PERSIST_WAL——废弃，不实施

- 池化后连接永生，「最后连接关闭删 WAL」事件物理消失，此 PRAGMA 失去对象。外部对照（Litestream 用它是为了复制期 WAL 文件稳定存在）确认它是为特定场景准备而非通用硬化。少一个状态位少一份心。

### 格 8：mmap_size/cache_size/temp_store 等 PRAGMA 加固——本批不做

- productionhardening 确实推荐，但没有证据表明它们与本次瘫痪有关；无需求不加依赖，按铁律逐出本批。

### 格 9：嵌套取连接死锁审计——动工前置必做

- 已查 api_day 链：get_day 的 conn 在 inbox 前 drop，week/gate/mid/ledger 各连接串行不重叠——该链安全。
- 但 154 个调用点未全数审计，凡「函数持连接调用另一函数且后者内部再取连接」的形状，写池=1 下即自锁。动工时以机械扫描+编译期无法兜底的运行测试双保险。

### 格 10：架构层（spawn_blocking/中间件顺序/tick 文件分布）——不动，VALID

- tokio+rusqlite 生态标准即 spawn_blocking 每请求一包 SQL 的逻辑边界（tokio-rusqlite 等包装库本质相同）。我们现状即此，不引入架构风险。

### 审计后方案 v2（与 v1 差异汇总）

1. A 格：连接池化不变，但形态改为双池——读池 4 / 写池 1；write_gate 信号量与中间件整层删除。
2. B 格：保留默认 wal_autocheckpoint=1000 + 每分钟 PASSIVE + 饥饿 30 分钟升 RESTART + TRUNCATE 仅作 100MB 后备。
3. C 格不变。
4. D 格只剩 busy_timeout 5s。
5. 新增格 9 前置审计为动工第一步。

---

## 附录三（2026-12-13 凌晨实证更正）：扫描链水合死亡的独立根因定罪——后台 tab 渲染冻结

上文「扫描链陪葬」一节按当时证据归因于服务端冻结波及，方向不错但不完整：服务端恢复后扫描批次仍连死六轮，说明存在独立病灶。12-13 凌晨对照实验定罪如下。

### 根因：程序化冷导航在后台 tab 上渲染冻结

- 扩展用 chrome.tabs.update 在**窗口内非活动 tab** 上发起冷导航时，Chrome 不给该 tab 的渲染管线产帧：document 挂起 95 秒以上才出现，load 事件永不 complete，水合（React 出帖）无从发生。trace 实证（batch1-6 连死全部同形）：x_home 导航后 95-110 秒 document 才出现、complete 后 30 秒宽限零帖阵亡。
- 同一窗口内同一 tab 一旦被激活（手动点击、键盘输入、或程序化 chrome.tabs.update(active:true)），渲染立即解冻，水合 7-12 秒出 5+ 帖。
- 网络慢假设死（同网络同登录态同 profile 的对照实验 7.2 秒水合）、窗口遮挡冻结假设死（unfocused 窗口内激活 tab 正常水合）、服务端连坐假设部分成立但非主因（SW 心跳冻结确实是服务端写 stall，已随池化+IO 降权解决，但批次死亡在服务端健康期同样发生）。
- **为什么以前好好的**：r29 之前扫描窗口只有 1 个 tab，导航恰好永远落在活动 tab 上，从未踩中冻结条件；锚定 tab 结构引入后扫描 tab 变成窗口内第二个（后台）tab，才必然暴雷。这是潜伏缺陷被结构变化触发，不是环境突变。

### 修复（commit 353dd6b，r34，2026-12-13 02:01 换装实证）

1. growthTab 程序化导航前一律先 chrome.tabs.update(tab.id,{active:true})——激活的是本 lane 自有 tab，只影响本窗口内前台页，不抢其他窗口焦点。
2. hydration 重试的整页 reload 前同样先 activate（冻结 tab 上 reload 同样不产帧，batch4/5 三次重试全空转实证）。
3. 重试用尽终态统一 loading 技术超时，account_unconfirmed 不再作为判死理由（慢水合期对正常页面的误报形状）。
4. page_technical 判死证据改入 stop_evidence.page_evidence，visible_notice 通道只留 access 类真停点（解 batch31 续批闸死锁）。

### 验收证据

batch7（2026-12-13 02:21 北京）生产实证：导航后 1.3 秒 complete（冻结批次 95 秒+）、批次 23 秒完工、shadow entries_total=37/inserted=13、phase=completed 正常收尾。harness 47/47 PASS。

### 剩余观察项

- 批次间接续节律与 technical_streak 清零：随成功批自然消退，无需动作。
- hydration_grace/retries/load_cap 三参数服务端可配，当前默认 30s/3 次/45s。
