# 原视频班如何接 Chrome 回执

本候选只有 B 站新传输模块 src/video_bili_chrome.rs、video_metrics.rs 的 B 站冻结和入账接缝，以及独立 Chrome 读取器的列表截获。没有修改 main.rs、task_admin.rs 或共享 background.js；构建出的候选不包含这些接线，不能独立开启正式班。

原 task_admin 现在同步调用各平台，随后立即 finish；宿主重启时，还会把 running B 站子单直接归为 interrupted。如果只把 Chrome 入队放进原同步捕获返回，就会在扩展领取前结班，重启也会立即关掉等待中的单。必须先保存其他三项结果，再开放 B 站领取；扩展完成 B 站子单后，原时钟读取原回执并完成同一个父 task_run。

| 共享接点 | 最小改动 |
| --- | --- |
| main.rs | 以正式授权的接管开关挂 POST /api/video-metrics/bilibili/chrome 到 video_metrics::bili_chrome::api。建议仅正常的日常服务、原 video_clock 启用且经明确切换时开放。现成配对令牌校验不变，无须新时钟。 |
| task_admin.rs 到点 | 同一车道明确选择 desktop_browser_preferences 的 bilibili-metrics=chrome，且程序已启用该接管时，在原父单为 running 后调用 prepare(app,id,day,slot,planned_at,TICK_WINDOW)。仅 ParkRequired 时执行 X、YouTube 和视频号原有业务各一次，把真实 Result<Option<Value>> 用 SavedCapture::freeze 保存到 Siblings，写入 park(&tx,id,&siblings)。同一事务写出对用户可读的“等待 Chrome 回执”与原事件，父单保持 running，不调用 finish。Waiting 不重做其他子任务；Immediate 则走原同步聚合。未启 Chrome 接管时不能把桌面打开当采样，也不能为已经冻结给 Chrome 的班回落 Firefox。 |
| task_admin.rs 定时结算及重启 | 在既有 tick 用 running_ids 查未结父单，再在原事务调用 parent(&mut tx,id,now,false)；启动恢复把 recovering 传 true，且须先于旧 reconcile_scheduled。NotChrome 走原路径，Waiting 保持原单，Ready 用 video_result 和原 merge_video_x / merge_creator_video 聚合保存的 Siblings，不再调用平台端 scheduled。若宿主在 park 前退出，Ready 的 siblings 为空，只沿旧 reconcile 分支读已落地的 X、YouTube、视频号回执。最后对同一个 id 调原 finish；事件不记为补跑。不覆盖其他三路已有的失败、停点、缺目标或样本。 |
| 扩展 background.js | 复用已有配对心跳及经确认的日常 Chrome 窗口；另开 B 站消息分支，附现有 X-YM-Extension-Pairing。POST {action:"claim"} 返回 job 或 null。同一 job 只启动一次，call capture(packet,chromeAdapter(...))；guard/checkpoint/finish 都用本 job 的 task_run 与 lease。独立适配器报告实际请求停点，统计标签仅在已绑定后导航。鉴权或回执不明不重新领取，不抢 X 或其他窗口。 |

接口 JSON 分支：

- claim：只认在原 TICK_WINDOW 内、明确归 Chrome、尚未领取且无有效停点的班。同一 day/slot/task_run 与原 video_collection_jobs 共用唯一键。原 Firefox 若先占到此键，Chrome 只读已有回执；Chrome 先占时 Firefox 原匹配请求会拒绝，不打开站点。
- guard：{action:"guard",task_run,lease}，每次导航前确认原班和停点，返回 {allowed,stop}。只有实际配对扩展能调用，关闭窗口或接管开关不会在服务器另起浏览器。
- checkpoint：{action:"checkpoint",task_run,lease,result:workList}。写下来源、同 UID、同 BV、时间和原指标确数后，浏览器才进入单片分析。相同回执可只读返回收讫，不接受同班改写列表。
- finish：{action:"finish",task_run,lease,result}。结果根节点是稿件列表，analysis 是独立表面；同一事务校验租约、记录停点、调用原 B 站存储、关闭 Chrome 子单。未知、错租约和过窗不能改写。分析页拒绝后已保存的列表可入账，分析不给数。

可从原业务日 video_metrics.jobs 的 scheduled-bili-evening / scheduled-bili-late 查 result.chrome_transport（task_run、deadline、claimed_at、disposition、replayed）。到窗时未领记录 expired_before_claim；已领却没终态记录 lease_expired_result_unknown，保留已有列表并把分析记为未知。重启不回放旧请求。领取丢回执不会重复签发租约；确认入账丢回执从原台账读取同一编号。

隔离核对条件：只有明确获准进行隔离办理时才运行。先冻结一个原父单，在不连接任何平台的情况下核两次 claim 仅第一份有 job；错租约 checkpoint/finish 要拒绝且无新样本；正确列表签收后分析报告 429，应只入列表、另记分析停止，下一次 claim 仍为空；另两份隔离父单分别无领取和已领取有列表后越过窗，只读原回执核不同停因、未重复请求且列表未丢。对照相同缓存 Siblings，四行和既有原路口径一致。此处没有执行这些场景，也没有写测试。
