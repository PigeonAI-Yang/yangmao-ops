# -*- coding: utf-8 -*-
import sys
p=r"J:\PigeonYang\yangmao-ops\target\article-links-js-20261201\articles.js"
src=open(p,encoding="utf-8").read()
errors=[]

# ---------- insert equivalence helpers next to assertExpected ----------
anchor="  function assertExpected(obs,material) {"
assert src.count(anchor)==1, "anchor count=%d"%src.count(anchor)
helpers='''  /* 平台附加链接等价：X 编辑器/公开页把正文里的完整裸 URL 自动转成 link 标记，
   * 显示文本与完整目标完全相同，不属于正文改动。仅当块类型相同、文本逐字相同、
   * 审定侧每条标记在实读侧原样存在、且实读侧多出的标记全部是这种显示文本等于
   * href 的 link 时视为等价。缺审定链接、href 与显示文本不符（改向）、跨块/文字/
   * 类型/任何非 link 标记差异一律不通过。与服务端 blocks_match 同一规则。 */
  const linkEquivalentMarks=(actual,wanted)=>{
    if(!actual||!wanted||actual.kind!==wanted.kind||actual.text!==wanted.text)return null;
    const ma=actual.marks||[],mw=wanted.marks||[];
    const text=actual.text||"";
    const extra=[];
    for(const m of ma){
      if(mw.some(w=>w.kind===m.kind&&w.start===m.start&&w.end===m.end&&w.href===m.href))continue;
      if(m.kind!=="link")return null;
      if(typeof m.start!=="number"||typeof m.end!=="number"||!(m.end>m.start)||m.end>text.length)return null;
      if(typeof m.href!=="string"||!m.href)return null;
      if(text.slice(m.start,m.end)!==m.href)return null;
      extra.push(m);
    }
    for(const w of mw){
      if(!ma.some(m=>m.kind===w.kind&&m.start===w.start&&m.end===w.end&&m.href===w.href))return null;
    }
    return extra;
  };
  const blocksEquivalent=(observed,wanted)=>{
    if(!Array.isArray(observed)||!Array.isArray(wanted)||observed.length!==wanted.length)return false;
    for(let i=0;i<observed.length;i++){
      if(equal(observed[i],wanted[i]))continue;
      if(!(linkEquivalentMarks(observed[i],wanted[i])||[]).length)return false;
    }
    return true;
  };

'''+anchor
src=src.replace(anchor,helpers,1)

# ---------- assertExpected ----------
old1='    if(obs.title!==material.title||!equal(obs.blocks,material.blocks))fail("article_text_not_equal");'
assert src.count(old1)==1, "assertExpected count=%d"%src.count(old1)
src=src.replace(old1,'    if(obs.title!==material.title||!blocksEquivalent(obs.blocks,material.blocks))fail("article_text_not_equal");',1)

# ---------- exactText ----------
old2='    const exactText=r=>r.status==="observed"&&r.observed.title===material.title&&equal(r.observed.blocks,material.blocks);'
assert src.count(old2)==1, "exactText count=%d"%src.count(old2)
src=src.replace(old2,'    const exactText=r=>r.status==="observed"&&r.observed.title===material.title&&blocksEquivalent(r.observed.blocks,material.blocks);',1)

if errors:
    print("FAILED:",errors); sys.exit(1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("js patch ok len",len(src))
