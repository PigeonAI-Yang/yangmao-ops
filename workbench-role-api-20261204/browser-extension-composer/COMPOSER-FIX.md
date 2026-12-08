# 撰写框识别修复候选 —— 契约与验收说明(#11 composer_unconfirmed)

状态:独立增量,基线现役 0.3.39(background.js SHA256 前缀 B9D79747),
候选树 browser-extension-composer/ 为现役全量拷贝 + 本增量。未装载,
未动正式目录与实例,不重签/重发 #11,重排归原岗。

## 故障与证据边界

正式 #11(发布单 #36,21:58 北京到点即领)在 composer 相位失败:
candidate_count=0、writable_count=0、dialog_count=2、
same_document_binding=true。CTO 亲读留存原页(标签 1816572123,
URL /compose/post):现在同页有 2 个 tweetTextarea(嵌套双层弹层里
同一节点 + aria-hidden 祖先里的主页框),嵌套双层是常态结构,
现役最近 owning dialog 逻辑本来就对——嵌套不是根因,不得按嵌套修。

有实据的差异:#11 失败瞬间连 aria-hidden 主页框都不存在
(candidate_count=0 而非 1 出局 1 可用),说明当时整个页面挂载处于
早期停滞——React 交互已活(open_native 点击已成功)而撰写懒块未完成
加载。到 CTO 查看时编辑器已在,只是迟到。

## 修复内容(有实据的两条)

1. 拓扑感知诊断(composer 共享逻辑)——为「下次再发生」取证:
   - dialog_topology:逐弹层记录 role/嵌套子层/祖先弹层/包含
     textarea 数/aria-hidden 祖先/后代规模;
   - candidates:逐候选记出局原因 + aria_hidden_ancestor/in_dialog;
   - recent_scripts:最近完成的脚本资源条目(名称尾+耗时)作懒块
     加载旁证;
   - diagnose 相位前移到编辑器门禁之前:编辑器缺位的故障态也能
     只读返回拓扑——诊断的全部意义就在于编辑器没出现时读出为什么。
2. 初始撰写打开的等待(替代固定 24 轮;v2 按 CTO 复核修正):
   - 不按结构静止判死:静止的页面结构不能证明懒块不会再到——
     慢块在静止数秒后到达正是必须容纳的情形(CTO 反例),
     stable>=8 提前退出已去除;
   - 等待只受两个客观边界:本单剩余执行窗(deadline,与服务端
     结算同一时钟)和有界本地等待(120 轮,实现选择非平台文献,
     明显覆盖慢网络又防止死标签占用执行窗;执行窗约束优先);
   - 就位即返回,不重开不刷新;耗尽时记未就位,实际耗时/稳定
     轮数/耗尽边界(local_wait 或 execution_window)作观测随回执,
     不编造根因;编辑器就位、wrong_account、composer_ambiguous
     照旧立即返回。

## 刻意不做(无证据部分)

- 不按嵌套容器改范围逻辑:现役最近 owning dialog 已正确,写入与
  act 各相位本就共享同一 root 范围,无二层问题。
- 不加整页重导航/重试/重发:打开路径本身无缺陷证据,#11 重排归原岗。
- 不放宽唯一可写正文/账号门:所有门禁原样。

## 离线验证(mount-wait 状态机 v2,7/7)

真实 mountWait 代码抽取 + 桩 view 序列与可控截止:编辑器立现即返;
**CTO 指定反例——结构静止超过原 24 轮(30 轮同签名)后编辑器就绪,
必须通过**;演化中持续等待;wrong_account 立即终态;本地等待耗尽
只带观测不带判决(stable_rounds/elapsed_ms 照记,无 stalled 理由);
执行窗先于本地轮次约束等待;全程不产生任何 stall 判死理由。
node --check 通过。

## CTO 留存页验证指引

对标签 1816572123 只读执行 diagnose 相位注入:预期 dialog_topology
显示两条记录——外层 block 含内层、内层含 1 个 textarea,另有一条
aria_hidden_ancestor=true 的候选出局原因 not_visible。这就是正常态
拓扑基线;若某层不含 textarea 或多条含,页面结构与本次观察不同,
请先告诉我再定。
