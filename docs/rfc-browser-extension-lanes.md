# RFC v2：采集与长文装版扩展化迁移（item 250 重写版）

- 状态：送审稿 v2.1（2026-12-12，P0 四格实测收官后修订——格 b/c/d/e 实证结论入稿，窗口策略定型 normal 态+屏外坐标，linux.do 阴性车道 2 顺延）
- 前史：RFC v1（rfc-browser-routing-control-plane.md，CDP 多 browser context 架构）经 CTO msg_bae26d387ba7 裁决作废——两端物理封锁实证：(a) Chrome M136+ 封杀默认 user-data-dir 的 --remote-debugging-port（命令行带参零监听，生产实机复现）；(b) App-Bound 加密 cookie（v20 前缀密文）解密绑定原始 profile 路径，字节拷贝到任何非默认路径即不可解、Chrome 静默丢 auth_token/ct0 只剩 guest（三格实验链在案）。cookie 登录态物理不可移植 + 默认目录 CDP 物理不可用 = CDP 架构两头堵死。
- 方向（站主 2026-12-11 拍板，CTO 同信批准）：采集三车道与长文装版从 CDP 收编进浏览器扩展。「核心操作逻辑没区别，只是适配」在 lane 排单/心跳/kill-chain/取证链四层成立——这层资产全套可迁移。
- 冻结纪律：本 RFC 送审前零生产改动；实施走独立工作树（J:/PigeonYang/yangmao-ops-item250-ext，branch item250-extension-migration）。

## 0. 迁移面盘点（现状实读，非推测）

| 车道 | 现状执行基质 | 登录态需求 | 迁移目标 |
|---|---|---|---|
| X 名单采集（晨/午/晚三班六名单） | pyaireader CDP（yangmao-x.ps1 / x-morning.py） | 必需（X 登录墙） | 扩展（x-lists.js 已移植在产，见格 2.2） |
| 论坛采集（linux.do 福利版 / v2ex 五节点） | playwright CDP（yangmao-forum-read.py） | linux.do 必需注册登录 | 扩展 |
| 长文装版发布（x-article-publish） | CDP（cdp9368.mjs + 薄壳移植链） | 必需 | 扩展（articles.js 引擎已在扩展内，见格 3） |
| X 短帖发布 / 关注 / 取关 / 扫描 | 扩展（现役） | 必需 | 不动 |
| X 名单采集扩展车道（x_list_intake） | 扩展（在产） | 必需 | 不动——它是本次迁移的范式母体 |
| reddit / HN / nodeseek 扫描 | 脚本直抓 JSON/HTML，无浏览器 | 无 | 不入本 RFC（格 6.5） |

关键事实（库实读，送审前逐条复核）：x_list_intake 车道（服务端授单/到点/串行节奏/过窗结算 + 扩展只按单张指令读名单交回原件）在 11-30 至 12-04 真实跑通过——28 单 received 交付名单原件含 boundary_reached 与 visibility_wait resumed 证据，x-lists.js 的视口批量提取/状态 ID 去重/批次重叠证明/滚动停滞判定逐行移植自退役 pyaireader 并在该周生产实证。但 12-04 末批（12-05 业务日的 6 单）因业务窗口关闭全部 undelivered，此后原采集岗停止逐日签交（handover 记录止于 12/4），车道因断供停转至今，生产回到 pyaireader CDP 路径。即：扩展车道是跑通过但被断供搁置的已移植资产，不是从未验证的纸面设计，也不是持续在产的成熟通道——本 RFC 的 X 车道第一格验收因此定为「再激活验证」（格 6.1），如实降级对待。迁移的同时必须把供单机制从「原岗逐日人工签交」改为「服务端按班次自动授单」，否则同一断供死因原样复现。

## 格 1：认证面——各 lane 登录态的取得、维持与失败告警

### 1.1 共享 cookie 罐的架构后果

