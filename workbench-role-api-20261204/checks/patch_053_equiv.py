# -*- coding: utf-8 -*-
# Apply the same equivalence patches to the 053 backend baseline.
# 1) article_workbench.rs: shared helpers + verify_editor + read_public
import sys
p=r"J:\PigeonYang\yangmao-ops\target\article-links-backend-053\src\article_workbench.rs"
src=open(p,encoding="utf-8").read()

anchor='''fn verify_editor(
    r: &Value,
    o: &Observation,
    wanted_url: &str,
    predecessor: &Value,
    first: bool,
) -> ApiResult<Value> {'''
assert src.count(anchor)==1, "anchor count=%d"%src.count(anchor)
helpers='''// 平台附加链接等价：X 编辑器会把正文里的完整裸 URL 自动转成 link 标记，
// 显示文本与完整目标完全相同，不属于正文改动。仅当块类型相同、文本逐字
// 相同、审定侧每一条标记在实读侧原样存在、且实读侧多出的标记全部是这种
// 显示文本等于 href 的 link 时视为等价，返回多出的等价标记作证据。缺审定
// 链接、href 与显示文本不符（改向）、跨块/文字/类型/任何非 link 标记差异
// 一律不通过；等价标记为空但块仍不等的属无法解释差异，调用方按真实差异。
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

// 正文逐块一致性（长文装版/预览/重开/公开回读共用）：严格相等或仅剩平台
// 附加链接等价的块都不计差异。返回（是否一致, 归一证据），证据逐块含块序
// 与完整 kind/start/end/href——归一只认「显示文本与完整目标完全相同的附加
// 链接」，其余一切差异原样保留为不符。
fn blocks_match(actual:&Value,expected:&Value)->(bool,Vec<Value>) {
    let a=actual.as_array().cloned().unwrap_or_default();
    let w=expected.as_array().cloned().unwrap_or_default();
    if a.len()!=w.len() {return (false,Vec::new());}
    let mut residual=false;
    let mut normalized=Vec::new();
    for i in 0..a.len() {
        let (x,y)=(&a[i],&w[i]);
        if x==y {continue;}
        match link_equivalent_marks(x,y) {
            Some(marks) if !marks.is_empty()=>
                normalized.push(json!({"block":i+1,"marks":marks})),
            _=>residual=true,
        }
    }
    (!residual,normalized)
}

'''+anchor
src=src.replace(anchor,helpers,1)

old_v='''    if o.url != wanted_url
        || o.account != ACCOUNT
        || editor.strip_prefix(EDITOR) != Some(o.draft_id.as_str())
        || at <= min
        || at > Utc::now() + Duration::seconds(30)
        || o.title != material["title"]
        || o.blocks != material["blocks"]
    {'''
assert src.count(old_v)==1, "verify cond count=%d"%src.count(old_v)
# need blocks_match computed before the if; insert before the if statement
pre='''    let (text_matches, link_normalized) = blocks_match(&o.blocks, &material["blocks"]);
'''
# find insertion point: right after the min timestamp binding
ins_anchor='''    let min = timestamp(
        predecessor
            .as_str()
            .ok_or_else(|| no("先交上一步同稿回执"))?,
    )?;
'''
assert src.count(ins_anchor)==1, "ins anchor count=%d"%src.count(ins_anchor)
src=src.replace(ins_anchor,ins_anchor+pre,1)
new_v='''    if o.url != wanted_url
        || o.account != ACCOUNT
        || editor.strip_prefix(EDITOR) != Some(o.draft_id.as_str())
        || at <= min
        || at > Utc::now() + Duration::seconds(30)
        || o.title != material["title"]
        || !text_matches
    {'''
src=src.replace(old_v,new_v,1)

old_proof='''        json!({"source":"browser_adapter_observation","observed_at":at.to_rfc3339(),"account":ACCOUNT,"url":o.url,
        "draft_id":o.draft_id,"matched_blocks":o.blocks.as_array().map(Vec::len),"cover_id":cover,"inline":images}),'''
