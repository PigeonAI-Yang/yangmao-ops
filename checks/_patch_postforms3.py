path=r'target/x-thread-transport-20261201/browser-extension/x-post-forms.js'
src=open(path,encoding='utf-8').read()

# 2) run() 主体:root 逻辑保持,调用点改 readPost/新签名;新增 runReply/runObserve 与动作路由。
#    现有 run() 里 settle(adapter,scope,packet,candidate) 与 settle(adapter,scope,packet,permalink) 两处调用需更新。
src=src.replace('return await settle(adapter,scope,packet,permalink);','return await settle(adapter,scope,packet,permalink,1,null);')
src=src.replace('return await settle(adapter,scope,issued,candidate);','return await settle(adapter,scope,issued,candidate,1,null);')

# checkReplyPacket:回复段执行包的结构核验(媒体最多一张,与执行器能力一致)。
helpers='''
  function checkReplyPacket(packet,mode){
    if(!packet||packet.execution!==mode||!Number.isSafeInteger(packet.index)||packet.index<2||
       packet.account!==ACCOUNT||!POST.test(packet.parent_url||"")||
       !Number.isSafeInteger(packet.task)||packet.task<=0||!Number.isSafeInteger(packet.release_id)||packet.release_id<=0||
       !Number.isSafeInteger(packet.revision)||packet.revision<=0||!SHA.test(packet.fingerprint||"")||
       !/^\\d{4}-\\d{2}-\\d{2}$/.test(packet.day||"")||typeof packet.body!=="string"||!packet.body||
       !Array.isArray(packet.media)||packet.media.length>1||packet.media.some(m=>!SHA.test(m?.id||"")))
      fail("thread_reply_packet_unconfirmed");
  }

  // Read-only settle for an already-intented segment: no writes at all.
  // Observe the known-or-candidate permalink, prove the parent relation in
  // the same reading, post reconcile once. Missing evidence stays awaiting —
  // it is never an error to see nothing.
  async function runObserve(grant,adapter){
    const {tabId,packet}=grant;
    checkPacket(packet,packet.execution);  // execution 串两种,按其自证核
    if(packet.execution==="thread_observe_segment")checkReplyPacket(packet,"thread_observe_segment");
    if(packet.execution==="reconcile_thread_root_only")checkPacket(packet,"reconcile_thread_root_only");
    const index=packet.index;
    const parentUrl=packet.parent_url||null;
    const key=packet.day+"/"+packet.task+"/"+packet.release_id+"/"+index;
    if(running.has(key)||running.has(tabId))fail("thread_observe_busy");
    running.add(key);running.add(tabId);
    const scope={tabId,day:packet.day,task:packet.task,release_id:packet.release_id,revision:packet.revision,
      fingerprint:packet.fingerprint};
    try{
      const permalink=packet.public_url||grant.publicUrl;
      if(packet.public_url&&grant.publicUrl&&packet.public_url!==grant.publicUrl)
        fail("thread_known_permalink_changed");
      if(!permalink)return {status:"awaiting_public_readback",reason:"permalink_unconfirmed",attempt_id:packet.attempt_id};
      return await settle(adapter,scope,packet,permalink,index,parentUrl);
    }catch(error){
      return {status:"not_completed",reason:String(error?.message||error).slice(0,200)};
    }finally{running.delete(key);running.delete(tabId);}
  }

  async function runReply(grant,adapter){
    const {tabId,packet}=grant;
    checkReplyPacket(packet,"thread_segment_reply");
    if(typeof adapter.prepareReply!=="function"||typeof adapter.submitPreparedReply!=="function")
      fail("thread_shared_reply_driver_missing");
    const index=packet.index;
    const key=packet.day+"/"+packet.task+"/"+packet.release_id+"/"+index;
    if(running.has(key)||running.has(tabId))fail("thread_reply_busy");
    running.add(key);running.add(tabId);
    let requestSent=false,intent=null,candidate=null;
    const scope={tabId,day:packet.day,task:packet.task,release_id:packet.release_id,revision:packet.revision,
      fingerprint:packet.fingerprint,index};
    try{
      checkWindow(packet);
      await guard(adapter,{...scope,phase:"prepare_reply",expires_at:packet.expires_at});
      const prepared=await adapter.prepareReply({...scope,body:packet.body,media:packet.media,account:ACCOUNT,
        parent_url:packet.parent_url,expires_at:packet.expires_at});
      if(prepared?.stop)return {status:"access_stop",stop:prepared.stop,intent_recorded:false};
      if(prepared?.tab_id!==tabId||prepared.url!==packet.parent_url||prepared.account!==ACCOUNT||
         prepared.body!==packet.body||prepared.ready!==true||prepared.upload_error!==false||
         !equalIds(prepared.media_ids,imageIds(packet))||prepared.image_count!==packet.media.length||
         prepared.loaded_image_count!==packet.media.length)
        return {status:"not_submitted",reason:prepared?.reason||"thread_preparation_unconfirmed",intent_recorded:false};
      await guard(adapter,{...scope,phase:"observe_reply_editor",expires_at:packet.expires_at});
      await assertReplyShape(tabId,prepared.document_id,packet.parent_url);
      checkWindow(packet);
      const observed={tab_id:tabId,document_id:prepared.document_id,url:prepared.url,account:prepared.account,
        body:prepared.body,form:"thread_reply",observed_at:new Date().toISOString(),media_ids:prepared.media_ids,
        image_count:prepared.image_count,loaded_image_count:prepared.loaded_image_count,upload_error:prepared.upload_error};
      requestSent=true;
      const reply=await adapter.post({action:"begin_reply",release_id:packet.release_id,index,revision:packet.revision,
        fingerprint:packet.fingerprint,observed});
      if(reply?.submission?.state==="not_submitted"&&reply.submission.intent_recorded===false&&!reply.dispatch)
        return {status:"not_submitted",intent_recorded:false,reason:reply.submission.reason};
      if(reply?.submission?.state==="reconcile_only"&&reply.submission.intent_recorded===true&&!reply.dispatch)
        return {status:"awaiting_public_readback",intent_recorded:true,reason:reply.submission.reason};
      const issued=reply?.dispatch;
      if(!issued||issued.execution!=="submit_thread_reply_once")fail("thread_submit_packet_unconfirmed");
      if(issued.day!==packet.day||issued.task!==packet.task||issued.release_id!==packet.release_id||
         issued.revision!==packet.revision||issued.fingerprint!==packet.fingerprint||issued.body!==packet.body||
         issued.index!==index||issued.parent_url!==packet.parent_url||
         !equalIds(imageIds(issued),imageIds(packet))||issued.expires_at!==packet.expires_at||issued.tab_id!==tabId||
         issued.document_id!==prepared.document_id||!TICKET.test(issued.attempt_id||""))
        fail("thread_submit_packet_changed");
      intent=issued;
      await guard(adapter,{...scope,phase:"submit_reply_once",attempt_id:issued.attempt_id,expires_at:issued.expires_at});
      await assertReplyShape(tabId,issued.document_id,packet.parent_url);
      checkWindow(issued);
      const clicked=await adapter.submitPreparedReply({...scope,document_id:issued.document_id,body:issued.body,media:issued.media,
        account:ACCOUNT,parent_url:packet.parent_url,attempt_id:issued.attempt_id,intent_at:issued.intent_at,expires_at:issued.expires_at});
      if(clicked?.stop)return {status:"access_stop",stop:clicked.stop,intent_recorded:true,attempt_id:issued.attempt_id};
      if(clicked?.clicked!==true)fail("thread_submit_not_confirmed");
      candidate=POST.test(clicked.permalink||"")?clicked.permalink:null;
      return await settle(adapter,scope,issued,candidate,index,packet.parent_url);
    }catch(error){
      return {status:requestSent?"awaiting_public_readback":"not_submitted",intent_recorded:intent?true:requestSent?null:false,
        attempt_id:intent?.attempt_id,permalink:candidate,reason:String(error?.message||error).slice(0,200)};
    }finally{running.delete(key);running.delete(tabId);}
  }
'''
# insert helpers before "  async function run(grant,adapter) {"
anchor='  async function run(grant,adapter) {'
assert anchor in src,'run anchor missing'
src=src.replace(anchor,helpers+'\n'+anchor,1)

