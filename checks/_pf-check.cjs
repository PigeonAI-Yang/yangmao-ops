/* Shared worker supplies the assigned tab, original-clock grant and native composer driver. */
(() => {
  const ACCOUNT="@ymtuanlive";
  const COMPOSE="https://x.com/compose/post";
  const POST=/^https:\/\/x\.com\/ymtuanlive\/status\/[1-9][0-9]{14,19}$/;
  const SHA=/^[a-f0-9]{64}$/;
  const TICKET=/^[a-f0-9]{48}$/;
  const running=new Set();
  const fail=reason=>{throw new Error(reason);};
  const imageIds=packet=>packet.media.map(x=>x.id);
  const equalIds=(a,b)=>Array.isArray(a)&&a.length===b.length&&a.every((x,i)=>x===b[i]);
  const hasDocument=id=>typeof id==="string"&&(/^[a-f0-9]{32}$/i.test(id)||
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id));

  // An independent read-only shape check supplements the shared exact-text/media driver.
  function rootShape(url,scene) {
    if(location.href!==url||location.origin!=="https://x.com")return false;
    const visible=node=>node instanceof Element&&node.getClientRects().length>0&&
      !node.closest('[hidden],[inert],[aria-hidden="true"]')&&getComputedStyle(node).visibility==="visible";
    const all=(root,sel)=>[...(root?.querySelectorAll(sel)||[])].filter(visible);
    const related='[data-testid="replyingTo"],[data-testid="replyContext"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]';
    const textArea='[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"]';
    if(scene==="compose") {
      const boxes=all(document,textArea);
      const frame=boxes.length===1?boxes[0].closest('[role="dialog"],[data-testid="sheetDialog"]'):null;
      if(!visible(frame)||all(frame,related+',article[data-testid="tweet"],[data-testid="card.wrapper"]').length)return false;
      // A native Reply/Quote composer is not a safe fallback for a new post.
      return !all(frame,'[data-testid="tweetButton"],[data-testid="tweetButtonInline"]').some(node=>
        /^(?:Reply|Quote|回复|回覆|引用)$/i.test((node.innerText||node.getAttribute("aria-label")||"").trim()));
    }
    const columns=all(document,'[data-testid="primaryColumn"]');
    if(columns.length!==1)return false;
    const articles=all(columns[0],'article[data-testid="tweet"]').filter(row=>!row.parentElement?.closest('article[data-testid="tweet"]'));
    const matched=articles.filter(row=>all(row,"time[datetime]").some(clock=>
      clock.closest('article[data-testid="tweet"]')===row&&clock.closest("a[href]")?.href===url));
    if(matched.length!==1||articles[0]!==matched[0])return false;
    const root=matched[0];
    if(all(root,related+',article[data-testid="tweet"]').length)return false;
    // A quoted post has its own status link in the quote card, outside this
    // post's normal body text and timestamp. If ambiguous, do not settle a root.
    const links=all(root,"a[href]").filter(a=>a.href!==url&&
      /^https:\/\/x\.com\/[a-z0-9_]{1,15}\/status\/[1-9][0-9]{14,19}(?:[/?#]|$)/i.test(a.href)&&
      !a.closest('[data-testid="tweetText"],[data-testid="tweetPhoto"]'));
    if(links.length)return false;
    return !all(root,'[dir="auto"],[aria-label]').some(node=>!node.closest('[data-testid="tweetText"],[data-testid="User-Name"]')&&
      /^(?:Replying to|正在回复|回复给|回覆給)\s+@/i.test((node.getAttribute("aria-label")||node.innerText||"").trim()));
  }


  // Inline-reply scope: the editor must follow the owned parent card in
  // document order, carry a replying-to context back to the parent author,
  // and offer exactly one usable inline submit. Any ambiguity refuses the
  // write before intent can ever be recorded.
  function replyShape(url,parentId){
    if(location.origin!=="https://x.com")return false;
    const expected="/ymtuanlive/status/"+parentId;
    if(!location.pathname.toLowerCase().endsWith(expected.toLowerCase()))return false;
    const visible=node=>node instanceof Element&&node.getClientRects().length>0&&
      !node.closest('[hidden],[inert],[aria-hidden="true"]')&&getComputedStyle(node).visibility==="visible";
    const all=(root,sel)=>[...(root?.querySelectorAll(sel)||[])].filter(visible);
    const textArea='[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"]';
    const columns=all(document,'[data-testid="primaryColumn"]');
    if(columns.length!==1)return false;
    const col=columns[0];
    const articles=all(col,'article[data-testid="tweet"]').filter(row=>!row.parentElement?.closest('article[data-testid="tweet"]'));
    const parents=articles.filter(row=>all(row,"time[datetime]").some(clock=>
      clock.closest('article[data-testid="tweet"]')===row&&clock.closest("a[href]")?.pathname.toLowerCase().endsWith(expected.toLowerCase())));
    if(parents.length!==1)return false;
    const parentCard=parents[0];
    const inline=all(col,textArea).filter(box=>!box.closest('[role="dialog"]'));
    if(inline.length!==1)return false;
    const box=inline[0];
    if(!(parentCard.compareDocumentPosition(box)&Node.DOCUMENT_POSITION_FOLLOWING))return false;
    const zone=box.closest('[data-testid="cellInnerDiv"]')?.parentElement||box.parentElement;
    const ctx=[...(zone?.querySelectorAll('[dir="auto"],a[href]')||[])].filter(visible);
    const repliers=ctx.filter(node=>/^(?:Replying to|正在回复|回复给|回覆給)/i.test((node.textContent||"").trim()));
    const mentions=ctx.filter(node=>node.tagName==="A"&&/\/ymtuanlive$/i.test(node.getAttribute("href")||""));
    if(!repliers.length&&!mentions.length)return false;
    const buttons=all(col,'[data-testid="tweetButtonInline"]').filter(b=>!b.closest('[role="dialog"]'));
    return buttons.length===1&&!buttons[0].disabled&&buttons[0].getAttribute("aria-disabled")!=="true";
  }

  async function assertReplyShape(tabId,documentId,parentUrl){
    if(!hasDocument(documentId))fail("thread_document_unconfirmed");
    const parentId=(parentUrl.match(/status\/(\d{15,20})$/)||[])[1];
    if(!parentId)fail("thread_parent_url_invalid");
    const [entry]=await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
      func:replyShape,args:[parentUrl,parentId]});
    if(entry?.frameId!==0||entry.documentId!==documentId||entry.result!==true)
      fail("native_thread_reply_unconfirmed");
  }

  async function assertShape(tabId,documentId,url,scene) {
    if(!hasDocument(documentId))fail("thread_document_unconfirmed");
    const [entry]=await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
      func:rootShape,args:[url,scene]});
    if(entry?.frameId!==0||entry.documentId!==documentId||entry.result!==true)
      fail(scene==="compose"?"native_thread_root_unconfirmed":"public_root_relation_unconfirmed");
  }

  async function guard(adapter,scope) {
    if(await adapter.guard(scope)===false)fail("thread_guard_refused");
  }

  function checkPacket(packet,mode) {
    if(!packet||packet.execution!==mode||packet.index!==1||packet.parent_url!==null||packet.account!==ACCOUNT||
       !Number.isSafeInteger(packet.task)||packet.task<=0||!Number.isSafeInteger(packet.release_id)||packet.release_id<=0||
       !Number.isSafeInteger(packet.revision)||packet.revision<=0||!SHA.test(packet.fingerprint||"")||
       !/^\d{4}-\d{2}-\d{2}$/.test(packet.day||"")||typeof packet.body!=="string"||!packet.body||
       !Array.isArray(packet.media)||packet.media.length>1||packet.media.some(m=>!SHA.test(m?.id||"")))
      fail("thread_root_packet_unconfirmed");
  }

  function checkWindow(packet) {
    const date=Date.now(), opens=Date.parse(packet.opens_at), closes=Date.parse(packet.expires_at);
    if(!Number.isFinite(opens)||!Number.isFinite(closes)||date<opens||date>=closes)fail("thread_window_closed");
  }

  // Public settle for any segment: read the post on its own permalink with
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
  }


  function checkReplyPacket(packet,mode){
    if(!packet||packet.execution!==mode||!Number.isSafeInteger(packet.index)||packet.index<2||
       packet.account!==ACCOUNT||!POST.test(packet.parent_url||"")||
       !Number.isSafeInteger(packet.task)||packet.task<=0||!Number.isSafeInteger(packet.release_id)||packet.release_id<=0||
       !Number.isSafeInteger(packet.revision)||packet.revision<=0||!SHA.test(packet.fingerprint||"")||
       !/^\d{4}-\d{2}-\d{2}$/.test(packet.day||"")||typeof packet.body!=="string"||!packet.body||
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

  async function run(grant,adapter) {
    const {action,tabId,packet,publicUrl}=grant||{};
    if(action==="thread_observe")return await runObserve(grant,adapter);
    if(action==="segment_reply")return await runReply(grant,adapter);
    const reconcile=action==="observe_thread_root";
    if((!reconcile&&action!=="thread_root")||!Number.isSafeInteger(tabId)||tabId<0||
       typeof adapter?.guard!=="function"||typeof adapter.post!=="function"||typeof adapter.readPost!=="function")
      fail("thread_root_grant_invalid");
    checkPacket(packet,reconcile?"reconcile_thread_root_only":"prepare_thread_root");
    const key=packet.day+"/"+packet.task+"/"+packet.release_id;
    if(running.has(key)||running.has(tabId))fail("thread_root_busy");
    running.add(key);running.add(tabId);
    let requestSent=reconcile,intent=reconcile?packet:null,candidate=null;
    const scope={tabId,day:packet.day,task:packet.task,release_id:packet.release_id,revision:packet.revision,
      fingerprint:packet.fingerprint};
    try {
      if(reconcile) {
        const permalink=packet.public_url||publicUrl;
        if(packet.public_url&&publicUrl&&packet.public_url!==publicUrl)fail("thread_known_permalink_changed");
        return await settle(adapter,scope,packet,permalink,1,null);
      }
      if(typeof adapter.prepareRoot!=="function"||typeof adapter.submitPreparedRoot!=="function")fail("thread_shared_composer_missing");
      checkWindow(packet);
      await guard(adapter,{...scope,phase:"prepare_root",expires_at:packet.expires_at});
      const prepared=await adapter.prepareRoot({...scope,body:packet.body,media:packet.media,account:ACCOUNT,
        expires_at:packet.expires_at});
      if(prepared?.stop)return {status:"access_stop",stop:prepared.stop,intent_recorded:false};
      if(prepared?.tab_id!==tabId||prepared.url!==COMPOSE||prepared.account!==ACCOUNT||
         prepared.body!==packet.body||prepared.ready!==true||prepared.upload_error!==false||
         !equalIds(prepared.media_ids,imageIds(packet))||prepared.image_count!==packet.media.length||
         prepared.loaded_image_count!==packet.media.length)
        return {status:"not_submitted",reason:prepared?.reason||"thread_preparation_unconfirmed",intent_recorded:false};
      await guard(adapter,{...scope,phase:"observe_root",expires_at:packet.expires_at});
      await assertShape(tabId,prepared.document_id,COMPOSE,"compose");
      checkWindow(packet);
      const observed={tab_id:tabId,document_id:prepared.document_id,url:prepared.url,account:prepared.account,
        body:prepared.body,form:"thread_root",observed_at:new Date().toISOString(),media_ids:prepared.media_ids,
        image_count:prepared.image_count,loaded_image_count:prepared.loaded_image_count,upload_error:prepared.upload_error};
      requestSent=true;
      const reply=await adapter.post({action:"begin_root",release_id:packet.release_id,revision:packet.revision,
        fingerprint:packet.fingerprint,observed});
      if(reply?.submission?.state==="not_submitted"&&reply.submission.intent_recorded===false&&!reply.dispatch)
        return {status:"not_submitted",intent_recorded:false,reason:reply.submission.reason};
      if(reply?.submission?.state==="reconcile_only"&&reply.submission.intent_recorded===true&&!reply.dispatch)
        return {status:"awaiting_public_readback",intent_recorded:true,reason:reply.submission.reason};
      const issued=reply?.dispatch;
      checkPacket(issued,"submit_thread_root_once");
      if(issued.day!==packet.day||issued.task!==packet.task||issued.release_id!==packet.release_id||
         issued.revision!==packet.revision||issued.fingerprint!==packet.fingerprint||issued.body!==packet.body||
         !equalIds(imageIds(issued),imageIds(packet))||issued.expires_at!==packet.expires_at||issued.tab_id!==tabId||
         issued.document_id!==prepared.document_id||!TICKET.test(issued.attempt_id||""))
        fail("thread_submit_packet_changed");
      intent=issued;
      await guard(adapter,{...scope,phase:"submit_root_once",attempt_id:issued.attempt_id,expires_at:issued.expires_at});
      await assertShape(tabId,issued.document_id,COMPOSE,"compose");
      checkWindow(issued);
      const clicked=await adapter.submitPreparedRoot({...scope,document_id:issued.document_id,body:issued.body,media:issued.media,
        account:ACCOUNT,attempt_id:issued.attempt_id,intent_at:issued.intent_at,expires_at:issued.expires_at});
      if(clicked?.stop)return {status:"access_stop",stop:clicked.stop,intent_recorded:true,attempt_id:issued.attempt_id};
      if(clicked?.clicked!==true)fail("thread_submit_not_confirmed");
      candidate=POST.test(clicked.permalink||"")?clicked.permalink:null;
      return await settle(adapter,scope,issued,candidate,1,null);
    } catch(error) {
      return {status:requestSent?"awaiting_public_readback":"not_submitted",intent_recorded:intent?true:requestSent?null:false,
        attempt_id:intent?.attempt_id,permalink:candidate,reason:error.message};
    } finally {running.delete(key);running.delete(tabId);}
  }

  globalThis.YangmaoPostForms=Object.freeze({protocol:"x_post_forms_v1",run});
})();
