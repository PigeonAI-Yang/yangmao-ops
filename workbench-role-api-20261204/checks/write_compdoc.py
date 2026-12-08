import io
doc = """# 撰写框识别修复候选 —— 契约与验收说明(#11 composer_unconfirmed)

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
2. 初始撰写打开的自适应等待(替代固定 24 轮):
   - mount_signature 只含结构事实(个数/包含/隐藏/后代规模),
     连续 8 轮(约 4 秒)签名不变且编辑器缺位即定论
     composer_mount_stalled——挂载已停滞,空等无意义;
   - 签名仍在演化(挂载进行中)时宽限到 48 轮,覆盖慢挂载;
   - 编辑器就位、wrong_account、composer_ambiguous 照旧立即返回;
   - 失败回执新增 mount_iterations 与完整 diagnostics。

## 刻意不做(无证据部分)

- 不按嵌套容器改范围逻辑:现役最近 owning dialog 已正确,写入与
  act 各相位本就共享同一 root 范围,无二层问题。
- 不加整页重导航/重试/重发:打开路径本身无缺陷证据,#11 重排归原岗。
- 不放宽唯一可写正文/账号门:所有门禁原样。

## 离线验证(mount-wait 状态机 7/7)

真实 mountWait 代码抽取 + 桩 view 序列:编辑器立现即返、演化中持续
等待、稳定无编辑器提早定论(第 8 轮)、签名变化重置稳定计数、
稳定未满时编辑器出现不误判、wrong_account 立即终态、永演化上限
48 轮。node --check 通过。

## CTO 留存页验证指引

对标签 1816572123 只读执行 diagnose 相位注入:预期 dialog_topology
显示两条记录——外层 block 含内层、内层含 1 个 textarea,另有一条
aria_hidden_ancestor=true 的候选出局原因 not_visible。这就是正常态
拓扑基线;若某层不含 textarea 或多条含,页面结构与本次观察不同,
请先告诉我再定。
"""
io.open(r"J:\PigeonYang\yangmao-ops\browser-extension-composer\COMPOSER-FIX.md", "w", encoding="utf-8", newline="\n").write(doc)
print("doc written")
import hashlib
for f in [r"J:\PigeonYang\yangmao-ops\browser-extension-composer\background.js",
          r"J:\PigeonYang\yangmao-ops\browser-extension-composer\COMPOSER-FIX.md"]:
    print(f.split(chr(92))[-1], hashlib.sha256(io.open(f, "rb").read()).hexdigest().upper())
