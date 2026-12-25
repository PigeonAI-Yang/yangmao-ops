# 随用随关对账表与自检报告（2026-12-26 站长死标准）

站长死标准：开几关几一一对应；每个开标签点必须 finally 或等价机制保证无论正常/异常/超时/崩溃标签必被关；有正当保留事由的必须注释说明。

## 一、根因诊断（为什么正常结束也没关）

站长实证「扫描开 6 个标签，6 个全没关——正常结束路径也没关」。代码级根因**不是漏写关闭调用**，而是关闭核验过严导致的系统性拒关：

1. **growth 车道**：`closeOwned` 要求标签当前 URL 与登记 target **逐字符一致**。但 X 是 SPA——水合后路由会归一化 URL（剥查询参数如 `?sort_replies=recency`、改写大小写/尾斜杠）。正常读完的标签 URL 已漂移，核验失败 → 旧逻辑标 `ownership_unconfirmed` + detached 交还 → **标签永留**。每个扫描作业 100% 中招，这就是「正常结束也没关」的机理。
2. **漂移保护的本意被用错了场景**：严核验是为保护**用户窗口里的用户标签**。但 growth/关注车道运行在**扩展自建的不聚焦专用车道窗**里——用户在车道窗内没有合法业务，窗内台账登记在册、未被真人碰过（operator_seen 未置位）的 x.com 标签就是自动化财产，漂移不等于交还。
3. **作者循环无随用随关**：旧设计里 3 个作者的标签全部活到作业终态才由大扫统一关，作业跑多久标签堆多久（1 根帖+3 作者+首页批次并行 = 站长看到的 6+ 个）。
4. **创建点裸窗期**：`tabs.create` 成功到归属落账之间的任何异常（attach 失败/核验不过）产生无任何回收路径认得的孤儿。
5. **僵尸作业无强制收口**：服务端租约死亡（4xx）后，扩展端作业永 non-terminal，大扫永远不触发，标签永久滞留。

## 二、逐车道对账表

格式：开N处/关M处（关闭位置），finally 覆盖情况。

### growth-chrome.js（本次修复对象）

| 开点 | 位置 | 修复前关闭路径 | 修复前洞 | 修复后 |
|---|---|---|---|---|
| ① `windows.create` 锚窗 | growthManagedWindow L70 | 锚是车道常驻架构，设计不收（12-21 裁决）；重复锚由 PR#158 孤儿扫描收 | attach 核验失败整窗泄出 | **+核验失败当场 `windows.remove` 整窗收** |
| ② `tabs.create` managed 页 | growthTab L530 | 终态 growthCleanup→closeOwned | (a) create→落账间异常成孤儿；(b) URL 漂移拒关永留；(c) 活到作业终态 | **+try/finally 创建点兜底（责任转移前退出必关）**；**+降级车道财产关闭（漂移页按 lane 财产关）**；**+作者循环随用随关（record 后立即关）** |
| ③ `windows.create` 非 managed 根窗 | growthTab L540 | 终态大扫证明式关闭 | 核验失败整窗泄出 | **+核验失败当场整窗收** |
| ④ `tabs.create` 非 managed 补页 | growthTab L551 | 同上 | 同②(a)(c) | **同② finally 兜底+随用随关覆盖** |

外加作业级兜底：**续跑遇服务端明确拒租（4xx）即强制终态化+大扫**（网络抖动不动，防误杀在途）。

### relationship-follow.js（本次修复对象）

| 开点 | 位置 | 修复前关闭路径 | 修复后 |
|---|---|---|---|
| ① `windows.create` 车道锚窗 | relationshipLaneWindow L164 | 车道常驻架构（同 growth 锚），设计不收；会话绑定永存 | 不动（正当保留，注释已在源码） |
| ② `tabs.create` 工作标签 | openFollowTab L194 | openFollowTab 自身错误路径已闭环（cleanupTemporary/abandonTemporary）；三条使用车道（手动命令 L949/自动执行 L1190/对账回读 L1328）全部 finally+finishFollowTab 覆盖——**finally 结构本就在** | **+finishAuto 严核验失败（url_changed/navigation_changed/close_failed/tab_still_present）时降级车道财产关闭**——同 growth 论证：车道窗+台账在册+operator_seen 未置位+x.com 或占位页=自动化财产 |

### 其余车道清点（生产 r150 现状，均已带 finally 或等效配对）

| 文件 | 开点 | 关闭配对 | finally | 备注 |
|---|---|---|---|---|
| x-read-transport.js | tabs.create×1 | finally 内 finishAuto+裸 remove 后备（L132-145） | ✅ | PR#158 已补台账登记 |
| screenshot-transport.js | tabs.create×1 | finally 内 chrome.tabs.remove+unregister（L201-209） | ✅ | 临时截图页 |
| desktop-transport.js | tabs.create×1 | **设计性保留**：工作台手动开页通道，标签开给用户用——operator_seen 置位即交还永不关；未碰过的由孤儿扫描 TTL（2h）收 | 正当保留（PR#158 注释在案） | 非泄漏 |
| x-list-transport.js | windows.create×3（含列表窗） | finally 内 finishAuto/closeOwned+settleListBeforeClaim 领取前收口（L604-677） | ✅ | 列表扫描窗 |
| x-post-metrics-transport.js | windows.create×1 | finally 内 finishAuto+waitForManagedWindowIdle（L80-83/286-333） | ✅ | 指标窗 |
| bilibili-transport.js | windows.create×1 | finally 内 finishTab→finishAuto/closeOwned（L108-130） | ✅ | B 站指标窗 |
| bilibili-chrome.js | tabs.create×1（弹出子页） | finally 内所有权证明后 chrome.tabs.remove（L477-497） | ✅ | 弹出页配对 |
| article-shell.js | tabs.create×1 | execute() 尾部 finally 统一 close 全部 owned（L450-451） | ✅ | 排版页 |
| article-transport.js | tabs.create×3 | finally 内 finishAuto（L151-167/218/239 等） | ✅ | 长文传输 |
| x-lists.js / growth-visible.js / growth-api.js / night-review.js | **不开标签**（探测/API 辅助模块） | — | — | 清点确认无开点 |

