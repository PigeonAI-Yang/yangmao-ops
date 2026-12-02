# 长文日常 Chrome 传输（接线契约）

本通道把 X 长文（Articles）的执行面从工作台递给日常 Chrome 里的已配对扩展。业务时钟、授权与账本全部留在服务端 Rust；扩展不下载队列表、不推断授权、不缓存执行包重放，每次轮询只问服务端「现在给我哪一个动作」。服务端答案完全由既有的两类事实推导：`article_workbench_receipts`（装版账，由人办理 `prepare_layout` 建立）与 `x_local_dispatch`（本机排期账，由人办理 `schedule` 建立）。配对令牌只能走到这条通道能拿到的执行动作；计划建稿、排期、角色放行这些授权步骤不在通道上，代办会被服务端拒绝（详见下文「配对边界证明」）。

本文件与 [ARTICLES.md](ARTICLES.md)、[ARTICLE-WORKBENCH.md](../ARTICLE-WORKBENCH.md) 是同一套契约的三段：模块动作语义看 ARTICLES.md，原单后端账本看 ARTICLE-WORKBENCH.md，这里只定义传输派发与接线。

## 服务端（`src/article_transport.rs`，新模块）

### 路由

- `POST /api/article-transport`（18 MiB 限额）：三个动作，`next` / `report` / `command`。全部要求已配对扩展（`require_paired`）。工作台页面身份不被接受——浏览器以外的调用只会白白消耗写动作的一次派发。
- `GET /api/article-transport/media/:date/:fact/:id?task=…&operation=…`：配对扩展仅能在已派发、未交回的装版操作下，读取当前稿版装版包列出的原图；其他稿或图片不允许。

### 派生规则（`next`）

每次调用返回至多一个动作，形状 `{task, day, actor, action, operation, packet, due_at?, public_url?}`。优先级：

1. `submit_due`：`x_local_dispatch` 中 `carrier='article_workbench'` 且 `state='ready_for_browser'`、无意图、已过 `due`、未过有效截止（`coalesce(catchup_closes, closes, due+5min)`）。时钟负责标到点；真正的领取复核在模块办 `claim_scheduled` 时由服务端原子重查，此处不预支。`packet.expires_at` 取排期账的有效截止，扩展不得在此之后使用写动作。
2. 链式动作（按装版账本相位推导，每条收据行至多一个相位在缺口）：`layout`（账本 `layout` 列空）→ `private_preview`（`preview` 列空）→ `reopen_draft`（`reopened` 列空）。`layout` 的执行包带 `execution:"adapter_required"`——收据行存在本身就是人办 `prepare_layout` 已授权的证明，这里沿同一形状补签执行字段，不是重新授权。
3. `observe_public`：账本已有提交意图且尚无原帖回执时生成。已知链接可来自 `submit_due` 回执里的 `public_url_candidate`，或由原发布岗在原单登记；两者都只接受同账号准确永久链接。已派回读不能更换链接或重派。派发和回执必须对应同一链接；正文、时间及媒体仍按原材料核对。没有链接保持待核。

整条通道在以下任一情况静默（`job:null`）：长文开关 `x_article_local_dispatch` 未开（`dispatch_enabled('x_article')` 为假），或账号在 `x-article` 线有未核销停点（`held_for`）。静默时回执带 `lane_hold` 原因，工作台可见。

发布顺序沿旧发布窗：已登记提交意图且正在回读的短帖先走完本次回读；可执行的到点长文优先于尚未提交的短帖。工作台在问单、领取和提交意图三处守这条顺序。只对刚登记且未交回的意图保留短暂优先，失联后保留原单为待核，不重发、不长期锁住另一条线。采集、短帖预填及各原单的只读对账不受这条提交顺序影响。

### 派发记账与停点规则（`article_transport_runs`）

派发即记账（主键 `operation+action`）。这是传输层的操作节拍，不是业务规则：

- `layout`：**一次派发即止**。结果未回（浏览器死/断线）或失败，保持待核，由人沿原单对账。装版是写动作，未知即不重来——模块自身的本地续期账（`chrome.storage.local`）只在同一动作内生效，不构成重派依据。
- `submit_due` 和只读动作也只派发一次。失败、无回执或明确未提交均保留原结果，不在后台重新打开页面。账户级网络停点通过原单 `record_stop` 记账；即使该记账失败，明确的停点回执也停止本操作余下相位。
- 每次 `report` 把回执原文写入原单事件账（`firefox_slot_events`，action `article-transport-report`）。同一派发只接受完全相同的重复回执，新结果不能覆盖旧回执。

### 窄代理（`command`）

`{action:"command", day, task, actor, command}` 在**事务外**代理到 `article_workbench::apply`（它自己开事务，外层持事务会同库自锁）。白名单：

- 执行类：`inspect` / `readback` / `claim_scheduled`
- 只读与停点：`read_public` / `record_stop`

建稿执行面只允许已派出的一次 `begin_create` 和匹配操作的 `bind_created`；核对动作只允许 `bind_created`，不发第二次创建权限。`plan_create` / `schedule` / `release` / `begin_manual_submit` 仍只由工作台原角色办理；不开放 `inspect_create` 给通道。原办理人、稿版与绑定核验由 `article_workbench::apply` 执行。

## 配对边界证明

配对端只能操作「已获准的 task、已授权的动作、已签发的步骤」：

