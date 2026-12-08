import io, hashlib
p = r"J:\PigeonYang\yangmao-ops\browser-extension-composer\COMPOSER-FIX.md"
s = io.open(p, encoding="utf-8").read()

a = """2. 初始撰写打开的自适应等待(替代固定 24 轮):
   - mount_signature 只含结构事实(个数/包含/隐藏/后代规模),
     连续 8 轮(约 4 秒)签名不变且编辑器缺位即定论
     composer_mount_stalled——挂载已停滞,空等无意义;
   - 签名仍在演化(挂载进行中)时宽限到 48 轮,覆盖慢挂载;
   - 编辑器就位、wrong_account、composer_ambiguous 照旧立即返回;
   - 失败回执新增 mount_iterations 与完整 diagnostics。"""
b = """2. 初始撰写打开的等待(替代固定 24 轮;v2 按 CTO 复核修正):
   - 不按结构静止判死:静止的页面结构不能证明懒块不会再到——
     慢块在静止数秒后到达正是必须容纳的情形(CTO 反例),
     stable>=8 提前退出已去除;
   - 等待只受两个客观边界:本单剩余执行窗(deadline,与服务端
     结算同一时钟)和有界本地等待(120 轮,实现选择非平台文献,
     明显覆盖慢网络又防止死标签占用执行窗;执行窗约束优先);
   - 就位即返回,不重开不刷新;耗尽时记未就位,实际耗时/稳定
     轮数/耗尽边界(local_wait 或 execution_window)作观测随回执,
     不编造根因;编辑器就位、wrong_account、composer_ambiguous
     照旧立即返回。"""
assert s.count(a) == 1, "anchor"
s = s.replace(a, b)

a2 = """## 离线验证(mount-wait 状态机 7/7)

真实 mountWait 代码抽取 + 桩 view 序列:编辑器立现即返、演化中持续
等待、稳定无编辑器提早定论(第 8 轮)、签名变化重置稳定计数、
稳定未满时编辑器出现不误判、wrong_account 立即终态、永演化上限
48 轮。node --check 通过。"""
b2 = """## 离线验证(mount-wait 状态机 v2,7/7)

真实 mountWait 代码抽取 + 桩 view 序列与可控截止:编辑器立现即返;
**CTO 指定反例——结构静止超过原 24 轮(30 轮同签名)后编辑器就绪,
必须通过**;演化中持续等待;wrong_account 立即终态;本地等待耗尽
只带观测不带判决(stable_rounds/elapsed_ms 照记,无 stalled 理由);
执行窗先于本地轮次约束等待;全程不产生任何 stall 判死理由。
node --check 通过。"""
assert s.count(a2) == 1, "anchor2"
s = s.replace(a2, b2)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("doc updated")
for f in [r"J:\PigeonYang\yangmao-ops\browser-extension-composer\background.js",
          r"J:\PigeonYang\yangmao-ops\browser-extension-composer\COMPOSER-FIX.md"]:
    print(f.split(chr(92))[-1], hashlib.sha256(io.open(f, "rb").read()).hexdigest().upper())
