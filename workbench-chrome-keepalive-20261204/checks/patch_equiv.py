# -*- coding: utf-8 -*-
import sys
p=r"J:\PigeonYang\yangmao-ops\target\legacy-diff-capture-20261201\src\article_legacy_readback.rs"
src=open(p,encoding="utf-8").read()
errors=[]

# ---------- patch 1: add link_equivalent_marks after block_diffs ----------
anchor1='''        if first.is_none() {first=Some((i+1) as i64);}
        diffs.push(entry);
    }
    json!({"count":diffs.len(),"first_block":first,"blocks":diffs})
}
'''
assert src.count(anchor1)==1, "anchor1 count=%d"%src.count(anchor1)

addition1=anchor1+'''
// 平台附加链接等价：X 编辑器会把正文里的完整裸 URL 自动转成 link 标记，
// 显示文本与完整目标完全相同，不属于正文改动。仅当块类型相同、文本逐字
// 相同、审定侧每一条标记在实读侧原样存在、且实读侧多出的标记全部是这种
// 显示文本等于 href 的 link 时，该块视为等价，返回多出的等价链接标记作
// 证据。审定链接缺失或被改向（href 与显示文本不符）、跨块差异、文字差异、
// 类型差异、任何非 link 标记差异，一律不通过；块数不同也按真实差异处理。
// 若两块在 kind/text/marks 之外还有无法解释的字段差异（等价标记为空但块
// 仍不相等），调用方必须按真实差异处理，不得归一。
fn link_equivalent_marks(ba:&Value,bw:&Value)->Option<Vec<Value>> {
    if ba["kind"]!=bw["kind"] || ba["text"]!=bw["text"] {return None;}
    let chars:Vec<char>=ba["text"].as_str().unwrap_or("").chars().collect();
    let empty=Vec::new();
    let ma=ba["marks"].as_array().unwrap_or(&empty);
    let mw=bw["marks"].as_array().unwrap_or(&empty);
    let mut normalized=Vec::new();
    for m in ma {
        if mw.iter().any(|w|w==m) {continue;}
        if m["kind"].as_str()!=Some("link") {return None;}
        let (s,e)=match (m["start"].as_u64(),m["end"].as_u64()) {
            (Some(s),Some(e))=>(s as usize,e as usize), _=>return None };
        let href=m["href"].as_str().unwrap_or("");
        if href.is_empty()||s>=e||e>chars.len() {return None;}
        if chars[s..e].iter().collect::<String>()!=href {return None;}
        normalized.push(m.clone());
    }
    for w in mw {
        if !ma.iter().any(|m|m==w) {return None;}
    }
    Some(normalized)
}
'''
src=src.replace(anchor1,addition1,1)
if "fn link_equivalent_marks" not in src: errors.append("p1 missing")

# ---------- patch 2: exclude pure-equivalent blocks from block_diffs ----------
anchor2='''        let same=match (ba,bw){(Some(x),Some(y))=>x==y,_=>false};
        if same {continue;}
'''
assert src.count(anchor2)==1, "anchor2 count=%d"%src.count(anchor2)
replacement2='''        let same=match (ba,bw){(Some(x),Some(y))=>x==y,_=>false};
        if same {continue;}
        // 纯平台附加链接的等价块不属于差异，不进差异清单（证据另见
        // proof.link_normalized）；等价标记为空但块不等的属无法解释差异，保留。
        if let (Some(x),Some(y))=(ba,bw) {
            if link_equivalent_marks(x,y).is_some_and(|m|!m.is_empty()) {continue;}
        }
'''
src=src.replace(anchor2,replacement2,1)

# ---------- patch 3: equivalence-aware body_matches + link_normalized in proof ----------
anchor3='    let body_matches=o.blocks==material["blocks"];'
assert src.count(anchor3)==1, "anchor3 count=%d"%src.count(anchor3)
replacement3='''    // 正文逐块一致性：严格相等或仅剩平台附加链接等价的块都不计差异；
    // 等价归一只认「显示文本与完整目标完全相同的附加链接」，归一证据逐块
    // 落入 proof.link_normalized，不丢任何其他差异信息。
    let mut residual=false;
    let mut normalized:Vec<Value>=Vec::new();
    {
        let a=o.blocks.as_array().cloned().unwrap_or_default();
        let w=material["blocks"].as_array().cloned().unwrap_or_default();
        let total=a.len().max(w.len());
        for i in 0..total {
            match (a.get(i),w.get(i)) {
                (Some(x),Some(y)) if x==y=>{}
                (Some(x),Some(y))=>{
                    match link_equivalent_marks(x,y) {
                        Some(marks) if !marks.is_empty()=>
                            normalized.push(json!({"block":i+1,"marks":marks})),
                        _=>residual=true,
                    }
                }
                _=>residual=true,
            }
        }
    }
    let body_matches=!residual;'''
src=src.replace(anchor3,replacement3,1)

# ---------- patch 4: record link_normalized in proof ----------
anchor4='''        "block_diff":block_diff});'''
assert src.count(anchor4)==1, "anchor4 count=%d"%src.count(anchor4)
replacement4='''        "link_normalized":normalized,
        "block_diff":block_diff});'''
src=src.replace(anchor4,replacement4,1)

if errors:
    print("FAILED:",errors); sys.exit(1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("ok len",len(src))