1. **授权步骤物理不在通道上**：窄代理白名单不含任何授权步骤，借配对令牌代办 `plan_create`/`schedule`/`release`/`begin_manual_submit` 返回 403。配对路由本身（`pair`）只接受本机工作台页面身份，令牌不能自举或轮换。
2. **任务归属服务端复核**：`article_workbench::apply` 首句校验 `actor == 原单 assignee`、kind 为 publish、状态在 claimed/delivered/received；传输端送的 `actor` 只是从 `role_work` 读出的原办理人，伪造无效。
3. **稿版原子复核**：`readback`/`claim_scheduled` 都要求账本冻结指纹与当前审定稿版一致；翻版后旧包作废，已有意图只对账。
4. **一次性语义**：`claim_scheduled` 在意图登记前完成全部业务校验并原子落 `intent`；重复领取只能拿到 `reconcile_only` 或 `not_submitted` 的明确凭据，拿不到第二个写包。
5. **材料边界**：媒体窄口只按 `local_media` 的 `day+fact+id` 精确读件，路径格式校验（id 为 64 位十六进制 SHA），不能列举或越读。

## 扩展侧（`browser-extension/article-transport.js`，新文件）

`YangmaoArticleTransport.create({engine, version, pairingToken, stops, waiting, reloading})`，只在日常 Chrome 领取，与 x-list-transport 同构：不注册消息/定时器，忙标志给重载守门。已配对的 `next` 携带 `engine:"chrome"`、`version`、`capability:"article-transport-v1"`；原单的 `article_workbench.transport` 分别显示最近报到（90 秒内）、车道开关和本次操作的逐步回执。每个动作：

1. 开无焦点普通窗口（拒绝 incognito），单标签，`stops` 挂网络停点观察。
2. 除 `observe_public` 外先导航到原编辑地址（`reopen_draft` 从 `/preview` 起步，因模块要求前一文档已在编辑/预览对象上）。
3. 用 `YangmaoArticles.run(grant, {guard, post, navigate, media, enter})` 执行；`guard` 在写类阶段前用 `inspect` 步骤复核稿版指纹与 `expires_at`，`post` 走窄代理，`media` 走配对窄口，`enter` 用 chrome.debugger 发一次普通 Enter（只在已定位原稿图位）。
4. 回执 `report`（带 `task` 供服务端核对派发归属）后关闭专窗。回执失败不自动重试——服务端写动作不重派，未回即未知。
5. 硬保险：链式动作（无 `expires_at`）单动作 30 分钟，超时即弃，如实上报。URL 精确匹配：X 若对编辑地址做重写或加参数，传输以 `transport_failed` 如实报收，不猜测跟跳。

## 接线差异（background.js 由 CTO 整合，写权在他）

四处，全部沿用 listTransport 的既有模式：

```js
// 1) 第 1 行 importScripts 追加两个模块（articles.js 是 Sol 已交付的执
//    行模块,article-transport.js 是本传输层）:
importScripts("x-lists.js", "x-list-transport.js", "articles.js", "article-transport.js");

// 2) listTransport 实例化处（现 :1022 附近）并列创建:
const articleTransport = YangmaoArticleTransport.create({engine, version:VERSION, pairingToken, stops, waiting, reloading:()=>reloading});

// 3) alarm 监听器内（现 :1027 附近）并列轮询:
void articleTransport.poll().catch(()=>{});

// 4) 两处重载守门（现 :966 与 :977 的 busy 判断）追加:
//    ... || articleTransport.busy()
```

manifest 无需改动：`scripting`/`debugger`/`storage` 与 `x.com`、`pbs.twimg.com`、`127.0.0.1` host 权限均已具备。模块不新增业务页面、不注册消息路由。

## 已知缺口（如实清单，均不阻塞接通，但验收须知）

1. **无候选链接时公开回读停在待核**：提交意图已登记但回执丢失、或平台没吐候选链接时，`observe_public` 无法派发（模块不在个人列表盲找）。恢复路径是人工在原单用精确 permalink 走既有 `read_public` 对账。
2. **layout 写动作结果丢失即卡死**：浏览器死亡或断线在装版中途，传输不重派，账本相位永远缺；沿原单对账是人工路径。这是「写动作未知不重来」铁律的代价，与发帖链一致。
3. **只读动作也可能待核**：读回内容不符或失败时，传输保留原结果，不再开窗；沿原单核对。
4. **X 改编辑地址形态会全线运输失败**：URL 精确匹配是刻意的防错跟跳，代价是对平台 URL 重写零容忍。
5. **建稿与历史边界**：只有原发布岗确认后生成的 `plan_create` 可以派给 Chrome 新建一次。已有建稿意图而未绑定时，浏览器只在原标签核对，不再点创建；若原标签丢失或上一执行没有回执，则原单待人工核对。`#8` 的旧创建待核与本通道无关。
6. **长文与短帖/名单动作可在同一账号并行**：两条传输各自忙自己的单，同一账号节奏依赖 `live_article_gate` 等既有门槛而非传输层互斥。
7. **`observe_draft` 不在自动链上**：只读原稿观察无账本相位对应，需要时由后续需求显式接入。
8. 本传输**消费** `submit_due` 的时钟状态但不驱动时钟：`ready_for_browser` 的标记、`missed` 的结算都在既有 `tick_article_browser`，Chrome 不在线时单照样过窗判 `missed`，不补发。
