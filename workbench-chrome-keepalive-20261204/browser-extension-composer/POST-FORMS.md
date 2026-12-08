# X 发布文体：串帖首段接线

当前交付串帖原生首段，限纯文或单图。沿原发布单、原放行记录、原分段回执和同一工作台时钟。浏览器模块不轮询选稿、不开队列、不提供另一套稿件或授权界面。

共享 worker 可 `importScripts("x-post-forms.js")`，以 `YangmaoPostForms.run({action,tabId,packet,publicUrl?},adapter)` 办理已派的具体动作。原任务调度与账号、浏览器、标签分配由共享 worker 负责；`tabId` 须是本单专属。前端不得直接把用户填写的 URL 或正文组装成执行包。

## 原串帖 API

对于已有正式 `/api/days/:date/role-work/:id/x-thread`，所有动作仍带原办理人 `actor`：

1. 原时钟分配原单，确认在原放行时窗内，调用 `prepare_root {release_id}`。返回 `preparation.execution="prepare_thread_root"`，无提交记录。它只读校验审定稿、原段顺序、停点和实际配图；存在第二张图时明确拒绝，不丢图。向模块派 `action:"thread_root"` 并传完整 `preparation`。原稿未批准、关窗或已有意图不派这个动作。
2. 模块复用短帖原生编辑器、准确录入和原图上传，确认它是新主帖编辑器而非原生回复或引用，再向原单 `begin_root {release_id,revision,fingerprint,observed}`；后台复核即刻审定、页面、媒体、开窗和仍是首段，在原 `x_thread_segments` 写唯一 intent。明确拒绝返回 `submission:not_submitted`；已有意图返回 `reconcile_only`。只有本次 `submission:intent_recorded` 的 `dispatch.execution="submit_thread_root_once"` 才是一次提交许可，绑定同一 tab/document 和截止时刻。
3. 提交后若有真实原帖候选，按同帖精确回读作者、正文、形态、媒体实载数量和实发时间，通过现有 `reconcile_segment {release_id,index:1,attempt_id,observation}` 入账。只确认第一段；第二段仍需原账确认父帖，不能靠猜测或跳步推进。
4. 意图一旦记下后的 409/断连/未见原帖都不能重发。原单 `inspect_root {release_id,attempt_id}` 返回仅可读回的 `preparation.execution="reconcile_thread_root_only"`，支持过窗对账。模块 `action:"observe_thread_root"` 只能用同单已登记的准确链接，或后台明确派来的可核原帖候选 `publicUrl`；没有依据保持待核。

## 共享 worker adapter

- `guard({tabId,day,task,release_id,revision,fingerprint,phase,expires_at?,attempt_id?,permalink?})`：用原配对连接校验本单标签、原时钟放行及访问停点，确认出手前仍是同一份审定数据。拒绝抛错或返回 `false`。对账不要求仍在放行时窗。
- `post(command)`：用当前原发布岗在同主机调用以上串帖接口；不要把无明确结构的网络错误合成「未提交」。它不应接受任意网页代理动作。
- `prepareRoot({tabId,body,media,account,...})`：用原短帖的本账号进入路径、单一原生撰写控件、准确输入、稳定回读及原文件加载/上传。返回实读 `{tab_id,document_id,url,account,body,ready,media_ids,image_count,loaded_image_count,upload_error}` 或 `{stop}`。媒体 ID 应来自随原稿读取并逐个核对的原文件，不能由 `prepare_root` 的预期字段复制。当前不扩充拟人键鼠逻辑或像素比对。
- `submitPreparedRoot({tabId,document_id,body,media,account,attempt_id,intent_at,expires_at,...})`：调用既有实际原生提交操作前再次核对当前文档、稿图、账号和控件，并拒已过窗。只一次，返回 `{clicked,permalink?}` 或 `{stop}`。`permalink` 来源应是原单当次的真实提示或唯一可信原帖候选，不能按标题猜。
- `readRoot({tabId,permalink,body,account,intent_at,expectsImage,...})`：复用原短帖公开只读核验，返回实际 `{tab_id,document_id,url,permalink,account,body,published_at,media_verified,image_count,image_loaded}` 或 `{stop}`。模块另要求同文档可确认是独立首帖；前序父帖、引用卡或回复提示有疑义不入账。

正在等共享派单/driver 接线，构建不表示浏览器已安装或平台已收件。尚未开放：串帖第二段起的指定父帖回复、引用指定原帖、已发 Articles 链接回复、多图首段。关系目标继续使用独立的原关系稿契约，不能降级成普通首帖。
