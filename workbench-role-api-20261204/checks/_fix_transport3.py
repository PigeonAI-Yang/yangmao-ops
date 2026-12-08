path=r'target/x-thread-transport-20261201/browser-extension/x-thread-transport.js'
src=open(path,encoding='utf-8').read()

# 1) 行内编辑器聚焦:CDP 键事件落在真实焦点上,行内回复必须先点击编辑器。
#    旧系统(x_executor_firefox.py)同样先 click editor 再逐字输入。
focus_impl='''
    function focusInlineEditor() {
      const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
        !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
      const sel = '[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"]';
      const boxes = [...document.querySelectorAll(sel)].filter(visible).filter(b => !b.closest('[role="dialog"]'));
      if (boxes.length !== 1) return {error:"editor_count", count:boxes.length};
      const ed = boxes[0];
      ed.click();
      ed.focus();
      return {ok:true, focused: ed.contains(document.activeElement)};
    }

    async function focusReplyEditor(tabId, documentId) {
      const target = documentId ? {tabId, documentIds:[documentId]} : {tabId};
      for (let round = 0; round < 12; round++) {
        const [entry] = await chrome.scripting.executeScript({target, func: focusInlineEditor}).catch(() => [null]);
        if (entry?.result?.ok && entry.result.focused) return {ok:true};
        await new Promise(r => setTimeout(r, 250));
      }
      return {ok:false, reason:"inline_editor_focus_failed"};
    }
'''
anchor='    /* 媒体装载:从服务端媒体代理取原件,SHA-256 逐张核验,DataTransfer'
assert anchor in src,'media anchor missing'
src=src.replace(anchor,focus_impl+'\n'+anchor,1)

# 2) prepareReply 打字前先聚焦
old='''        async prepareReply(input) {
          const stop = stopped();
          if (stop) return {stop};
          // 行内编辑器常需点击/聚焦才展开:先读一次,空且唯一才聚焦。
          const typed = await typeInlineBody(ctx.tabId, input.body, {'''
new='''        async prepareReply(input) {
          const stop = stopped();
          if (stop) return {stop};
          // 行内编辑器必须先拿到真实焦点,CDP 键事件才有落点;
          // 空且唯一才聚焦,已有他人草稿的编辑器绝不写入。
          const initial = await readInlineEditor(ctx.tabId, ctx.documentId);
          if (initial.count !== 1) return {reason:"inline_editor_unconfirmed", count: initial.count};
          if ((initial.text || "") !== "") return {reason:"inline_editor_not_empty"};
          const focused = await focusReplyEditor(ctx.tabId, ctx.documentId);
          if (!focused.ok) return {reason: focused.reason};
          const typed = await typeInlineBody(ctx.tabId, input.body, {'''
assert old in src,'prepareReply focus anchor missing'
src=src.replace(old,new,1)

# 3) uploadMedia 传图后有界等待预览挂载与载完(行内/弹层同规则)
old2='''      const [bound] = await chrome.scripting.executeScript({target, func: bindFile,
        args:[Array.from(bytes), item.mime, item.id + "." + ext]});
      if (!bound?.result?.ok) return {ok:false, reason: bound?.result?.error || "original_file_not_bound"};
      return {ok:true};
    }'''
new2='''      const [bound] = await chrome.scripting.executeScript({target, func: bindFile,
        args:[Array.from(bytes), item.mime, item.id + "." + ext]});
      if (!bound?.result?.ok) return {ok:false, reason: bound?.result?.error || "original_file_not_bound"};
      // 预览挂载有界等待:附件节点出现且图片字节载完才算装载完成,
      // 未载完时提交意图的实证会缺 loaded 计数,不如实报未就绪。
      function previewProbe() {
        const photos = [...document.querySelectorAll('[data-testid="attachments"] img,[data-testid="tweetPhoto"] img')];
        const loaded = photos.filter(img => img.complete && img.naturalWidth > 0).length;
        return {count: photos.length, loaded};
      }
      const deadline = Date.now() + 20000;
      let last = {count:0, loaded:0};
      while (Date.now() < deadline) {
        const [probe] = await chrome.scripting.executeScript({target, func: previewProbe}).catch(() => [null]);
        last = probe?.result || last;
        if (last.count === 1 && last.loaded === 1) return {ok:true};
        await new Promise(r => setTimeout(r, 400));
      }
      return {ok:false, reason:"media_preview_not_ready", detail: last};
    }'''
assert old2 in src,'uploadMedia anchor missing'
src=src.replace(old2,new2,1)
open(path,'w',encoding='utf-8').write(src)
print('focus+preview wait added')
