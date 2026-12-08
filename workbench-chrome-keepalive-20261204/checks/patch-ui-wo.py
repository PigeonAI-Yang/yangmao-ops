path = "ui/short-reconcile.tsx"
src = open(path, encoding="utf8").read()

# add jsonRequest import after the react import
old_imp = 'import React,{useState} from "react";\n'
assert src.count(old_imp) == 1
new_imp = 'import React,{useState} from "react";\nimport {jsonRequest} from "./operations";\n'
src = src.replace(old_imp, new_imp, 1)

# append the ShortWriteoff component at the end of the file (before RelatedOriginalReadback? no—append at very end)
component = '''
/* 人工销账:只对「已提交、回读未证实」(unknown)的单开放。办理人在原账号
 * 平台侧核实未发出后录入固定确认语,服务端在同一事务把单结转为未投出
 * 终态并退回授权——冻结包、提交意图与原回执全部保留可查,已发出的单
 * 永远走对账,销账入口对它们不产生任何效果。 */
export function ShortWriteoff({id,onSettled}:{id:number;onSettled:()=>void}) {
  const [confirmation,setConfirmation]=useState("");
  const [note,setNote]=useState("");
  const [busy,setBusy]=useState(false);
  const [result,setResult]=useState("");
  const required="已在平台核实未发出";
  async function writeoff() {
    if(busy||confirmation.trim()!==required)return;
    setBusy(true);setResult("");
    try {
      const reply=await jsonRequest<{state?:string;writeoff?:boolean}>("/api/browser-extension/jobs","POST",{
        action:"writeoff",id,actor:"统筹",confirmation:confirmation.trim(),note:note.trim().slice(0,200),
      });
      setResult(reply.state==="not_submitted"&&reply.writeoff?"本单已销账：结转为未投出，授权已退回，可按原流程重新排期。":
        "销账回执异常，请核对原单状态。");
      onSettled();
    }catch(error){setResult((error as Error).message);}
    finally{setBusy(false);}
  }
  return <details>
    <summary>销账（核实未发出）</summary>
    <form className="ops-form" onSubmit={event=>{event.preventDefault();void writeoff();}}>
      <p><small>仅当本人已在 @ymtuanlive 账号平台侧核实此稿<strong>未发出</strong>时使用。原提交意图与冻结包完整保留，防重不变；销账后授权退回，可重新排期。已发出的单请用上方「核对原帖」。</small></p>
      <label>确认语（照录）<input type="text" required maxLength={16} placeholder={required}
        value={confirmation} onChange={event=>setConfirmation(event.target.value)}/></label>
      <label>核实说明（可空）<input type="text" maxLength={200} placeholder="例如：重载主页后第一屏无此帖，早于与晚于它的帖子都在"
        value={note} onChange={event=>setNote(event.target.value)}/></label>
      <button type="submit" disabled={busy||confirmation.trim()!==required}>{busy?"正在销账…":"确认销账"}</button>
    </form>
    {result&&<p role="status">{result}</p>}
  </details>;
}
'''
src = src + component
open(path, "w", encoding="utf8", newline="\n").write(src)
print("ShortWriteoff added, len:", len(src))
