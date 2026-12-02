import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-composer\background.js"
s = io.open(p, encoding="utf-8").read()

# ---- 2. 初始撰写打开的自适应等待:挂载演化则宽限,结构稳定无编辑器则定论
a1 = """      const visible=await until("composer",x=>x.editor||["wrong_account","composer_ambiguous"].includes(x.reason));
      if(visible.stop)return finish("access_stop",visible.stop);
      if(!visible.editor)return finish("not_submitted",{reason:visible.reason||"composer_unconfirmed",stage:"composer",
        diagnostics:visible.diagnostics,exception:visible.exception});"""
b1 = """      // 初始撰写打开的自适应等待:#11 证明编辑器挂载依赖懒块加载,慢环境
      // 里 shell 已到而编辑器迟到;同时证明空等满窗没有价值——结构稳定而
      // 编辑器仍缺位时,挂载已经停滞。签名只含结构事实(个数/包含/隐藏/
      // 后代规模),连续 8 次轮询不变且编辑器缺位即定论;挂载仍在演化
      // (签名在变)时宽限到 48 轮。宽限上限仍是有限轮次,到点不补发。
      const mountWait=(()=>{
        let lastSignature=null,stable=0,iterations=0,lastException;
        const step=async()=>{
          iterations++;
          await waiting(500);
          const value=await view("composer");
          if(value.exception)lastException=value.exception;
          if(value.reason==="page_script_exception"||value.stop)return {final:value};
          if(value.editor||["wrong_account","composer_ambiguous"].includes(value.reason))return {final:value};
          const signature=value.diagnostics?.mount_signature||null;
          stable=signature&&signature===lastSignature?stable+1:signature?1:0;
          lastSignature=signature||lastSignature;
          if(iterations>=8&&stable>=8)return {final:{...value,reason:"composer_mount_stalled",mount_iterations:iterations}};
          return iterations>=48?{final:{...value,mount_iterations:iterations}}:null;
        };
        return async()=>{
          let result=null;
          while(!(result=await step())){}
          return result.final;
        };
      })();
      const visible=await mountWait();
      if(visible.stop)return finish("access_stop",visible.stop);
      if(!visible.editor)return finish("not_submitted",{reason:visible.reason||"composer_unconfirmed",stage:"composer",
        diagnostics:visible.diagnostics,mount_iterations:visible.mount_iterations,exception:visible.exception});"""
assert s.count(a1) == 1, "a1 missing"
s = s.replace(a1, b1)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("fix2 adaptive wait written")
