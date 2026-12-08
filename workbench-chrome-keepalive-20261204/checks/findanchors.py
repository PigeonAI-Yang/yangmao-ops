live=open(r'target/ordered-media-058/extension/background.js',encoding='utf-8').read().splitlines()
keys=['const images=attachments.length===1','const imageShape=','phase==="upload"','image_target_already_used','const ready=proof','phase==="act"','previewSrc:image?.currentSrc','async function sourceMedia','prepared_image_resume','params.mode!==','const imageMeta=media','const windowId=await pickWindow','const reuse=job.reuse_tab','if(media){','stableComposer','const evidence=media','window_elapsed_waiting_budget','composer_changed_during_budget_wait','const click=await view','media_verified)return finish','directCall({action:"next"']
for i,l in enumerate(live):
    for k in keys:
        if k in l:
            print(i+1, k, '|', l.strip()[:110])
            break