扩展架构下所有 lane 跑在同一个 default browser context，共享同一个 cookie 罐。Chrome 整机归工作台专用（站主 12-11 定论），无跨租户污染问题，这反而是简化：X、linux.do、v2ex 的登录态只需各维护一份，全 lane 通用。

### 1.2 逐 lane 认证方案

| 站点 | 现状登录态 | 扩展化后 | 续期纪律 |
|---|---|---|---|
| x.com | 在案（default profile 原生字节，今晨回滚救回实机验证） | cookie 自然继承，零迁移动作 | 登录墙检测命中即告警停抓+落 access_stop，人工重登；不发明自动续期（X 风控敏感面，CTO 既定裁决） |
| linux.do | **阴性（P0 格 c 实机复核 2026-12-12，证据 J:/Users/yangda01/Temp/p0-gridc-evidence.json）：受管 Chrome 未登录 linux.do**——页面完整渲染但头部为「登录」按钮无用户头像/通知铃铛，google one-tap 弹窗佐证无 discourse 会话 cookie。车道 2 迁移序列按 CTO 裁决顺延（不阻塞车道 1），登录动作需人工在受管 Chrome 完成一次后复核 | cookie 自然继承（人工登录后） | 登录墙检测命中即告警停抓，人工重登 |
| v2ex | 无需登录（公开版可匿名读，现役 forum-read 即以匿名形态工作） | 无需动作 | 无 |

### 1.3 登录失效的检测形状

复用现役 ACCESS 枚举（x_login_required/x_captcha_required/x_forbidden/x_safety_cooldown/x_rate_limited/x_hourly_request_budget_exhausted），扩展版检测锚：

- X lane：名单页渲染出登录墙 DOM（a[href="/login"] 且无 timeline article）即判 x_login_required，与 pyaireader 现行判据同形状，迁移零语义漂移。
- linux.do：标题含登录或正文出现 login-required 类名（forum_access_evidence 的 describe_denial 判据逐行移植）。
- 告警链：access stop 落库后走小时哨兵既有巡检面——链路已存在，只需扩展版 stop reason 字符串与现役枚举逐字一致（下游消费方按字符串匹配，不许发明新值）。

## 格 2：捕获面——三路方法的分工与风控评估

### 2.1 三路分工总表

| 方法 | 用在哪 | 不用在哪 | 理由 |
|---|---|---|---|
| content script / executeScript DOM 直读 | 论坛 lane 全部；X lane 名单正文提取 | GraphQL 结构化字段（回复计数、游标分页） | DOM 直读在 x-lists.js 生产实证，论坛内容是无动态 API 的静态渲染 |
| MAIN world 猴子补丁（XHR/fetch 钩） | X lane 的 GraphQL 响应捕获（timeline/列表水合） | 论坛 lane（无 GraphQL）；写操作路径 | growth-api.js 在产实证 |
| chrome.debugger 网络层 | 发布 lane 专属（mutation 取证链） | 一切采集 lane | 采集不需要；debugger 是事故高发资产，能不用就不用 |

### 2.2 猴子补丁的生产实证与平台可检测性（专格作答）

生产实证：growth-api.js 以 manifest 静态 content script（document_start, world: MAIN）在 x.com 全站安装 XHR/fetch 捕获钩，12-09 起在产。它是 api_synthetic transport 与 HomeTimeline B shadow 测产的成果载体，产出过 357KB 真实水合响应 37 entries/61 帖的捕获实证。record-only 纪律：绝不修改、不重发任何平台请求。

可检测性机理（如实回答）：页面 JS（含 X 自家脚本）理论上可以观察到 hook 痕迹——
1. XMLHttpRequest.prototype.open 被替换后 Function.prototype.toString 返回非 native code 文本；
2. 属性描述符（Object.getOwnPropertyDescriptor）形状与原生不同；
3. 时序侧信道——hook 内同步处理增加微秒级延迟。

