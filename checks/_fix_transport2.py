path=r'target/x-thread-transport-20261201/browser-extension/x-thread-transport.js'
src=open(path,encoding='utf-8').read()

# 1) 注入式读回原语:compose(弹层)与 reply(行内)两种作用域的编辑器状态读回。
#    填好不等于证据——证据必须是注入读到的编辑器实际状态。
probe_impl='''
    /* 编辑器读回(证据,不是自证):正文逐字、附件计数、附件图片字节载完、
     * 上传错误标志,全部注入页面实读。compose 限定唯一可见 dialog 内,
     * reply 限定非 dialog 的行内编辑器;读不到或计数不明如实返回。 */
    function editorReadback(sceneKind) {
      const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
        !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
      const sel = '[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"]';
      const boxes = [...document.querySelectorAll(sel)].filter(visible).filter(box =>
        sceneKind === "compose" ? !!box.closest('[role="dialog"],[data-testid="sheetDialog"]')
          : !box.closest('[role="dialog"]'));
      if (boxes.length !== 1) return {error:"editor_count", count:boxes.length};
      const ed = boxes[0];
      const scope = sceneKind === "compose"
        ? (ed.closest('[role="dialog"],[data-testid="sheetDialog"]') || ed.parentElement)
        : (ed.closest('[data-testid="cellInnerDiv"]')?.parentElement || ed.parentElement);
      const walk = node => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent;
        if (node.nodeType !== Node.ELEMENT_NODE) return "";
        if (node.tagName === "BR") return "\\n";
        const block = ["DIV","P"].includes(node.tagName);
        const out = [...node.childNodes].map(walk).join("");
        return block ? "\\n" + out : out;
      };
      const text = walk(ed).replace(/^\\n/, "");
      const photos = [...scope.querySelectorAll('[data-testid="attachments"] img,[data-testid="tweetPhoto"] img')]
        .filter(img => img instanceof Element);
      const loaded = photos.filter(img => img.complete && img.naturalWidth > 0).length;
      const errNodes = [...scope.querySelectorAll('[role="alert"],[data-testid="error-detail"]')].filter(visible);
      return {ok:true, text, attachmentCount:photos.length, loadedCount:loaded,
        uploadError: errNodes.length > 0};
    }

    async function readEditorState(tabId, documentId, sceneKind) {
      const target = documentId ? {tabId, documentIds:[documentId]} : {tabId};
      const [entry] = await chrome.scripting.executeScript({target, func: editorReadback, args:[sceneKind]});
      return entry?.result || {error:"script_result_missing"};
    }
'''
anchor='    // —— adapter:交 YangmaoPostForms.run 的执行面 ——'
assert anchor in src,'adapter anchor missing'
src=src.replace(anchor,probe_impl+'\n'+anchor,1)

# 2) prepareRoot:返回实证来自读回,不是输入回声。
old='''          // 填写实证:编辑器读回与审定正文逐字一致、媒体数量与装载一致。
          return {
            tab_id: ctx.tabId, url: COMPOSE, account: ACCOUNT, body: input.body,
            ready: true, document_id: ctx.documentId,
            media_ids: input.media.map(m => m.id), image_count: input.media.length,
            loaded_image_count: input.media.length, upload_error: false,
            uploaded_sha: uploadedSha,
          };'''
new='''          // 填写实证:注入读回编辑器实际状态——正文必须逐字等于审定稿,
          // 附件计数/载完/错误如实读取;与输入不符就是不符,绝不用输入回声冒充。
          const proof = await readEditorState(ctx.tabId, ctx.documentId, "compose");
          if (!proof.ok) return {reason: proof.error || "composer_readback_missing"};
          if (proof.uploadError) return {reason:"thread_upload_error_visible", upload_error:true};
          if (proof.text !== input.body) return {reason:"composer_text_mismatch",
            got:(proof.text||"").slice(0,200)};
          return {
            tab_id: ctx.tabId, url: COMPOSE, account: ACCOUNT, body: proof.text,
            ready: true, document_id: ctx.documentId,
            media_ids: input.media.map(m => m.id), image_count: proof.attachmentCount,
            loaded_image_count: proof.loadedCount, upload_error: false,
            uploaded_sha: uploadedSha,
          };'''
assert old in src,'prepareRoot evidence anchor missing'
src=src.replace(old,new,1)

# 3) prepareReply 同样修
old2='''          return {
            tab_id: ctx.tabId, url: input.parent_url, account: ACCOUNT, body: input.body,
            ready: true, document_id: ctx.documentId,
            media_ids: input.media.map(m => m.id), image_count: input.media.length,
            loaded_image_count: input.media.length, upload_error: false,
          };'''
new2='''          const proof = await readEditorState(ctx.tabId, ctx.documentId, "reply");
          if (!proof.ok) return {reason: proof.error || "composer_readback_missing"};
          if (proof.uploadError) return {reason:"thread_upload_error_visible", upload_error:true};
          if (proof.text !== input.body) return {reason:"composer_text_mismatch",
            got:(proof.text||"").slice(0,200)};
          return {
            tab_id: ctx.tabId, url: input.parent_url, account: ACCOUNT, body: proof.text,
            ready: true, document_id: ctx.documentId,
            media_ids: input.media.map(m => m.id), image_count: proof.attachmentCount,
            loaded_image_count: proof.loadedCount, upload_error: false,
          };'''
assert old2 in src,'prepareReply evidence anchor missing'
src=src.replace(old2,new2,1)
open(path,'w',encoding='utf-8').write(src)
print('evidence readback fixed')
