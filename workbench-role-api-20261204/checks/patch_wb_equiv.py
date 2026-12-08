# -*- coding: utf-8 -*-
import sys
p=r"J:\PigeonYang\yangmao-ops\target\legacy-diff-capture-20261201\src\article_workbench.rs"
src=open(p,encoding="utf-8").read()
errors=[]

# ---------- insert shared equivalence helpers before verify_editor ----------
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

# ---------- verify_editor: equivalence-aware block check + proof evidence ----------
old_v='''    let editor = r["editor"].as_str().unwrap_or_default();
    let material = &r["package"]["material"];
    let at = timestamp(&o.observed_at)?;
    let min = timestamp(
        predecessor
            .as_str()
            .ok_or_else(|| no("先交上一步同稿回执"))?,
    )?;
    if o.url != wanted_url
        || o.account != ACCOUNT
        || editor.strip_prefix(EDITOR) != Some(o.draft_id.as_str())
        || at <= min
        || at > Utc::now() + Duration::seconds(30)
        || o.title != material["title"]
        || o.blocks != material["blocks"]
    {'''
assert src.count(old_v)==1, "verify cond count=%d"%src.count(old_v)
new_v='''    let editor = r["editor"].as_str().unwrap_or_default();
    let material = &r["package"]["material"];
    let at = timestamp(&o.observed_at)?;
    let min = timestamp(
        predecessor
            .as_str()
            .ok_or_else(|| no("先交上一步同稿回执"))?,
    )?;
    let (text_matches, link_normalized) = blocks_match(&o.blocks, &material["blocks"]);
    if o.url != wanted_url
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

# ---------- read_public: equivalence-aware ----------
old_rp='''    let material = &r["package"]["material"];
    if post.is_none()
        || o.account != ACCOUNT
        || o.title != material["title"]
        || o.blocks != material["blocks"]
        || at < intent - Duration::seconds(2)
        || at > now
    {'''
assert src.count(old_rp)==1, "read_public cond count=%d"%src.count(old_rp)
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

if errors:
    print("FAILED:",errors); sys.exit(1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("workbench patch ok len",len(src),"unused-var-check: link_normalized in read_public used?", src.count("link_normalized"))