缓解形状（现役已实施+迁移后保持）：
- toString 伪装：hook 函数的 toString 经伪装链返回 native code 文本（现役实现如此，迁移逐行保留）；
- 闭包藏引用：原函数引用只存在于闭包，不挂任何全局可见属性；
- 零写操作：不修改请求头、不重发、不拦截——单向观测在威胁模型上等同读屏幕的人，风控语义与自动操作（发帖/关注）有本质区别。

16M 账号风控语境评估（如实）：X 风控的主要信号面是行为模式（操作节奏、关注/发帖频率、会话指纹），而非 prototype 污染检测——后者误报率太高（大量合法扩展与注入工具也 patch XHR），X 公开反爬实践中未见以此为主要封禁依据的可靠公开证据。但这是推断不是实证，如实在案。业务层兜底：采集 lane 全是只读低频（六名单三班+论坛三班，日均请求量远低于正常用户浏览），即使 hook 被检测，单凭此点触发账号级风控的概率评估为低。若未来出现风控信号（验证码频次上升、登录态异常失效），第一动作是停用 MAIN world 钩退回纯 DOM 直读——DOM 直读在视觉上与真人读屏不可区分，是终极退路。该降级路径必须在架构上保持可切换（捕获层两实现并存，服务端配置切换，不许拆钩拆到无法回退）。

### 2.3 debugger 的专格答辩（infobar 与 SW 休眠）

infobar「正在调试」横幅：chrome.debugger attach 期间浏览器顶部出现横幅，detach 即消失，无法用命令行压制（--silent-debugger-extension-api 已在 M110+ 代移除）。处置三层：
1. 使用面收缩：采集 lane 全面不用 debugger（格 2.1），横幅只在发布 lane 执行窗出现——单帖约 80-90 秒，按现行 35-40 帖/日计约 1 小时/日占比，且分布在工作时段的离散窗口；
2. 视觉面归零：发布 lane 窗口按格 5 纪律最小化或屏外运行，横幅用户不可见；
3. 风险面评估：横幅只是 UI 提示，X 页面无法读取本标签是否被调试（无此 API）；debugger 自身的可检测性等价于格 2.2 的时序侧信道，风险评估同。

SW 休眠对会话存活的影响（P0 格 a 实测定稿，2026-12-12，证据 J:/Users/yangda01/Temp/p0-grids345-evidence.json + swdeath-pings.log，探针=swdeath-probe-ext 经 CDP Extensions.loadUnpacked 装入 throwaway Chrome 158）：
- (a) MV3 SW 空闲约 30 秒死亡实测确认（boot 02:57:33 → respawn 02:58:03，间隔恰 30 秒）；
- (b) chrome.debugger 会话不因 SW 死亡自动 detach 实测确认——多个死亡/重生周期内零 detach 事件，会话属浏览器层面的扩展-标签绑定，与 SW 生命周期解耦；
- (c) 重生后 SW 可重新 attach+sendCommand(Network.enable) 成功（netenabled ping 实证），会话通道在重生后功能完整；
- (d) 内存态 lane 状态随 SW 死亡蒸发（respawn 后 attached 计数归零）——**lane 状态机的设计铁律：可恢复状态必须落 storage，内存只作缓存**；
- (e) 生产 SW 实际上从不死亡：chrome.alarms.create(POLL,{periodInMinutes:0.5}) 每 ~30 秒触发 reportTelemetry+pollDue 链，生产实测心跳平均间隔 14.1s/14.6s 连续 4 小时/2.8 小时零间隙（seen_count 990/717）。SW 休眠在当前生产形状下是非事件，采集 lane 复用同一 alarm 编排即继承免疫；
- (f) 在飞 execute() 的 JS 调用栈随 SW 死亡蒸发（job174 终验（b）机理）——但因 (e)，该路径只在 SW 被外部击杀时触发，正是 item 235 硬化的覆盖域。

后果与对策（修订后）：采集 lane 执行期存活由 alarm 编排天然保证，无需新增 no-op 心跳；lane 状态机按 (d) 设计为 storage 持久+内存缓存；attach 幂等重获取可接受（(c) 实证）。

