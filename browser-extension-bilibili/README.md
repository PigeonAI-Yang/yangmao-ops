# 创作中心 Chrome 读取接线

本目录是独立适配候选，没有扩展 manifest。它不注册时钟、不领取短帖或 X 列表，也不从公开投稿页取得数值。

1. 原定时按既有发布助手记录选片，在原 video_collection_jobs / video_bili_probes 登记 scheduled-bili-evening 或 scheduled-bili-late。同一业务日和班键只给一个执行者；切到 Chrome 的 B 站班不再调用 Firefox。未接好时仍如实显示原执行器。
2. 在原配对扩展设置 https://member.bilibili.com/* 的受限权限，先装入 bilibili-chrome-view.js 再装入 bilibili-chrome.js。前者由原 src/bilibili_metrics_view.js 原样绑定为 BiliChromeView，不在网页执行字符串或加载远程代码。使用原扩展已有的 scripting 和 debugger，不另设调试服务。
3. 用原班唯一领取的任务调用 YangmaoBiliChrome.capture(packet, adapter)。packet 的 purpose 为 bilibili_creator_capture，并含 business_day、slot、planned_at、lease，以及 target: { account, work_id, url, episode, published_at, receipt_sha256 }。account 是字符串 UID，work_id 是精确 BV。原班校验发布原件 SHA 和领取状态；Chrome 不另选目标或时钟。领取结果未知时不重新进入 capture。
4. YangmaoBiliChrome.chromeAdapter 接收 {engine:"chrome", windowId, workId, guard, bindTab, stopForTab}。窗口是已经配对的普通 Chrome；bindTab(tabId,packet) 先登记统计专用标签并挂上响应停点，成功才返回 true。guard 检查原班是否仍持有正确账号、BV、租约且无停点，返回 {allowed:true} 或 {allowed:false,stop:{status,http_status}}。stopForTab 只交本标签本业务实际观察到的停点。钩子都不得发平台请求，退出后的标签交回沿已登记 tab ID，不动其他标签。
5. 把结果交 video_metrics.rs::finish_bili_capture。根为稿件列表，analysis 为单片分析；只有 status:"observed" 且同 UID、同 BV、观测时间、指标可核的表面入旧账。保留 engine:"chrome"。有 access_stop 时原班按该账号、bilibili-metrics 车道记实际停点；即使分析遇停点，先前确证的列表样本仍属本班。账号未确认不等于未登录，列表数据不补成分析。

11 月 29 日共享首件、19:00 手动回执和 23:45 正式回执均到达稿件管理页。记录中有一处头像及绑定浮层，旧脚本派发过 mouseenter，但未读到 UID、未进分析、零样本。本候选只在相同结构下能命中唯一头像才发一次 Chrome 原生悬停；此后仍须从头像、关联浮层或明确的当前账号菜单读到唯一实际 UID。普通导航中的空间链接不能单独证明登录账号。尚未在真实页面核验该操作是否能显示 UID。没有有效 UID 或作品证据不会生成数字。

原件见 J:/PigeonYang/yangmao-web/docs/operations/runs/2026-11-29。该日公开投稿读回为空页并标 captcha，不当作后台统计。YouTube 和视频号无新增执行器。
