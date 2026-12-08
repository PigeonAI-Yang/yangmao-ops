import io
p=r'target/article-pending-reconcile-20261201/extension/articles.js'
src=open(p,encoding='utf-8').read()

# ---- Patch 1: read report extras (crop dialog + dialog count) ----
old_read='''    if (input.action==="read") return report("observed",{observed,cover_known:coverKnown,
      creation_marker:'''
new_read='''    if (input.action==="read") return report("observed",{observed,cover_known:coverKnown,
      cover_crop_open:dialogs.some(d=>!!only(d,'button[data-testid="applyButton"]')),
      dialogs_open:dialogs.length,
      creation_marker:'''
assert src.count(old_read)==1, 'read patch anchor missing'
src=src.replace(old_read,new_read)

# ---- Patch 2: pending reconciliation in layoutPhased ----
old_block='''    const before=await view.wait(r=>r.status==="observed"&&r.cover_known);
    const doc=before.documentId;
    if(journal.pending)fail("article_layout_previous_effect_unknown");
'''
new_block='''    const before=await view.wait(r=>r.status==="observed"&&r.cover_known);
    const doc=before.documentId;
    // 上一尝试的写动作效果未知不能只凭账判死：预备阶段被拦下的尝试从未碰过
    // 文件控件，一律判死会把原单永久卡死。这里不为上一尝试归因，只按当前
    // 编辑器的实证分流——封面槽明示为空且稳定才清零续办；裁切待决、可见图
    // 缺上传身份链、状态无法证明，都记 distinct 失败保留现场。绝不重传未知
    // 状态，也不把审定 SHA 贴到没有上传身份链的可见图上。
    if(journal.pending){
      const pendingKind=journal.pending;
      if(before.observed.title!==material.title||!blocksEquivalent(before.observed.blocks,material.blocks))
        fail("article_text_not_equal");
      const evidenceOf=(r,resolution)=>({pending:pendingKind,resolution,
        cover_crop_open:!!r?.cover_crop_open,dialogs_open:typeof r?.dialogs_open==="number"?r.dialogs_open:null,
        cover_seen:!!r?.observed?.cover,cover_id:r?.observed?.cover?.id??null,
        inline_seen:(r?.observed?.images||[]).length});
      const failWith=(code,r,resolution)=>{const err=new Error(code);err.evidence=evidenceOf(r,resolution);throw err;};
      const reread=async()=>{
        await pause(700);
        const again=await view.inspect("read",{},doc);
        return again.status==="observed"?again:null;
      };
      const recordResolution=resolution=>{
        journal.reconciled=[...(journal.reconciled||[]),{pending:pendingKind,resolution,at:new Date().toISOString()}];
      };
      if(pendingKind==="cover"){
        if(journal.cover)fail("article_layout_journal_inconsistent");
        if(before.cover_crop_open)failWith("article_layout_crop_unsettled",before,"crop_pending");
        if(before.observed.cover)failWith("article_layout_cover_unaccounted",before,"visible_cover_without_upload_chain");
        const emptyNow=(before.dialogs_open||0)===0;
        if(!emptyNow)failWith("article_layout_cover_state_unproven",before,"slot_not_proven_empty");
        const again=await reread();
        const stable=again&&!again.observed.cover&&!again.cover_crop_open&&(again.dialogs_open||0)===0&&
          again.observed.title===material.title&&blocksEquivalent(again.observed.blocks,material.blocks);
        if(!stable)failWith("article_layout_cover_state_unproven",again||before,"slot_state_unstable");
        recordResolution("proven_empty_slot");
        journal.pending=null;await save();
      }else if(typeof pendingKind==="string"&&pendingKind.startsWith("inline:")){
        const after=Number(pendingKind.slice(7));
        const idx=journal.images.length;
        if(!Number.isInteger(after)||!material.images[idx]||material.images[idx].after!==after)
          fail("article_layout_journal_inconsistent");
        if(before.observed.images.length>idx)failWith("article_layout_inline_unaccounted",before,"visible_inline_without_upload_chain");
        if((before.dialogs_open||0)>0)failWith("article_layout_inline_unsettled",before,"picker_or_dialog_pending");
        const again=await reread();
        const stable=again&&again.observed.images.length===idx&&(again.dialogs_open||0)===0&&
          again.observed.title===material.title&&blocksEquivalent(again.observed.blocks,material.blocks);
        if(!stable)failWith("article_layout_inline_state_unproven",again||before,"inline_state_unstable");
        recordResolution("proven_not_inserted");
        journal.pending=null;await save();
      }else{
        fail("article_layout_previous_effect_unknown");
      }
    }
'''
assert src.count(old_block)==1, 'pending block anchor missing'
src=src.replace(old_block,new_block)

open(p,'w',encoding='utf-8',newline='').write(src)
print('patched ok, lines:',len(src.splitlines()))