## 格 3：写入面——长文装版与短帖发布的输入方法

### 3.1 保留与废弃清单

| 资产 | 去留 | 理由 |
|---|---|---|
| Input.dispatchKeyEvent/insertText 逐字输入+verify（debugger 通道） | 保留 | X composer 是 React 受控组件，非信任事件不进编辑器状态机；这是唯一生产实证的输入通道 |
| debuggerSessions 仲裁器（refcount/owner 记账） | 保留 | 12-10 事故的直接修复成果，多 lane 共享 debugger 时它是唯一防互斥闸 |
| mutation 取证链（tails/eager/derived） | 保留 | item 231 的收官资产 |
| x-article-publish 薄壳的 CDP 输入路径 | 废弃 | CDP 整个退役 |
| articles.js 扩展内装版引擎（14 动作） | 保留并接线 | 241KB 成熟资产，X Articles 首篇已全链实证（12-08 diagram-design），它本来就在扩展里跑——迁移只是换掉它的调度上游 |

### 3.2 长文装版的扩展化形状

现状：x-article-publish 是 Node 脚本，CDP 驱动，调度上游是服务端编排+薄壳适配。目标：调度上游不变（服务端 plan_create/schedule/attempt 编排链不动），执行基质从 CDP 脚本换成扩展 lanes。articles.js 的 14 个动作已经覆盖装版全流程（create_draft/reconcile_create/observe_draft/editor_snapshot/editor_slot_repair/layout/private_preview/reopen_draft/submit_due/observe_public 等），迁移工作是把服务端薄壳的命令协议逐动作映射到扩展 lane 消息——这层映射就是适配本身，核心操作逻辑（编辑器状态机驱动、逐 slot 校验、私读核验）零改动。

输入路径逐行盘点（P0 格 d 已收官，2026-12-12，证据 J:/Users/yangda01/Temp/p0-grids345-evidence.json）：articles.js 的主输入通道是**页内合成 paste 事件**（executeScript 注入：DataTransfer 构建片段 + editor.dispatchEvent(new ClipboardEvent("paste",...))），标题走合成 InputEvent，短帖发布车道的 composer 才走 CDP Input.dispatchKeyEvent/insertText 可信键盘通道——两条车道输入路径本来就不同形，这不是缺陷是分层：长文正文量级（数千字多块）逐字键入不可行，paste 语义才是正确通道；React contenteditable 接受合成 paste 事件（生产实证：X Articles 首篇 diagram-design 全链装版成功即走此路），手术类 repair 路径按 CTO 原生树实证要求原生焦点核实后的选区粘贴、禁止合成 Range。窗口可见性维度结论：合成 paste/InputEvent 在页内 JS 派发，不经过 OS 剪贴板、不依赖 OS 焦点、不依赖窗口可见性——hidden/屏外窗口的可靠性问题是空集；唯一可见性敏感环节是水合（格 5.3 已由屏外 normal 态覆盖）。12-08 薄壳时代的 Page.bringToFront 防吞粘贴记录属 CDP 时代的后台节流语义，在扩展 executeScript 注入路径下不成立（注入直接在目标页执行，无跨进程粘贴环节）。**结论：输入路径零改造需求，迁移只需映射调度协议**。

## 格 4：lane 模型——编排、协议与 SW 生命周期

### 4.1 协议沿用 x_list_intake 范式，不重发明

每 lane 一组服务端授单协议，形状照抄 x_list_intake（生产实证）：reserve/grant/next/claim/visibility/finish/continue/revoke；服务端是唯一业务时钟（授单/到点/串行节奏/过窗结算），扩展只按单张指令执行并交回原件/回执。lane 间并发=服务端调度决策，扩展侧 lane 状态机互相独立，共享件只有 debuggerSessions 仲裁器与 tab 管理器。

