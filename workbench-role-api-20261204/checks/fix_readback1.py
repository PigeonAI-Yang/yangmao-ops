import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js"
s = io.open(p, encoding="utf-8").read()

# ---- 1. 语义正文重建与比对:移植 x_executor_firefox.py permalink_snapshot /
# rendered_text_matches 与 x_executor_publish.py normalize,插在 bodyWithLinks 前
a1 = "    function bodyWithLinks(copy,inRow,pick){"
b1 = """    // 语义正文重建与比对:逐字移植已验证旧系统
    // pyaireader/scripts/x_executor_firefox.py 的 permalink_snapshot +
    // rendered_text_matches 和 x_executor_publish.py 的 normalize。
    // X 把截断链接的完整 URL 放进隐藏 span(textContent 取全文),末尾追加
    // aria-hidden 的装饰性省略号(不算正文);schemed 链接展示时被剥掉
    // https?:// 前缀,scheme 是唯一允许缺失的部分;裸域名没有 scheme 可剥,
    // 去省略号后的标签全文必须逐字出现在原文里,否则保守判不符。
    const collapsedText=value=>String(value).split(/\\s+/).join("");
    function semanticBodyParts(copy){
      const sections=[];
      const range=document.createRange();
      range.setStart(copy,0);
      let previousLabel="",failed=false;
      for(const link of copy.querySelectorAll("a[href]")){
        let destination=null;
        try{destination=new URL(link.href);}catch{continue;}
        const shortLink=destination.origin==="https://t.co";
        const statusLink=destination.origin==="https://x.com"&&/^\\/[a-z0-9_]{1,15}\\/status\\/[1-9]\\d*\\/?$/i.test(destination.pathname);
        if(!shortLink&&!statusLink)continue;
        let label=link.textContent;
        const tail=link.lastChild;
        if(tail?.nodeType===Node.ELEMENT_NODE&&tail.getAttribute("aria-hidden")==="true"&&tail.textContent==="\\u2026")label=label.slice(0,-1);
        const scheme=/^https?:\\/\\/(?=\\S)/i.exec(label)?.[0];
        if(statusLink&&label!==destination.href){failed=true;break;}
        try{
          range.setEndBefore(link);
          sections.push([previousLabel+range.toString(),scheme||null]);
          previousLabel=scheme?label.slice(scheme.length):label;
          range.setStartAfter(link);
        }catch{failed=true;break;}
      }
      if(failed)return null;
      range.setEnd(copy,copy.childNodes.length);
      sections.push([previousLabel+range.toString(),null]);
      return sections;
    }
    function semanticBodyMatches(parts,expectedBody){
      if(!parts||!parts.length)return false;
      const escapeRegExp=value=>value.replace(/[.*+?^${}()|[\\]\\\\]/g,"\\\\$&");
      const pattern=parts.map(([part,scheme])=>escapeRegExp(collapsedText(part))+(scheme?"(?:"+escapeRegExp(scheme)+")?":"")).join("");
      return new RegExp("^"+pattern+"$","s").test(collapsedText(expectedBody));
    }
    function bodyWithLinks(copy,inRow,pick){"""
assert s.count(a1) == 1, "a1 missing"
s = s.replace(a1, b1)

# ---- 2. linkTarget 可见标签读取修复:装饰省略号剥除 + 裸域名补 scheme
a2 = """      const label=anchor.textContent||"";
      const target=label===label.trim()&&!/\\s/.test(label)?webUrl(label):null;
      return target&&target.hostname!=="t.co"&&matchingLink(target)?target:null;"""
b2 = """      // 同一已验证读取:textContent 含隐藏 span 的完整 URL;末尾
      // aria-hidden 的装饰性省略号不算链接文字。裸域名没有 scheme,
      // 补 https 再进原精确核验——标签必须逐字等于某个放行原文链接,
      // 否则不予承认,绝不靠截断或相似度放行。
      let label=anchor.textContent||"";
      const tail=anchor.lastChild;
      if(tail?.nodeType===Node.ELEMENT_NODE&&tail.getAttribute("aria-hidden")==="true"&&tail.textContent==="\\u2026")label=label.slice(0,-1);
      if(label!==label.trim()||/\\s/.test(label))return null;
      const target=webUrl(/^https?:\\/\\//i.test(label)?label:"https://"+label);
      return target&&target.hostname!=="t.co"&&matchingLink(target)?target:null;"""
assert s.count(a2) == 1, "a2 missing"
s = s.replace(a2, b2)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("part1 ok")
