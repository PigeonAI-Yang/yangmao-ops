p=r'ui/role-work.tsx'
s=open(p,encoding='utf-8').read()

# 1) conditions + handler after canPlanLegacyReadback block
old='''  async function planLegacyReadback(){
    if(!window.confirm(`确认为第 ${wb.current_revision} 版登记旧草稿只读续核？\\nChrome 执行端只读核回标题、正文块、封面与正文图位；不改正文、不上传、不提交。续核窗口约三分钟。`))return;
    await postStep({step:"plan_legacy_readonly" in {}?"":""});
  }'''
# actual current text differs; use exact anchor
anchor='''  async function planLegacyReadback(){'''
assert anchor in s
# build the insertion BEFORE planLegacyReadback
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
s=s.replace(anchor,insert,1)

# 2) render button next to legacy one
old_btn='''    {canPlanLegacyReadback&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void planLegacyReadback()}>登记旧草稿只读续核</button>
    </div>}'''
new_btn='''    {canPlanLegacyReadback&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void planLegacyReadback()}>登记旧草稿只读续核</button>
    </div>}
    {canPlanReadonlyRecheck&&<div className="tabs">
      <button type="button" disabled={busy||!actor.trim()} onClick={()=>void planReadonlyRecheck()}>授权只读续核（{wb.phase==="awaiting_private_preview"?"私有预览":"重开草稿"}）</button>
    </div>}'''
assert old_btn in s
s=s.replace(old_btn,new_btn,1)
open(p,'w',encoding='utf-8').write(s)
print('ui patched')