供单机制自动化（12-05 断供死因的对因修复，CTO 签发入范围）：服务端按班次自动授单替代原岗逐日人工签交。硬性形状要求一格：自动授单的班次节奏必须与写手班/日报班的业务窗口联动配置化——授单逻辑读业务窗口状态而不是只按时刻表跑，业务窗口关闭时不授单。12-05 那 6 单 undelivered 正是「窗口关了单照到」的形状，修复必须让二者联动而不是简单把人工动作自动化。

| lane | 协议族 | 并发形状 |
|---|---|---|
| x-capture（六名单） | x_list_intake（已在产，零改动） | 名单串行（现役形状保持） |
| forum-capture | 新建 forum_intake（同构协议） | 论坛串行，与 x-capture 并行无互斥 |
| article-publish | extension_jobs 加 purpose=article_publish | 与短帖发布串行（同一账号写路径，防时序撞车） |
| 短帖发布/关注/扫描 | 现役不动 | 现役不动 |

### 4.2 SW 编排形状

单一 service worker 持有全部 lane 的状态机（现状即如此，background.js 已是多 lane 复合体：发布/关注/扫描/x-lists/bilibili/articles）。迁移新增的只是 forum lane 模块 + x-capture 的完整名单覆盖 + article-publish 接线。SW 休眠风险与对策见格 2.3。pollDue 的 alarms 0.5min 周期在现役已证准点率合格（心跳连续+job 准时领取），采集 lane 复用同一 alarm——但须在 P0 实测一格：alarm 唤醒后到 lane 开始执行的延迟分布（准点率证据）。

### 4.3 lane-attach 协议

CDP 版 RFC 的 lane-attach（服务端权威注册表+sentinel 契约）整个废弃——browser context 不再需要，lane 边界由扩展内部的 lane 状态机+各自 tab 组承载，不需要 Chrome 层的存储隔离。理由：全部 lane 共享同一批站点、同一登录态，隔离本来就没有收益——CDP 版需要 context 是因为它是多实例合并的妥协方案，扩展架构下这个妥协对象不存在了。

## 格 5：窗口纪律——每 lane 一窗口、用完即关、normal 态+屏外坐标运行

这是站主三条血泪指令的根治层（各类任务都得有自己的窗口、用完要关、不许开空白浏览器丢着），逐条落进架构：

1. 每 lane 独立窗口：chrome.windows.create 按 lane 建窗，窗口内 tab 属于该 lane 的执行单元。
2. 用完即关：job 终态落账即 chrome.windows.remove 整窗。只有两类长存窗口：(a) 维护页（若开）；(b) 用户手工开的标签。扩展开的窗口带 lane 标记（session storage 或首 tab URL 锚），重启后孤儿窗口由 SW 启动时扫描回收。静止状态=零 lane 窗口——这是与 CDP 时代的根本区别：CDP 需要常驻浏览器实例挂调试端口，扩展架构下浏览器可以只留一个空窗甚至零窗口运行（SW 是事件驱动的，不依赖任何页面存在）。
3. normal 态+屏外坐标运行（P0 格 b 实测定稿，2026-12-12 证据 J:/Users/yangda01/Temp/p0-gridb-evidence.json，CTO msg_0022844d6f98 裁决钉入）：
   一、lane 窗口必须 normal 态+屏外坐标（推荐坐标系：正象限超出主屏右缘，如 x=2600+，与 12-11 扫描器救活位一致）；
   二、minimized 一律禁止——它在引擎层物理死亡：实测最小化窗口在有无抗冻结参数下 IO/滚动/rAF 全部完全冻结（vis=hidden，增量 io+0/sc+0/raf+0~1/60s），抗冻结参数救不了它；
   三、屏外坐标必须保证不与任何可视显示器区域相交（多显示器环境按虚拟屏幕并集计算，实现时枚举显示器边界取并集外坐标）。
   机理如实记录（CTO 修正的表述，不许写错误类比）：屏外窗口不是被遮挡的窗口——它根本不进入与其他窗口的覆盖关系，Chrome 遮挡检测计算的是窗口矩形交集，屏外矩形交集为零，所以它既不被遮挡也不被节流（实测 vis=visible、raf+7223/io+42/scroll+85 满帧存活）；真正会被 Chrome 节流的是「被其他窗口完全盖住」，两者是不同的物理状态。
   外推台阶如实钉死：合成页验证的是引擎行为，X 自家 JS 是否另有 visibility 门控属未验证假设——车道 1 首跑双跑对照自然覆盖这一格，若实测发现 X 层有附加门控则如实中断上报，不得用「引擎已证」外推遮掩平台层差异。
