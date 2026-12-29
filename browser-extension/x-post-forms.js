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
    // 12-20 testid 灭绝重建：legacy testid 全部保留为并联辅助证据，
    // 单锚失效降级不判死。编辑器锚=contenteditable+role=textbox+aria-label
    // 中英并联；关联区=引用卡/回复上下文（role=link 需含 /status/ 链接或
    // time[datetime] 才算）；主栏=primaryColumn legacy 或 main/[role=main]
    // exactly-1；卡片=article。
    const related='[data-testid="replyingTo"],[data-testid="replyContext"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]';
    const isQuoteBox=node=>node instanceof Element&&
      (node.matches('[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]')&&
       (node.querySelector('a[href*="/status/"]')||node.querySelector('time[datetime]')||
        node.querySelector('[data-testid="tweetText"],[data-testid="tweetPhoto"]')));
    const textArea='[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"],[role="textbox"][contenteditable="true"],[contenteditable="true"],[role="dialog"] textarea';
    const cardSel='article[data-testid="tweet"],article';
    if(scene==="compose") {
      const boxes=all(document,textArea);
      const frame=boxes.length===1?boxes[0].closest('[role="dialog"],[data-testid="sheetDialog"],[role="alertdialog"]'):null;
      const relatedNodes=all(frame,related+',article[data-testid="tweet"],article,[data-testid="card.wrapper"],[role="link"]').filter(isQuoteBox);
      if(!visible(frame)||relatedNodes.length)return false;
      // A native Reply/Quote composer is not a safe fallback for a new post.
      const submitRe=/^(?:Reply|Quote|回复|回覆|引用)$/i;
      return !all(frame,'[data-testid="tweetButton"],[data-testid="tweetButtonInline"],button,[role="button"]').some(node=>
        submitRe.test((node.innerText||node.getAttribute("aria-label")||"").trim()));
    }
    const legacyCols=all(document,'[data-testid="primaryColumn"]');
    const columns=legacyCols.length?legacyCols:all(document,'main,[role="main"]');
    if(columns.length!==1)return false;
    const articles=all(columns[0],cardSel).filter(row=>!row.parentElement?.closest(cardSel));
    const focalStatus=(()=>{
      const m=location.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/[1-9][0-9]{14,19}/);
      return m?"https://x.com"+m[0]:null;
    })();
    const matched=articles.filter((row,index)=>all(row,"time[datetime]").some(clock=>
      clock.closest(cardSel)===row&&clock.closest("a[href]")?.href===url)||
      (index===0&&focalStatus===url));
    if(matched.length!==1||articles[0]!==matched[0])return false;
    const root=matched[0];
    const relatedInRoot=all(root,related+',article[data-testid="tweet"],article,[role="link"]').filter(isQuoteBox);
    if(relatedInRoot.length)return false;
    // A quoted post has its own status link in the quote card, outside this
    // post's normal body text and timestamp. If ambiguous, do not settle a root.
    const links=all(root,"a[href]").filter(a=>a.href!==url&&
      /^https:\/\/x\.com\/[a-z0-9_]{1,15}\/status\/[1-9][0-9]{14,19}(?:[/?#]|$)/i.test(a.href)&&
      !a.closest('[data-testid="tweetText"],[data-testid="tweetPhoto"],[role="link"]')&&
      !relatedInRoot.some(q=>q.contains(a)));
    if(links.length)return false;
    return !all(root,'[dir="auto"],[aria-label]').some(node=>!node.closest('[data-testid="tweetText"],[data-testid="User-Name"],[data-testid="UserName"]')&&
      /^(?:Replying to|正在回复|回复给|回覆給)\s+@/i.test((node.getAttribute("aria-label")||node.innerText||"").trim()));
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

  async function settle(adapter,scope,packet,permalink) {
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
        image_count:actual.image_count,loaded_image_count:actual.image_loaded?actual.image_count:0}});
    const segment=result?.releases?.find(r=>r.id===packet.release_id)?.segments?.[0]?.progress;
    if(segment?.state!=="confirmed"||segment.attempt_id!==packet.attempt_id||segment.permalink!==permalink)
      fail("thread_backend_readback_unconfirmed");
    return {status:"confirmed",permalink,attempt_id:packet.attempt_id};
  }

  async function run(grant,adapter) {
    const {action,tabId,packet,publicUrl}=grant||{};
    const reconcile=action==="observe_thread_root";
    if((!reconcile&&action!=="thread_root")||!Number.isSafeInteger(tabId)||tabId<0||
       typeof adapter?.guard!=="function"||typeof adapter.post!=="function"||typeof adapter.readRoot!=="function")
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
        return await settle(adapter,scope,packet,permalink);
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
        return {status:"not_submitted",reason:prepared?.reason||"thread_preparation_unconfirmed",intent_recorded:false,
          ...(prepared?.identity_proof?{identity_proof:prepared.identity_proof}:{})};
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
      return await settle(adapter,scope,issued,candidate);
    } catch(error) {
      return {status:requestSent?"awaiting_public_readback":"not_submitted",intent_recorded:intent?true:requestSent?null:false,
        attempt_id:intent?.attempt_id,permalink:candidate,reason:error.message};
    } finally {running.delete(key);running.delete(tabId);}
  }

  globalThis.YangmaoPostForms=Object.freeze({protocol:"x_post_forms_v1",run});
})();
