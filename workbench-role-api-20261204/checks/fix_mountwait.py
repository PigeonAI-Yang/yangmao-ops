import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-composer\background.js"
s = io.open(p, encoding="utf-8").read()

# 整段替换 mountWait:去掉 stall 判死,等待只受执行窗与有界本地界限约束,
# 稳定轮数/耗时只作观测记录,不触发任何提前退出。
start = s.find("      // 初始撰写打开的自适应等待")
end_marker = "      const visible=await mountWait();"
end = s.find(end_marker)
assert start > 0 and end > start, "mountWait block not found"
replacement = """      // 初始撰写打开的等待:#11 证明编辑器挂载可能迟到(懒块加载),
      // 但静止的页面结构不能证明懒块不会再到——慢块在静止数秒后到达
      // 正是必须容纳的情形,故不按结构不变提前判死。等待只受两个客观
      // 边界约束:本单剩余执行窗(deadline,服务端结算的同一时间)和
      // 有界本地等待。就位即返回,不重开不刷新;耗尽时记未就位,
      // 实际耗时与稳定轮数只作观测随回执,不编造根因。
      const mountWait=(deadlineMs=>{
        // 本地等待上限:旧固定 24 轮(约 17 秒)被 #11 证明不足以容纳慢
        // 挂载;此值是实现选择而非平台文献,明显覆盖慢网络又不至于让
        // 死标签占用执行窗。执行窗约束优先于它。
        const LOCAL_WAIT_ROUNDS=120;
        let lastSignature=null,stable=0,iterations=0;
        const startedAt=Date.now();
        return async()=>{
          let lastException;
          for(;;){
            iterations++;
            await waiting(500);
            const value=await view("composer");
            if(value.exception)lastException=value.exception;
            if(value.reason==="page_script_exception"||value.stop)return value;
            if(value.editor||["wrong_account","composer_ambiguous"].includes(value.reason))return value;
            // 稳定轮数只是观测:签名不变说明页面结构此刻没在变,慢块
            // 仍可能随后到达——记录它供判读,绝不按它判死。
            const signature=value.diagnostics?.mount_signature||null;
            stable=signature&&signature===lastSignature?stable+1:signature?1:0;
            lastSignature=signature||lastSignature;
            const windowLeft=Number.isFinite(deadlineMs)?deadlineMs-Date.now():Infinity;
            const exhausted=iterations>=LOCAL_WAIT_ROUNDS||windowLeft<=500;
            if(exhausted)return {...value,
              exception:value.exception||lastException,
              mount_observation:{iterations,elapsed_ms:Date.now()-startedAt,stable_rounds:stable,
                bound:iterations>=LOCAL_WAIT_ROUNDS?"local_wait":"execution_window"}};
          }
        };
      })(Date.parse(job.deadline));
"""
s = s[:start] + replacement + s[end:]

# 消费侧:mount_iterations 换成 mount_observation
a2 = """      if(!visible.editor)return finish("not_submitted",{reason:visible.reason||"composer_unconfirmed",stage:"composer",
        diagnostics:visible.diagnostics,mount_iterations:visible.mount_iterations,exception:visible.exception});"""
b2 = """      if(!visible.editor)return finish("not_submitted",{reason:visible.reason||"composer_unconfirmed",stage:"composer",
        diagnostics:visible.diagnostics,mount_observation:visible.mount_observation,exception:visible.exception});"""
assert s.count(a2) == 1, "a2 missing"
s = s.replace(a2, b2)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("mountWait rewritten")