4. 压窗：window-keeper 实证不在役，从零设计且可能不需要——窗口用完即关后压窗的对象不存在了。唯一残留场景是执行中的窗口被用户看到，评估为可接受（执行窗以分钟计、最小化或屏外）。

## 格 6：迁移序列——逐车道、双跑对照、回退点

### 6.1 序列（每车道独立验收，前一车道收官才开下一车道）

| 序 | 车道 | 内容 | 验收格（每格实机证据） | 回退点 |
|---|---|---|---|---|
| 1 | x-capture | 再激活 x_list_intake 覆盖六名单全日三班+供单机制改服务端自动授单（修复 12-05 断供死因），退役 pyaireader X 路径 | 首单再激活实机验证（名单页渲染/提取/原件落盘/边界证据）+与 CDP 旧路径双跑对照不少于连续三个完整班次（晨/午/晚各一），条目重合率不低于 95% 且边界证据等价；access stop 判据逐字一致 | pyaireader 脚本冻结不删，配置切回即恢复 |
| 2 | forum-capture | forum lane 模块新建，退役 playwright forum-read | linux.do 登录态实机验证+三论坛各一批原件与旧路径双跑对照 | 同上 |
| 3 | article-publish | 薄壳命令协议映射扩展 lane，退役 CDP 输入路径 | 一篇真实长文全链（建稿/装版/私读/提交/公开核验）端到端，与现役薄壳产物逐格比对 | 薄壳脚本冻结不删 |

### 6.2 双跑纪律

新旧双跑只读车道安全（采集无写操作），写车道（article-publish）禁止双跑——验收靠单跑+逐格比对产物，不靠平行写。

### 6.3 迁移期间冻结边界

- 迁移工作树：J:/PigeonYang/yangmao-ops-item250-ext，branch item250-extension-migration；
- 生产 main 只接受急诊修复，任何迁移相关字节不提前换装；
- 扩展换装走既有纪律：BUILD_ID 换戳+SW 文件名戳同步+心跳实读+四格证据链；
- 服务端车道协议新增（forum_intake 等）随批次入库换装，服务端先行原则不变（deny_unknown_fields 教训）。

### 6.4 验收总闸

「完成实机验收再切换」（站主原话）逐车道落实为：验收格全过 → CTO 审签 → 配置切换生效（调度侧指向新 lane）→ 旧路径冻结保留至少 7 天观察期 → 无异议再删。每车道的切换是配置翻转不是字节换装，回退成本=翻转回去。

### 6.5 reddit/HN/nodeseek lane 处置

这三者无登录态需求、无浏览器依赖（直抓 JSON/HTML 的脚本），既不在 CDP 架构受害面内，也不需要扩展化——脚本直抓比浏览器渲染读取更快更稳。Edge 上跑的 Reddit 采集若实为浏览器渲染形态，则同 forum lane 处理（迁移进扩展）；若是脚本形态，维持现状不动。实施第一步实读 reddit-scan 现状定夺，如实申报。

## 格 7：核验链整合——tweet_rest_id 直读核验的落位

CTO 已裁必修（msg_b9dbfab5d271 格三）：readback 路径改为「derived.tweet_rest_id 在场即导航该 status URL 直读正文/作者/时间戳三格核对」，与 profile 索引时序脱钩；重扫窗 88s→5min 作兜底加深；unknown 后延迟复核（5/15min 自动回读更正）并入 235/236 硬化链同域设计。

