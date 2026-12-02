import difflib
base_path=r'target/narrow-uifix-src/ui/role-work.tsx'
base=open(base_path,encoding='utf-8').read()
out=base

# hunk 1: insert condition+handler before planLegacyReadback
anchor='  async function planLegacyReadback(){'
print('anchor1 count:',base.count(anchor))
insert='''  /* 只读续核（预览/重开相位）：链条停在 awaiting_private_preview / awaiting_reopen 时,
   * 原办理人可在原单授权一次只读核对。登记只是台账授权——不做在线请求、不改正文、
   * 不上传、不提交；已配对 Chrome 在十分钟窗口内只读核回一次,授权随该次尝试
   * 结算自动消耗,无论成败都不自动重复。服务端完整复核稿版指纹、相位位置与在办冲突。 */
  const canPlanReadonlyRecheck=Boolean(
    transport && wb.approval_current===true && wb.current_revision!=null && wb.current_fingerprint
    && (wb.phase==="awaiting_private_preview"||wb.phase==="awaiting_reopen")
  );
  async function planReadonlyRecheck(){
    const phase=wb.phase==="awaiting_private_preview"?"private_preview":"reopen_draft";
    const label=phase==="private_preview"?"私有预览":"重开草稿";
    if(!window.confirm(`确认为第 ${wb.current_revision} 版授权一次「${label}」只读续核？\\nChrome 执行端只读核回标题、正文块、封面与正文图位；不改正文、不上传、不提交。授权十分钟内有效，随该次尝试结算自动消耗。`))return;
    await postStep({step:"plan_readonly_recheck",revision:wb.current_revision,fingerprint:wb.current_fingerprint,phase});
  }
  async function planLegacyReadback(){'''
out=out.replace(anchor,insert,1)

# hunk 2: render button
anchor2='''    {canPlanLegacyReadback&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void planLegacyReadback()}>登记旧草稿只读续核</button>
    </div>}'''
print('anchor2 count:',base.count(anchor2))
new2=anchor2+'''
    {canPlanReadonlyRecheck&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void planReadonlyRecheck()}>授权只读续核（{wb.phase==="awaiting_private_preview"?"私有预览":"重开草稿"}）</button>
    </div>}'''
out=out.replace(anchor2,new2,1)

import os
os.makedirs('target/ui-recheck-patch',exist_ok=True)
open('target/ui-recheck-patch/role-work.tsx','w',encoding='utf-8').write(out)
diff=list(difflib.unified_diff(base.splitlines(),out.splitlines(),lineterm='',n=4))
open('target/ui-recheck-patch/role-work.patch','w',encoding='utf-8').write('\n'.join(diff)+'\n')
plus=sum(1 for l in diff if l.startswith('+') and not l.startswith('+++'))
minus=sum(1 for l in diff if l.startswith('-') and not l.startswith('---'))
print('patch lines: +',plus,'-',minus,'hunks:',sum(1 for l in diff if l.startswith('@@')))
