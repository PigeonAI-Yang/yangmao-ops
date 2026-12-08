path=r'target/x-thread-transport-20261201/browser-extension/x-post-forms.js'
src=open(path,encoding='utf-8').read()

# 1) replyShape 注入函数:父帖页内联回复的作用域认定。
#    与 rootShape 同一可见性/唯一性纪律,另加三件事:
#    编辑器在父帖之后(文档序)、Replying-to 语义链指回父作者、
#    tweetButtonInline 唯一可用。
addition_after_rootshape='''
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
    const mentions=ctx.filter(node=>node.tagName==="A"&&/\\/ymtuanlive$/i.test(node.getAttribute("href")||""));
    if(!repliers.length&&!mentions.length)return false;
    const buttons=all(col,'[data-testid="tweetButtonInline"]').filter(b=>!b.closest('[role="dialog"]'));
    return buttons.length===1&&!buttons[0].disabled&&buttons[0].getAttribute("aria-disabled")!=="true";
  }

  async function assertReplyShape(tabId,documentId,parentUrl){
    if(!hasDocument(documentId))fail("thread_document_unconfirmed");
    const parentId=(parentUrl.match(/status\\/(\\d{15,20})$/)||[])[1];
    if(!parentId)fail("thread_parent_url_invalid");
    const [entry]=await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
      func:replyShape,args:[parentUrl,parentId]});
    if(entry?.frameId!==0||entry.documentId!==documentId||entry.result!==true)
      fail("native_thread_reply_unconfirmed");
  }
'''
anchor='  async function assertShape(tabId,documentId,url,scene) {'
assert anchor in src,'assertShape anchor missing'
src=src.replace(anchor,addition_after_rootshape+'\n'+anchor,1)
open(path,'w',encoding='utf-8').write(src)
print('replyShape added, lines:',len(src.splitlines()))