落位：这是发布 lane 的 readback 改造，与采集迁移无耦合，但同属本批次扩展字节演进，进本 RFC 实施清单第三车道（article-publish）同期实施——因为直读 status 页复用的就是扩展的 tab 管理与 DOM 读取能力，与迁移后形状同源。job161 第二例 published-but-hidden 实证（本班）再次证明此改造的迫切性：重扫依赖 profile 索引的现行形状在索引延迟面前必然误杀。

## 格 8：旧资产处置

| 资产 | 处置 | 时点 |
|---|---|---|
| CDP 9368 端口与启动参数 | 从 watchdog 启动参数移除 | 车道 1 切换后（不再需要任何 CDP 消费方时） |
| pyaireader（X 路径） | 冻结 → 观察 7 天 → 归档删除 | 车道 1 切换+观察期 |
| playwright forum-read | 冻结 → 归档 | 车道 2 切换+观察期 |
| x-article-publish CDP 薄壳 | 冻结 → 归档 | 车道 3 切换+观察期 |
| playwright 87.4MB runtime | 重算：采集与长文全部扩展化后 playwright 的最后消费方消失——item 216 的 playwright 保留裁决前提失效，runtime 分体设计案的范围应收缩为 python 本体+依赖，playwright 从 runtime 工件移除（87MB 减负）。这是本迁移对 item 216 的直接改写，建议移除，终审权属 CTO | item 216 设计案阶段 |
| window-keeper（已实证不在役） | 不重建（格 5.4） | — |
| Edge 浏览器上的一切羊毛团残留 | 全部清退（Edge 是站主个人浏览器，绝对不碰） | 迁移收官时盘点清理 |

## 格 9：冻结纪律与逐车道验收格

1. 送审前零生产改动——本 RFC 及工作树内一切工件在 CTO 签发前不进生产。
2. P0 实测矩阵（**四格全部收官，2026-12-12**，机器可读证据在 J:/Users/yangda01/Temp/p0-gridb-evidence.json、p0-gridc-evidence.json、p0-grids345-evidence.json、swdeath-pings.log）：
   a. ✅ SW 静止死亡/重生/debugger 会话存活——实测定稿见格 2.3（死亡 30s 确认、会话存活、重生可用、内存蒸发、生产 alarm 免疫）；
   b. ✅ 最小化窗口滚动水合判定——**minimized 引擎层物理死亡，lane 窗口策略定型 normal 态+屏外坐标**，见格 5.3；
   c. ✅ linux.do 登录态实机复核——**阴性（未登录）**，车道 2 顺延不阻塞车道 1，见格 1.2；
   d. ✅ articles.js 输入路径逐行盘点——主通道=页内合成 paste 事件，可见性维度空集，零改造需求，见格 3.2；
   e. ✅ 派发准点率实测（格 4.2 顺带收官）：生产 24 单 claimed-due 滞后中位数 +11.0s、23/24 在 24s 内，与单一 30s alarm 时钟吻合——采集 lane 继承同一时钟无回归，若业务要求更严准点率需缩短 poll 周期或事件驱动唤醒（当前无此需求）。
3. 逐车道验收格按格 6.1 表执行，每格实机证据，CTO 审签后切换。
4. 中断即实报，不补位；任何 rollback 触发条件（input_debugger_unavailable/attach 系错误/finish 拒收）沿用现役纪律。

## 附：与 item 231/235/236/216 的边界

- item 231（吞帖取证）：决胜样本持续积累中，核验链改造（格 7）并入本批次；取证链本身已在产不动。
- item 235/236（execute 悬挂硬化/延迟复核）：CTO 裁架构中立，修主枝不等本 RFC。
- item 216（runtime 分体）：排期在迁移收官后，playwright 结论待格 8 裁决落地。
