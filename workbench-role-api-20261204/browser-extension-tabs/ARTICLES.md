# Articles 独立模块接线

共享后台用现有工作台连接加载 `articles.js`（classic service worker 可 `importScripts("articles.js")`）。此模块不注册消息、定时器或标签管理，不接受页面任意参数。**只**由共享后台把现有工作台给这个浏览器派出的长文动作送入 `globalThis.YangmaoArticles.run(grant, adapter)`。后台仍独占原本的浏览器选择、任务路由、权限和停止记录。短帖与长文共用同一个工作台时钟。

授权对象为 `{action,tabId,packet,publicUrl?}`。`tabId` 必须是后台已分配给原单的业务标签；不能根据当前活动窗口临时选择。绑定后 `packet` 携带原单的 `draft_id`、`editor`、`account`，除只读原始观察外还需 `operation`、`revision` 和 `fingerprint`。绑定前直接透传 `plan_create` 或 `inspect_create` 的建稿包，里面是 `home`、`account` 和原计划信息。Rust 源契约见 [ARTICLE-WORKBENCH.md](../ARTICLE-WORKBENCH.md)。

| 工作台授予动作 | 输入与回执 |
| --- | --- |
| `create_draft` | 后端 `plan_create` 返回 `observe_create_home` 才使用。原绑定标签可从空白到 Articles，确认正确账号、唯一创建控件与稳定的草稿 ID 基线后向工作台取 `begin_create` 一次性授权。相同页面基线下只点一次；实际出现且核准为空的新草稿才 `bind_created`。若计划返回 `reuse_draft`，直接沿旧稿，不调用创建模块。 |
| `reconcile_create` | 仅接 `inspect_create` 返回的 `reconcile_create_only`。读取尚在原会话里、可证明来自原点击的页面，或提交此前在模块已保存的实际跳转证据。不导航、不点击。若已换会话/文档且没有任何可用的旧观察，保持待核；不能根据新列表或稿件名称猜 ID。 |
| `observe_draft` | 按原 `draft_id` 只读当前已打开的精准页。识别账号、标题、结构化正文和封面/正文图位置；`cover_known=false` 无法确知是否有封面，不能当作空稿或用于装版。无点击、导航或写入。 |
| `layout` | 只接 `prepare_layout` 原回的 `execution:"adapter_required"` 包。按唯一编辑器及原稿前缀处理文字，核齐语义结构才传图。每张图只上传原始文件，绑定实际读取的 SHA、已加载的稳定媒体 ID 和正文图位；不比平台像素。向原单发送 `readback/layout`。 |
| `private_preview` | 只打开同一草稿的 `/preview` 并回读；向原单发送 `readback/private_preview`。 |
| `reopen_draft` | 从本单预览或编辑标签重新打开原编辑器；确认是重新加载后的文档，向原单发送 `readback/reopened`。 |
| `submit_due` | 只接工作台时钟派出的本单动作。现稿可核、控件唯一时发 `claim_scheduled`，原单后端登记意图后发回一次性 `scheduled_browser_submit`。在同一文档、原稿图和未过窗条件下触发唯一平台发布控件。仅识别同一动作出现的唯一明确的 Articles 发布确认；未知对话框不猜。新吐出的唯一原帖 URL 只是待核候选，不是实发结果。 |
| `observe_public` | 只打开工作台交付的精确 `publicUrl`，核作者、正文、站方时间链接和实际可见稿图；向原单发送 `read_public`。没有可信公开链接时保持待核；模块不在个人列表盲找、不重投。 |

适配对象（全部来自扩展后台，不暴露给页面）：

- `guard({tabId,url,operation,action,expires_at?})`：在操作前核对任务和标签绑定、原账号停止记录及实际观察到的登录/挑战/拒绝/限流。拒绝须抛错或返回 `false`。提交及确认前还须检查原单当前审定版、原意图、开关和截止；这两个检查不产生新意图。仅观察已绑定标签的登录/验证跳转，可用于上报停止，不自动重试。
- `post(command)`：在本机现有连接中，用原单的实际办理人调用 `POST /api/days/:date/role-work/:id/browser/draft`，外层 `{action:"article_workbench",actor,command}`。只有 HTTP 成功才返回后端 JSON。透传 `claim_scheduled` 的 `submission`，不要把任意 HTTP 409 说成有或无意图。明确 `not_submitted` 回原因；`reconcile_only`、网络丢回执及已登记意图但无原帖都只读回；`draft_creation_pending` 仅表示建稿待对账。模块的待核和停止状态不能译成「完成」。
- `navigate(tabId,url,{reloadIfSame})`：只对原工作台派发且已经绑定的标签导航。若 `reloadIfSame` 为真则同一 URL 也重新加载；让浏览器正常完成导航。不得换窗口或自动选别的稿件。
- `media(href)`：只从本机正式工作台按该稿已授予媒体地址取得原始 `ArrayBuffer` 或 `Uint8Array`。不得用平台预览字节代替传出原件。
- `enter(tabId,documentId)`：只在已定位的原稿图位、且仍是相同文档时插入一个普通换行。使用共享后台受控输入能力即可；没有此能力时，如图位还无空段则保留原草稿并返回缺项。不添加拟人停顿或按键轨迹。

保护和限制：

- 模块内只允许同一原操作、同一业务标签各有一个调用在途。媒体前保留模块的已尝试标记，对完成图保存原 SHA/平台 ID/位置；图片在途失回执只能只读看原稿，不自动重新上传。提交意图未知严禁重试，包括扩展重载。没有额外发布入口、自动时钟或草稿选择页。
- 复用封存 `scripts--x_firefox_article_draft.py.retired` 的精确编辑地址、稿件前缀、封面输入/裁切、正文图位、预览后重开及 `scripts--x_firefox_article_schedule.py.retired` 的先记意图、一次明确确认、公开回读；新实现仅用平台可见控件、正文语义和稳定媒体身份，未迁像素检查或输入节奏。
- 共享入口尚需接入；浏览器现场未验。富文本粘贴须由编辑器接受且读回完全吻合，否则停止在文字阶段。待核建稿无原草稿 ID、不明媒体、图位歧义或无法识别确认控件均保持未完成。不能据此宣称真实 Articles 已上线。