assert src.count(old_proof)==1, "proof count=%d"%src.count(old_proof)
new_proof='''        json!({"source":"browser_adapter_observation","observed_at":at.to_rfc3339(),"account":ACCOUNT,"url":o.url,
        "draft_id":o.draft_id,"matched_blocks":o.blocks.as_array().map(Vec::len),"cover_id":cover,"inline":images,
        "link_normalized":link_normalized}),'''
src=src.replace(old_proof,new_proof,1)

old_rp='''    let material = &r["package"]["material"];
    if post.is_none()
        || o.account != ACCOUNT
        || o.title != material["title"]
        || o.blocks != material["blocks"]
        || at < intent - Duration::seconds(2)
        || at > now
    {'''
assert src.count(old_rp)==1, "rp cond count=%d"%src.count(old_rp)
new_rp='''    let material = &r["package"]["material"];
    let (text_matches, link_normalized) = blocks_match(&o.blocks, &material["blocks"]);
    if post.is_none()
        || o.account != ACCOUNT
        || o.title != material["title"]
        || !text_matches
        || at < intent - Duration::seconds(2)
        || at > now
    {'''
src=src.replace(old_rp,new_rp,1)

old_pub='''        "revision":rev,"fingerprint":fingerprint,"public_media":media});'''
assert src.count(old_pub)==1, "pub proof count=%d"%src.count(old_pub)
src=src.replace(old_pub,'''        "revision":rev,"fingerprint":fingerprint,"public_media":media,"link_normalized":link_normalized});''',1)

open(p,"w",encoding="utf-8",newline="\n").write(src)
print("053 workbench patched len",len(src))

# 2) article_legacy_readback.rs (053 version = my delivery): refactor to shared use
p2=r"J:\PigeonYang\yangmao-ops\target\article-links-backend-053\src\article_legacy_readback.rs"
src2=open(p2,encoding="utf-8").read()
old_use='''use super::{event, external_dispatch, held_for, legacy_draft_evidence, media_id, no, owns_layout,
    sql, timestamp, Observation, Pack, ACCOUNT, EDITOR, LANE};'''
assert src2.count(old_use)==1, "use count=%d"%src2.count(old_use)
src2=src2.replace(old_use,'''use super::{blocks_match, event, external_dispatch, held_for, legacy_draft_evidence, link_equivalent_marks,
    media_id, no, owns_layout, sql, timestamp, Observation, Pack, ACCOUNT, EDITOR, LANE};''',1)
start=src2.index("\n// 平台附加链接等价：X 编辑器会把正文里的完整裸 URL 自动转成 link 标记，")
end=src2.index("\npub(super) fn finish(",start)
removed=src2[start:end]
assert "fn link_equivalent_marks" in removed and "fn block_diffs" not in removed
src2=src2[:start]+src2[end:]
old_loop='''    let mut residual=false;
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
assert src2.count(old_loop)==1, "loop count=%d"%src2.count(old_loop)
src2=src2.replace(old_loop,'''    let (body_matches,normalized)=blocks_match(&o.blocks,&material["blocks"]);''',1)
open(p2,"w",encoding="utf-8",newline="\n").write(src2)
print("053 legacy patched len",len(src2))

# 3) cross-check: both files must now be byte-identical to my verified dev tree
import hashlib
def h(x): return hashlib.sha256(open(x,"rb").read()).hexdigest()
mine_wb=h(r"J:\PigeonYang\yangmao-ops\target\legacy-diff-capture-20261201\src\article_workbench.rs")
mine_leg=h(r"J:\PigeonYang\yangmao-ops\target\legacy-diff-capture-20261201\src\article_legacy_readback.rs")
t_wb=h(p); t_leg=h(p2)
print("workbench byte-identical to verified tree:",mine_wb==t_wb)
print("legacy byte-identical to verified tree:",mine_leg==t_leg)
