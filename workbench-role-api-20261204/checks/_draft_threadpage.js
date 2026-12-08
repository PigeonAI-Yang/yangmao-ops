/* X 串帖页内原语(classic worker 注入体,无模块状态)。
 * 每个函数都要能独立序列化进 chrome.scripting.executeScript:
 * 不引用外层闭包、不引用 worker 全局,返回值全部可结构化克隆。
 * 场景只两种:compose(首段独立撰写窗)与 reply(父帖页内联回复)。
 * 作用域认定从严:compose 认唯一可见 dialog 内的唯一编辑器;
 * reply 认 primaryColumn 内、父帖文位之后的唯一行内编辑器,
 * 且该行内区块必须带回到父帖作者的 Replying-to 语义链。 */

function ymThreadScope(url,scene,parentId){
  const visible=node=>node instanceof Element&&node.getClientRects().length>0&&
    !node.closest('[hidden],[inert],[aria-hidden="true"]')&&getComputedStyle(node).visibility==="visible";
  const all=(root,sel)=>[...(root?.querySelectorAll(sel)||[])].filter(visible);
  const textArea='[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"]';
  if(location.origin!=="https://x.com")return {error:"wrong_origin"};
  if(scene==="compose"){
    if(location.href!==url)return {error:"wrong_page"};
    const boxes=all(document,textArea);
    if(boxes.length!==1)return {error:"editor_count",count:boxes.length};
    const frame=boxes[0].closest('[role="dialog"],[data-testid="sheetDialog"]');
    if(!frame||!visible(frame))return {error:"compose_frame_missing"};
    const buttons=all(frame,'[data-testid="tweetButton"]');
    return {ok:true,scene,editorFound:true,buttonCount:buttons.length};
  }
  // reply:路径必须是父帖 permalink
  const expected="/ymtuanlive/status/"+parentId;
  if(!location.pathname.toLowerCase().endsWith(expected.toLowerCase()))return {error:"wrong_page",path:location.pathname};
  const columns=all(document,'[data-testid="primaryColumn"]');
  if(columns.length!==1)return {error:"primary_count",count:columns.length};
  const col=columns[0];
  // 父帖卡片唯一性:timestamp 链接精确指向父 permalink 的顶层 article 恰好一个
  const articles=all(col,'article[data-testid="tweet"]').filter(row=>!row.parentElement?.closest('article[data-testid="tweet"]'));
  const parents=articles.filter(row=>all(row,"time[datetime]").some(clock=>
    clock.closest('article[data-testid="tweet"]')===row&&clock.closest("a[href]")?.pathname.toLowerCase().endsWith(expected.toLowerCase())));
  if(parents.length!==1)return {error:"parent_card_count",count:parents.length};
  const parentCard=parents[0];
  // 行内编辑器:在 primaryColumn 内、不在 dialog 里、且不属于任何 tweet 卡片正文区
  const inline=all(col,textArea).filter(box=>!box.closest('[role="dialog"]'));
  if(inline.length!==1)return {error:"inline_editor_count",count:inline.length};
  const box=inline[0];
  // 编辑器必须位于父帖之后(文档序),不允许出现在父帖之前的撰写框冒充
  const order=parentCard.compareDocumentPosition(box);
  if(!(order&Node.DOCUMENT_POSITION_FOLLOWING))return {error:"editor_before_parent"};
  // Replying-to 语义链:行内编辑器所在容器区块必须存在指回父作者的上下文
  const host=box.closest('[data-testid="cellInnerDiv"]')||box.parentElement;
  const zone=host?.parentElement||host;
  const ctx=[...((zone?.querySelectorAll('[dir="auto"],a[href]')||[]))].filter(visible);
  const repliers=ctx.filter(node=>/^(?:Replying to|正在回复|回复给|回覆給)/i.test((node.textContent||"").trim()));
  const mentions=ctx.filter(node=>node.tagName==="A"&&/\/ymtuanlive$/i.test(node.getAttribute("href")||""));
  if(!repliers.length&&!mentions.length)return {error:"reply_context_missing"};
  const buttons=all(col,'[data-testid="tweetButtonInline"]').filter(b=>!b.closest('[role="dialog"]'));
  return {ok:true,scene,editorFound:true,buttonCount:buttons.length,parentFound:true};
}

// 文本读取:编辑器内纯文本(与短帖 readDraftText 同规则,块级元素换行)。
function ymThreadReadText(scene,parentId){
  const scope=ymThreadScope(location.href,scene,parentId);
  if(!scope.ok)return {error:scope.error||"scope_failed"};
  const textArea='[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"]';
  const visible=node=>node instanceof Element&&node.getClientRects().length>0&&
    !node.closest('[hidden],[inert],[aria-hidden="true"]')&&getComputedStyle(node).visibility==="visible";
  const boxes=[...document.querySelectorAll(textArea)].filter(visible).filter(box=>
    scene==="reply"?!box.closest('[role="dialog"]'):!!box.closest('[role="dialog"],[data-testid="sheetDialog"]'));
  if(boxes.length!==1)return {error:"editor_count",count:boxes.length};
  const ed=boxes[0];
  const walk=node=>{
    if(node.nodeType===Node.TEXT_NODE)return node.textContent;
    if(node.nodeType!==Node.ELEMENT_NODE)return "";
    if(node.tagName==="BR")return "\n";
    const block=["DIV","P"].includes(node.tagName);
    let out=[...node.childNodes].map(walk).join("");
    return block?"\n"+out:out;
  };
  return {ok:true,text:walk(ed).replace(/^\n/,"")};
}
