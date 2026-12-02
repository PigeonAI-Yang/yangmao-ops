path=r'target/x-thread-transport-20261201/browser-extension/x-post-forms.js'
src=open(path,encoding='utf-8').read()

# 1) settle 泛化:index/parentUrl 参数化,readRoot→readPost 统一契约。
old_settle='''  async function settle(adapter,scope,packet,permalink) {
    if(!POST.test(permalink||"")||!TICKET.test(packet.attempt_id||"")||!Number.isFinite(Date.parse(packet.intent_at)))
      return {status:"awaiting_public_readback",reason:"permalink_unconfirmed",attempt_id:packet.attempt_id};
    await guard(adapter,{...scope,phase:"read_public",permalink,attempt_id:packet.attempt_id});
    const actual=await adapter.readRoot({...scope,permalink,body:packet.body,
      account:ACCOUNT,intent_at:packet.intent_at,expectsImage:packet.media.length===1});
    if(actual?.stop)return {status:"access_stop",stop:actual.stop,intent_recorded:true,attempt_id:packet.attempt_id};
    const published=Date.parse(actual?.published_at);
    if(actual?.tab_id!==scope.tabId||actual.url!==permalink||actual.permalink!==permalink||
       actual.account!==ACCOUNT||actual.body!==packet.body||actual.media_verified!==true||
       actual.image_count!==packet.media.length||(packet.media.length===1&&actual.image_loaded!==true)||
       !Number.isFinite(published)||Math.floor(published/1000)<Math.floor(Date.parse(packet.intent_at)/1000))
      return {status:"awaiting_public_readback",reason:"public_post_unconfirmed",attempt_id:packet.attempt_id,permalink};
    await assertShape(scope.tabId,actual.document_id,permalink,"public");
    const observed_at=new Date().toISOString();
    const result=await adapter.post({action:"reconcile_segment",release_id:packet.release_id,index:1,
      attempt_id:packet.attempt_id,observation:{account:actual.account,body:actual.body,permalink:actual.permalink,
        final_url:actual.url,parent_url:null,published_at:actual.published_at,observed_at,
        image_count:actual.image_count,loaded_image_count:actual.image_loaded?1:0}});
    const segment=result?.releases?.find(r=>r.id===packet.release_id)?.segments?.[0]?.progress;
    if(segment?.state!=="confirmed"||segment.attempt_id!==packet.attempt_id||segment.permalink!==permalink)
      fail("thread_backend_readback_unconfirmed");
    return {status:"confirmed",permalink,attempt_id:packet.attempt_id};
  }'''
new_settle='''  // Public settle for any segment: read the post on its own permalink with
  // parent-relationship evidence, post reconcile_segment, then verify the
  // backend view shows THIS segment confirmed with the same attempt. The
  // backend re-validates everything; the client check only proves the receipt
  // actually landed on the intended segment before declaring success.
  async function settle(adapter,scope,packet,permalink,index,parentUrl) {
    if(!POST.test(permalink||"")||!TICKET.test(packet.attempt_id||"")||!Number.isFinite(Date.parse(packet.intent_at)))
      return {status:"awaiting_public_readback",reason:"permalink_unconfirmed",attempt_id:packet.attempt_id};
    await guard(adapter,{...scope,phase:"read_public",permalink,attempt_id:packet.attempt_id});
    const actual=await adapter.readPost({...scope,permalink,body:packet.body,
      account:ACCOUNT,intent_at:packet.intent_at,expectsImage:packet.media.length===1,
      parent_url:parentUrl||null});
    if(actual?.stop)return {status:"access_stop",stop:actual.stop,intent_recorded:true,attempt_id:packet.attempt_id};
    const published=Date.parse(actual?.published_at);
    if(actual?.tab_id!==scope.tabId||actual.url!==permalink||actual.permalink!==permalink||
       actual.account!==ACCOUNT||actual.body!==packet.body||actual.media_verified!==true||
       actual.image_count!==packet.media.length||(packet.media.length===1&&actual.image_loaded!==true)||
       (parentUrl&&actual.parent_url!==parentUrl)||(!parentUrl&&actual.parent_url)||
       !Number.isFinite(published)||Math.floor(published/1000)<Math.floor(Date.parse(packet.intent_at)/1000))
      return {status:"awaiting_public_readback",reason:"public_post_unconfirmed",attempt_id:packet.attempt_id,permalink};
    if(!parentUrl)await assertShape(scope.tabId,actual.document_id,permalink,"public");
    const observed_at=new Date().toISOString();
    const result=await adapter.post({action:"reconcile_segment",release_id:packet.release_id,index,
      attempt_id:packet.attempt_id,observation:{account:actual.account,body:actual.body,permalink:actual.permalink,
        final_url:actual.url,parent_url:parentUrl||null,published_at:actual.published_at,observed_at,
        image_count:actual.image_count,loaded_image_count:actual.image_loaded?1:0}});
    const segment=result?.releases?.find(r=>r.id===packet.release_id)?.segments?.[index-1]?.progress;
    if(segment?.state!=="confirmed"||segment.attempt_id!==packet.attempt_id||segment.permalink!==permalink)
      fail("thread_backend_readback_unconfirmed");
    return {status:"confirmed",permalink,attempt_id:packet.attempt_id};
  }'''
assert old_settle in src,'settle anchor missing'
src=src.replace(old_settle,new_settle,1)
open(path,'w',encoding='utf-8').write(src)
print('settle generalized')
