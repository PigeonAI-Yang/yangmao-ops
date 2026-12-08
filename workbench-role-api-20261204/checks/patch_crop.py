p=r'target/article-crop-attribution-20261201/extension/articles.js'
src=open(p,encoding='utf-8').read()

# ---- Patch 1: crop control attribution must follow the actual shell structure.
# X nests the crop modal inside outer dialog shells, so a whole-page
# dialogs.length===1 verdict never fires there. Attribution instead requires:
# this upload session (owns input_sent, unchanged), the visible area holding
# exactly one enabled Apply control, and that control's own dialog holding
# exactly one blob/data crop image. Reports carry crop_diag evidence so a
# non-recognition receipt says *why* instead of being overwritten later.
old='''    if (input.action==="crop_cover" && dialogs.length) {
      if(!owns("cover","input_sent"))return report("crop_not_owned");
      const crop=dialogs.length===1?only(dialogs[0],'button[data-testid="applyButton"]'):null;
      const img=crop?only(dialogs[0],"img"):null;
      if (!enabled(crop)||! /^(?:Apply|应用|套用)$/i.test(label(crop)) ||
          !img?.complete||!img.naturalWidth||! /^(?:blob:https:\\/\\/x\\.com\\/|data:image\\/)/.test(img.src))
        return report("crop_unconfirmed");
      mark("cover","crop_sent");
      crop.click();return report("dispatched");
    }'''
new='''    if (input.action==="crop_cover" && dialogs.length) {
      if(!owns("cover","input_sent"))return report("crop_not_owned");
      const cropDiag=()=>({dialogs:dialogs.length,
        appliers:all(document,'button[data-testid="applyButton"]').length,
        crop_images:all(document,'img').filter(i=>/^(?:blob:https:\\/\\/x\\.com\\/|data:image\\/)/.test(i.src)).length});
      const appliers=all(document,'button[data-testid="applyButton"]').filter(el=>
        /^(?:Apply|应用|套用)$/i.test(label(el)));
      const crop=appliers.length===1&&enabled(appliers[0])?appliers[0]:null;
      const shell=crop?crop.closest('[role="dialog"],[data-testid="sheetDialog"]'):null;
      const imgs=shell?all(shell,"img").filter(i=>/^(?:blob:https:\\/\\/x\\.com\\/|data:image\\/)/.test(i.src)):[];
      const img=imgs.length===1?imgs[0]:null;
      if (!crop||!shell||!img?.complete||!img.naturalWidth)
        return report("crop_unconfirmed",{crop_diag:cropDiag(),page_state:pageState()});
      mark("cover","crop_sent");
      crop.click();return report("dispatched");
    }'''
assert src.count(old)==1, 'crop attribution anchor missing'
src=src.replace(old,new)

# ---- Patch 2: crop loop outcome tracking + failure reclassification with evidence.
old2='''      await view.change("cover_file",{file,prior:r.observed},doc);
      for(let i=0;i<16;i++) {
        const crop=await view.inspect("crop_cover",{},doc);
        if(["dispatched","already_saved"].includes(crop.status))break;
        await pause(500);
      }
      r=await view.wait(v=>exactText(v)&&!!v.observed.cover?.id&&v.observed.cover.loaded,doc);'''
new2='''      await view.change("cover_file",{file,prior:r.observed},doc);
      // 裁切循环的结果必须留证：没被识别的裁切不能被最后的 read 失败盖掉。
      // cropResolved 为假时 read 等待的失败按 crop 未结案重新归类——modal 开着
      // 时底层编辑器被 aria-hidden,read 只会报 controls_missing,那不是真因。
      let cropOutcome=null,cropResolved=false,cropRounds=0;
      for(let i=0;i<16;i++) {
        cropRounds++;
        try{
          cropOutcome=await view.inspect("crop_cover",{},doc);
        }catch(err){throw err}
        if(["dispatched","already_saved"].includes(cropOutcome.status)){cropResolved=true;break;}
        await pause(500);
      }
      try{
        r=await view.wait(v=>exactText(v)&&!!v.observed.cover?.id&&v.observed.cover.loaded,doc);
      }catch(err){
        if(!cropResolved&&(err.message==="controls_missing"||err.message==="article_readback_unconfirmed")){
          const wrapped=new Error("article_layout_crop_unrecognized");
          wrapped.evidence={...(err.evidence||{}),
            crop_rounds:cropRounds,crop_last_status:cropOutcome?.status||null,
            crop_diag:cropOutcome?.crop_diag||null,masked_reason:err.message};
          wrapped.phase=err.phase;
          throw wrapped;
        }
        throw err;
      }'''
assert src.count(old2)==1, 'crop loop anchor missing'
src=src.replace(old2,new2)

open(p,'w',encoding='utf-8',newline='').write(src)
print('patched, lines:',len(src.splitlines()))