# run() 入口路由:按 action 分流;root/observe 原逻辑保持。
old_entry='''    const {action,tabId,packet,publicUrl}=grant||{};
    const reconcile=action==="observe_thread_root";
    if((!reconcile&&action!=="thread_root")||!Number.isSafeInteger(tabId)||tabId<0||
       typeof adapter?.guard!=="function"||typeof adapter.post!=="function"||typeof adapter.readRoot!=="function")
      fail("thread_root_grant_invalid");
    checkPacket(packet,reconcile?"reconcile_thread_root_only":"prepare_thread_root");'''
new_entry='''    const {action,tabId,packet,publicUrl}=grant||{};
    if(action==="thread_observe")return await runObserve(grant,adapter);
    if(action==="segment_reply")return await runReply(grant,adapter);
    const reconcile=action==="observe_thread_root";
    if((!reconcile&&action!=="thread_root")||!Number.isSafeInteger(tabId)||tabId<0||
       typeof adapter?.guard!=="function"||typeof adapter.post!=="function"||typeof adapter.readPost!=="function")
      fail("thread_root_grant_invalid");
    checkPacket(packet,reconcile?"reconcile_thread_root_only":"prepare_thread_root");'''
assert old_entry in src,'entry anchor missing'
src=src.replace(old_entry,new_entry,1)
open(path,'w',encoding='utf-8').write(src)
print('runReply/runObserve added, lines:',len(src.splitlines()))
