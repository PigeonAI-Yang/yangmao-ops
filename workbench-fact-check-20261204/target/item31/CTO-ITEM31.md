# item 31：事实校对意见自报署名

根因：旧试车把 `record_fact_check` 绑定到临时身份；在役后端未正式实现该动作。候选基于与在役 EXE 摘要一致的发布源码，独立登记同一日、稿件、X 短帖渠道、稿版的事实意见。`actor` 只作为署名保存，不限制岗位名称，不要求凭据。稿件对象和版次必须存在且为当前版；相同署名和意见可安全重试，不同内容不能覆盖已登记意见。校对意见不会作出终审决定，也不会迁到新稿版；审核面板显示当前版及历史版对应意见。

正式接口：
```text
POST /api/days/:date/drafts/:fact/x/workflow
{"action":"record_fact_check","revision":5,"actor":"校对","note":"需核对证据引用范围。"}
GET /api/days/:date/drafts/:fact/x/workflow
```
在 GET 的对应 `versions[].fact_check` 查看署名、意见和登记时间。终审从写稿的「稿件审核」读取，无需修改现有终审请求。

[后端补丁](item31-backend.patch)和[前端补丁](item31-frontend.patch)分别与对应的发布源比较；编译输入逐文件摘要核对只发现这两处差异。

[回归脚本](item31_check.py)；[实际回执](proof.txt)；[终审前可见](proof-68k8esn1/brand-before-decision.png)；[退回后保留原稿版意见](proof-68k8esn1/historical.png)。隔离端口 54235 使用 64878 的另存副本。无凭据登记后发独立 GET，意见存在且终审决定仍为空；原值重试结果不变，覆盖、陈旧稿版 409，错误稿件 404，空署名 400。终审退回后意见仍在，写新版不带入旧意见；另一个自报名称可登记。两张截图均为浏览器只读检查；隔离进程已关闭，原试车 64878 未修改。

- [后端变更](backend/src/review.rs)来自 `target/article-796-cover-reconcile-126-20261204/source`，其发行记录及原产物匹配在役旧 EXE `1ae18694700738de22ddcddad192dca0ff40cccb97e34fd0ac72df972a8948d5`。候选 `backend/target/release/yangmao-ops.exe` 为 `09893f2a5f5f028fbe9ef478d5d5ae9b1ebfa374c87488a4d0eab2b307e174d0`，沿用现有正式根目录的 build.rs。
- [前端变更](frontend/ui/main.tsx)基于在役收件箱迁移候选 `144c6dd3b21551476cebe1a25092948c5800d05518d840f10f135b914549a47c`，新入口 `296f573401f773f8fdc370eddd9e021bae9c4c8cf4951911ff2d0f90908a518d`；[静态摘要](candidate/manifest.json)，CSS、品牌图不变。

CTO 已通过验收并批准切换两件候选。须按现有受管宿主停启流程，在无业务进行时核对旧 EXE 和旧入口，备份两个文件、保留旧静态资产，追加新 JS，再由 host Pause/Resume 切换后端，原子换入口。数据库由应用启动自动创建事实意见表，不手工更改或还原业务库。异常时恢复旧 EXE 和入口、用同一宿主恢复并逐项核对；保留新表中可能已形成的业务记录。生产只读验证服务、两代资产、工作流和审核界面，真实写入的业务回执由经办岗位在正常业务时产生。
