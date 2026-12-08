# -*- coding: utf-8 -*-
import sys
p=r"J:\PigeonYang\yangmao-ops\target\article-links-js-20261201\articles.js"
src=open(p,encoding="utf-8").read()

# ---------- inside page: embed local equivalence implementation ----------
anchor='''  function page(input) {
    const origin = "https://x.com";
    const exact = input.url;'''
assert src.count(anchor)==1, "page anchor count=%d"%src.count(anchor)
local_impl='''  function page(input) {
    const origin = "https://x.com";
    const exact = input.url;
    /* 页内独立实现：chrome.scripting 只序列化本函数，函数外的一切引用都
     * 不存在于标签上下文。平台附加链接等价与服务端 blocks_match 同规则——
     * 仅当块类型相同、文本逐字相同、审定侧每条标记原样存在、且实读侧多出
     * 的标记全部是显示文本等于 href 的 link 时等价；改向、缺审定链接、
     * 非 link 标记、跨块/文字/类型差异一律不通过。 */
    const canonicalLocal=value=>{
      if (Array.isArray(value)) return "["+value.map(canonicalLocal).join(",")+"]";
      if (value && typeof value==="object") return "{"+Object.keys(value).sort()
        .map(key=>JSON.stringify(key)+":"+canonicalLocal(value[key])).join(",")+"}";
      return JSON.stringify(value);
    };
    const equalLocal=(a,b)=>canonicalLocal(a)===canonicalLocal(b);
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
        if(equalLocal(observed[i],wanted[i]))continue;
        if(!(linkEquivalentMarks(observed[i],wanted[i])||[]).length)return false;
      }
      return true;
    };'''
src=src.replace(anchor,local_impl,1)

# ---------- worker side: keep its own helpers (already there); ensure no page-internal refs leak ----------
# remove the IIFE-level duplicates? NO — worker-side assertExpected/exactText use them. But now there are
# two sets: IIFE-level (worker) and page-internal. That's exactly what CTO prescribed.
# Check the IIFE-level helpers don't accidentally shadow or conflict: the page function's local consts shadow outer ones inside page. Fine.

open(p,"w",encoding="utf-8",newline="\n").write(src)
print("page-local embed ok len",len(src))
# sanity: textOK inside page now resolves to the local definition
i_page=src.index("  function page(input) {")
i_end=src.index("function assertExpected",i_page)
page_body=src[i_page:i_end]
print("page references blocksEquivalent:", "blocksEquivalent(blocks,pack.blocks)" in page_body)
print("page has local definition:", "const blocksEquivalent=" in page_body)
print("page still references bare equal(:", bool(__import__('re').search(r'[^l]equal\(',page_body)))