## 三、降级车道财产关闭的判据（两文件同一论证）

同时满足才动手，缺一不交：
1. 标签在**本车道专用窗**内（windowId 与作业/绑定一致）——车道窗是扩展自建 unfocused 后台窗，用户无合法业务
2. 台账仍登记为**本作业/本单**（lane+key 匹配，growth 还要求 role=page）
3. `operator_seen` 未置位——真人激活/聚焦过即坚决交还，永不自动关
4. 未 pin、未入组、非隐身、未 discarded、无 pendingUrl 在途导航
5. 当前 URL 仍是 x.com 页或本车道 reader-blank 占位页——跑到外站的一律不碰

关闭后 unregister 台账，不留尸体。关动作失败/瞬态（pendingUrl/discarded）不判终态，留 cleanupPending 下轮重试。

## 四、自检报告：每个开点的关闭保证机制

**growth-chrome.js**
- ① 锚窗：异常路径整窗收（new）；正常存续=车道架构（注释在案）；重复锚=PR#158 孤儿扫描 duplicate_anchor 收割
- ②③④ 业务标签四层保证：(1) 创建点 finally 兜底——handedOff 前任何退出当场关（幂等）；(2) 随用随关——作者 record 后立即 growthCleanupReader、根帖在作者名册确定后立即关；(3) 终态大扫 growthCleanup 全量收尾（含降级车道财产关闭，漂移页不再拒关）；(4) 作业僵尸强制收口——4xx 拒租即终态化大扫。再外一层：PR#158 周期孤儿扫描收 reader-blank 占位残渣与台账僵尸
- 语法：node --check ✅；行为 harness：growth-ssr 19/19、lane-window 54/54、orphan-sweep 35/35、night-ssr 19/19、x-list-shadow 46/46 全绿；专项单元验证 use-and-close-check **21/21**（漂移页降级关/占位页关/operator_seen 不交/出窗不交/外站不交/pinned 不交/严核验正常关/他单不交+静态调用点）

**relationship-follow.js**
- ① 锚窗：车道架构常驻（注释在案）
- ② 工作标签四层保证：(1) openFollowTab 错误路径闭环（原有）；(2) 三条使用车道 finally+finishFollowTab（原有）；(3) finishAuto 严核验失败时降级车道财产关闭（new）——X SPA 漂移页不再永留；(4) PR#158 孤儿扫描兜底占位残渣
- 语法：node --check ✅；专项单元验证 follow-close-check **9/9**（漂移降级关/operator_seen 不交/出窗不交/外站不交/无登记不交/严核验正常关/pinned 不交/他单不交/ownership_changed 不降级）；修复中捕获并修正一个 bug：audit() 返回 {rows} 对象而非数组，初版降级逻辑因此永不触发

## 五、明确保留不关的正当面（站长可查）

| 保留面 | 事由 | 关闭条件 |
|---|---|---|
| 车道锚窗+锚标签（growth/follow/unfollow） | 12-21 站长裁决的车道窗口架构，窗在锚在，是扫描基础设施不是业务残渣 | 重复锚超龄由孤儿扫描收；车道废弃时人工处置 |
| continuation 留存（operator 预填/awaiting_operation） | 人工处置面——等真人来操作 | 真人操作完由结案路径关；operator_seen 置位即交还用户 |
| access_stop evidence 现场 | 12-13 CTO 裁决的审计证据面，证据入库前不留尸原则不适用 | 证据早进数据库，PR#158 周期 evidence 重扫收 |
| desktop-open 手动开页 | 工作台「打开」按钮给用户开的页面 | 用户自己关；从未碰过的 2h TTL 后孤儿扫描收 |

## 五补、验证证据

交付物含两个可重跑单元验证（node 直接跑）：`use-and-close-check.cjs`（growth，21/21）、`follow-close-check.cjs`（follow，9/9）。两者从修复后源码提取真实函数在 vm 沙箱跑，覆盖「必须关」与「坚决不交」双向判据。另有五套既有 harness 全绿（203 项断言合计）。

## 六、未动的部分与风险申报

- **未改业务流**：所有改动只加关闭路径与收口触发，读取/导航/上报逻辑一行未动
- **x-read/screenshot/x-list/metrics/bilibili/article 各车道**理论上有同类 URL 漂移拒关风险，但它们的 URL 形态稳定（无查询参数被剥的场景少）且都有 finally+裸 remove 精确匹配后备；本次按站长点名的 growth/follow 优先修，其余车道如站长实测仍有积，按同一降级模板补
- 行为验证依赖 harness 全绿；真车实测（站长标准：开一批扫描标签确认每一个都被关）需部署后由站长验收
