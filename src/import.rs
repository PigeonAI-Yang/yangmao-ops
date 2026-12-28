use anyhow::{Context, Result};
use chrono::NaiveDate;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

pub(crate) fn optional(path: &Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(s) => Ok(Some(s.trim_start_matches('\u{feff}').to_owned())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| path.display().to_string()),
    }
}

fn path_string(path: &Path) -> String {
    path.display().to_string()
}

#[derive(Default)]
pub(crate) struct Evidence {
    paths: BTreeMap<String, PathBuf>,
}

impl Evidence {
    pub(crate) fn add(&mut self, path: &Path, allowed: &Path) -> Option<String> {
        let path = path.canonicalize().ok()?;
        if !path.starts_with(allowed.canonicalize().ok()?)
            || !path.is_file()
            || !matches!(path.extension()?.to_str()?, "md" | "json" | "txt" | "log")
        {
            return None;
        }
        let id = format!("{:x}", Sha256::digest(path.to_string_lossy().as_bytes()));
        self.paths.insert(id.clone(), path);
        Some(id)
    }
}

fn markdown_links(raw: &str, from: &Path, docs: &Path, ev: &mut Evidence) -> Vec<Value> {
    let mut rows = Vec::new();
    let mut rest = raw;
    while let Some((_, after)) = rest.split_once('[') {
        let Some((label, dest)) = after.split_once("](") else {
            break;
        };
        let Some((dest, tail)) = dest.split_once(')') else {
            break;
        };
        rest = tail;
        if dest.starts_with("https://") || dest.starts_with("http://") {
            rows.push(json!({"label": label, "url": dest}));
        } else if let Some(id) = ev.add(&from.join(dest.split('#').next().unwrap_or("")), docs) {
            rows.push(json!({"label": label, "evidence": id}));
        }
    }
    rows
}

fn pool(
    path: &Path,
    day: &str,
    name: &str,
    docs: &Path,
    ev: &mut Evidence,
) -> Result<(Value, Vec<Value>, Vec<Value>)> {
    pool_rows(path,day,name,docs,ev,false)
}

fn pool_rows(
    path:&Path, day:&str, name:&str, docs:&Path, ev:&mut Evidence, locate:bool,
) -> Result<(Value,Vec<Value>,Vec<Value>)> {
    let Some(text) = optional(path)? else {
        return Ok((
            json!({"id": name, "status": "missing", "expected": path_string(path)}),
            vec![],
            vec![],
        ));
    };
    let source = ev.add(path, docs);
    let prefix = format!("C-{}-", day.replace('-', ""));
    let facts_prefix = format!("P-{}-", day.replace('-', ""));
    let mut candidates = Vec::new();
    let mut facts: Vec<Value> = Vec::new();
    let lines: Vec<_> = text.lines().collect();
    for (line_index, line) in lines.iter().copied().enumerate() {
        if let Some(line) = line.strip_prefix("| ") {
            let cols = line
                .trim_end_matches('|')
                .splitn(4, " | ")
                .map(str::trim)
                .collect::<Vec<_>>();
            if let [title, status, body, fact] = cols.as_slice() {
                if let Some((id, title)) = title.split_once(' ') {
                    let id = id.trim();
                    if id.starts_with(&prefix) {
                        let mut row=json!({"id": id, "title": title, "status": status, "summary": body,
                            "fact": fact.split_whitespace().find(|word| word.starts_with("P-")),
                            "pool": name, "evidence": source,
                            "links": markdown_links(body, path.parent().unwrap(), docs, ev)});
                        if locate {row["source_line"]=(line_index+1).into();}
                        candidates.push(row);
                    }
                }
            }
        }
        if let Some((id, title)) = line.strip_prefix("### ").and_then(|s| s.split_once('｜')) {
            // `### P-<日>-01 ｜ 标题` 里 ｜ 前的空格不是卡号的一部分：入台卡号一律
            // 是去掉首尾空白的规范编号，否则清单与脚本按无空格编号引用的卡查不到。
            let id = id.trim();
            if id.starts_with(&facts_prefix) {
                let body = lines[line_index + 1..]
                    .iter()
                    .copied()
                    .take_while(|s| !s.starts_with('#'))
                    .collect::<Vec<_>>()
                    .join("\n");
                let mut row=json!({"id": id, "title": title, "body":body.trim(),"evidence": source,
                    "links":markdown_links(&body,path.parent().unwrap(),docs,ev)});
                if locate {row["source_line"]=(line_index+1).into();}
                facts.push(row);
            }
        }
    }
    Ok((
        json!({"id": name, "status": "loaded", "count": candidates.len(), "evidence": source}),
        candidates,
        facts,
    ))
}

/// 把池里读到的卡按规范编号收进对照表。同一业务日的两个池都算一份快照：
/// 去空白后同一编号出现两次就是两张卡撞号，直接整份报错——绝不静默覆盖
/// 成一张，否则清单引用会落到另一张卡的事实上（串卡）。
fn card_map(rows: Vec<Value>, kind: &str, day: &str) -> Result<BTreeMap<String, Value>> {
    let mut map = BTreeMap::new();
    for row in rows {
        let id = row["id"].as_str().unwrap_or_default().trim().to_owned();
        anyhow::ensure!(!id.is_empty(), "素材池{kind}缺编号（业务日 {day}）");
        if map.insert(id.clone(), row).is_some() {
            anyhow::bail!(
                "素材池{kind}编号重复 {id}（业务日 {day}）：同一规范编号出现多次，不能择一，请修池文件后再导入"
            );
        }
    }
    Ok(map)
}

fn archived_pools(docs: &Path, day: &str) -> Vec<(&'static str, PathBuf)> {
    if NaiveDate::parse_from_str(day, "%Y-%m-%d").is_err() {
        return vec![];
    }
    [
        ("主池", format!("{day}.md")),
        ("社区工具池", format!("{day}-community-resources.md")),
    ]
    .into_iter()
    .map(|(name, file)| (name, docs.join("sources/pool").join(file)))
    .collect()
}

pub(crate) fn archived_writing_source(docs:&Path,source_day:&str,key:&str)->Result<Value> {
    // 卡号口径与快照一致：去掉首尾空白后再裁决格式与匹配。
    let key=key.trim();
    let invalid=||json!({"status":"invalid_key","source_day":source_day,"key":key,
        "reason":"原日期和 P/C 编号不一致，或格式无效"});
    if !NaiveDate::parse_from_str(source_day,"%Y-%m-%d").is_ok_and(|d|d.to_string()==source_day) {
        return Ok(invalid());
    }
    let Some((prefix,rest))=key.split_once('-') else {return Ok(invalid());};
    let Some((digits,number))=rest.split_once('-') else {return Ok(invalid());};
    if !matches!(prefix,"P"|"C")||digits!=source_day.replace('-', "")||
        number.is_empty()||number.len()>12||!number.bytes().all(|b|b.is_ascii_digit()) {
        return Ok(invalid());
    }
    let candidate=prefix=="C";
    let mut references = Evidence::default();
    let mut rows=Vec::new();
    let mut checked=Vec::new();
    for (name, path) in archived_pools(docs, source_day) {
        let Some(id) = references.add(&path, docs) else {
            continue;
        };
        let canon = references.paths[&id].clone();
        let (receipt,candidates,facts)=pool_rows(&canon,source_day,name,docs,&mut references,true)?;
        if receipt["status"]!="loaded" {continue;}
        let relative=path.strip_prefix(docs)?.to_string_lossy().replace('\\',"/");
        checked.push(relative.clone());
        for mut row in if candidate {candidates} else {facts}.into_iter().filter(|v|v["id"]==key) {
            row["source_day"]=source_day.into();
            row["source_kind"]=(if candidate {"candidate"}else{"fact"}).into();
            row["pool"]=name.into();
            row["source_path"]=relative.clone().into();
            row["evidence_url"]=format!("/api/days/{source_day}/evidence/{id}").into();
            if candidate {row["body"]=row["summary"].clone();}
            if let Some(links)=row["links"].as_array_mut() {
                for link in links {
                    if let Some(id)=link["evidence"].as_str() {
                        link["evidence_url"]=format!("/api/days/{source_day}/evidence/{id}").into();
                    }
                }
            }
            rows.push(row);
        }
    }
    Ok(match rows.len() {
        0=>json!({"status":"missing","source_day":source_day,"key":key,"checked_pools":checked,
            "reason":if checked.is_empty(){"该原日期没有可读的主池或社区工具池"}else{"原日素材池没有这个精确编号"}}),
        1=>{
            let source=rows.pop().unwrap();
            if candidate && source["status"]!="ready" {
                json!({"status":"not_ready","source_day":source_day,"key":key,"pool_status":source["status"],
                    "reason":"原候选尚未 ready","source":source})
            }else{json!({"status":"found","source":source})}
        }
        _=>json!({"status":"duplicate","source_day":source_day,"key":key,
            "reason":"原日素材池中同一编号出现多次，不能择一",
            "matches":rows.iter().map(|v|json!({"pool":v["pool"],"source_path":v["source_path"],
                "source_line":v["source_line"],"evidence_url":v["evidence_url"]})).collect::<Vec<_>>()})
    })
}

pub(crate) fn archived_fact(docs: &Path, day: &str, fact: &str) -> Result<Option<Value>> {
    let fact=fact.trim();
    if !fact.starts_with("P-") {return Ok(None);}
    let mut record=archived_writing_source(docs,day,fact)?;
    match record["status"].as_str() {
        Some("found")=>Ok(Some(record["source"].take())),
        Some("duplicate")=>anyhow::bail!("原日素材池中有多个事实卡 {fact}：{}",record["matches"]),
        _=>Ok(None),
    }
}

pub(crate) fn archived_pool_evidence(docs: &Path, day: &str, id: &str) -> Option<PathBuf> {
    let mut references = Evidence::default();
    for (name, path) in archived_pools(docs, day) {
        let Some(source)=references.add(&path,docs) else{continue;};
        if source==id {return references.paths.remove(id);}
        let canonical=references.paths[&source].clone();
        if pool(&canonical,day,name,docs,&mut references).is_ok() && references.paths.contains_key(id) {
            return references.paths.remove(id);
        }
    }
    references.paths.remove(id)
}

fn text_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)?.as_str()
}

fn ledger(path: &Path, query: &str) -> Result<Value> {
    let t=std::time::Instant::now();
    if !path.is_file() {
        return Ok(json!({"status":"missing","source": path_string(path),"items":[]}));
    }
    eprintln!("[ledgerprobe] is_file ok {}ms", t.elapsed().as_millis());
    let con = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    eprintln!("[ledgerprobe] open {}ms", t.elapsed().as_millis());
    con.busy_timeout(std::time::Duration::from_secs(2))?;
    let mut stmt = con.prepare(query)?;
    eprintln!("[ledgerprobe] prepare {}ms", t.elapsed().as_millis());
    let rows = stmt
        .query_map([], |r| {
            let value = |n| r.get::<_, Option<String>>(n);
            Ok(
                json!({"id":value(0)?,"kind":value(1)?,"status":value(2)?,"at":value(3)?,
            "topic":value(4)?,"url":value(5)?,"receipt":value(6)?}),
            )
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    eprintln!("[ledgerprobe] collect done {}ms", t.elapsed().as_millis());
    Ok(json!({"status":"loaded","source":path_string(path),"limit":50,"items":rows}))
}

pub(crate) fn legacy_schedule(reader: &Path) -> Result<Value> {
    ledger(&reader.join(".scratch/x_article_schedule.sqlite3"),
        "SELECT CAST(id AS TEXT),'X 长文',status,at,p_card_id,url,receipt FROM article_schedule ORDER BY at DESC,id DESC LIMIT 50")
}

pub fn snapshot(site: &Path, reader: &Path, day: &str, c: &Connection) -> Result<Value> {
    NaiveDate::parse_from_str(day, "%Y-%m-%d")?;
    let docs = site.join("docs/operations");
    let run = docs.join("runs").join(day);
    let mut ev = Evidence::default();
    let mut candidates = BTreeMap::new();
    let mut facts = BTreeMap::new();
    let mut pools = Vec::new();
    for (name, filename) in [
        ("主池", format!("{day}.md")),
        ("社区工具池", format!("{day}-community-resources.md")),
    ] {
        let (s, c, f) = pool(
            &docs.join("sources/pool").join(filename),
            day,
            name,
            &docs,
            &mut ev,
        )?;
        pools.push(s);
        candidates.extend(card_map(c, "候选", day)?);
        facts.extend(card_map(f, "事实卡", day)?);
    }
    let mut stages = Vec::new();
    let mut x = BTreeSet::new();
    let mut per_list: BTreeMap<String,BTreeSet<String>> = BTreeMap::new();
    let mut x_lists = BTreeSet::new();
    let mut x_sources = BTreeSet::new();
    let status_path = [
        run.join("first-pass/morning/receipt.json"),
        run.join("first-pass-morning-final-status.json"),
    ]
    .into_iter()
    .filter_map(|path| {
        path.metadata()
            .and_then(|m| m.modified())
            .ok()
            .map(|at| (at, path))
    })
    .max()
    .map(|(_, path)| path)
    .unwrap_or_else(|| run.join("first-pass/morning/receipt.json"));
    let raw_status = optional(&status_path)?;
    let status: Value = raw_status
        .as_deref()
        .map(serde_json::from_str)
        .transpose()?
        .unwrap_or(Value::Null);
    anyhow::ensure!(
        status.is_null() || (status["date"] == day && status["round"] == "morning"),
        "业务窗回执不匹配"
    );
    let cut = status["cutoff"].as_str().map(str::to_owned);
    let status_evidence = ev.add(&status_path, &docs);
    for stage in status["stages"].as_array().into_iter().flatten() {
        let explicit = text_field(stage, "receipt").map(PathBuf::from);
        let source = explicit
            .as_deref()
            .and_then(|p| ev.add(p, &docs))
            .or_else(|| status_evidence.clone());
        let mut count = None;
        let mut stage_status = stage["status"].clone();
        let mut reason = stage["reason"].clone();
        if stage["kind"] == "x" {
            let mut covered = false;
            if let Some(id) = text_field(stage, "id") {
                x_sources.insert(id.to_owned());
                if let Some(raw) = explicit
                    .as_deref()
                    .filter(|p| {
                        p.canonicalize()
                            .ok()
                            .zip(docs.canonicalize().ok())
                            .is_some_and(|(p, root)| p.starts_with(root.join("sources/x/raw")))
                    })
                    .map(optional)
                    .transpose()?
                    .flatten()
                    .as_deref()
                    .map(serde_json::from_str)
                    .transpose()?
                {
                    if let Some((ids, proven)) = cut
                        .as_deref()
                        .and_then(|c| crate::window::inspect_x(&raw, day, c, id))
                    {
                        count = Some(ids.len());
                        per_list.entry(id.to_owned()).or_default().extend(ids.iter().cloned());
                        x.extend(ids);
                        if stage["status"] == "complete" && proven {
                            x_lists.insert(id.to_owned());
                            covered = true;
                        }
                    }
                }
            }
            if stage["status"] == "complete" && !covered {
                stage_status = json!("evidence_missing");
                reason = json!("旧流程标为完整，但同窗原件或连续越界证据不足");
            }
        }
        stages.push(
            json!({"id":stage["id"],"name":stage["source"],"kind":stage["kind"],
            "status":stage_status,"reason":reason,"window":stage["window"],"owner":"旧采集流程",
            "window_unique":count,"details":stage["evidence"],"evidence":source}),
        );
    }
    // Read the same receipts the list operator received, including partial captures
    // retained when an original job continued. Both carriers share post IDs.
    let cutoff=format!("{day}T07:30:00+08:00");
    let mut q=c.prepare("SELECT list_id,file_name,receipt FROM x_list_intake_jobs WHERE day=?1 AND file_name IS NOT NULL
        UNION SELECT j.list_id,a.file_name,a.receipt FROM x_list_intake_prior_attempts a JOIN x_list_intake_jobs j ON a.job_id=j.id WHERE j.day=?1 AND a.file_name<>'' ORDER BY 1,2")?;
    let registered=crate::morning_round::manual_browser_sources("x-intake");
    let raw_root=docs.join("sources/x/raw").canonicalize().ok().filter(|p|docs.canonicalize().is_ok_and(|root|p.starts_with(root)));
    let mut from_workbench=false;
    for record in q.query_map([day],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)))? {
        let (id,name,raw_receipt)=record?;
        if !registered.iter().any(|(key,_)|*key==id) || Path::new(&name).file_name().and_then(|v|v.to_str())!=Some(&name)
            || !name.starts_with(&format!("{day}-list-{id}-morning-")) || !name.ends_with(".json"){continue}
        let receipt:Value=serde_json::from_str(&raw_receipt)?;
        if receipt["file"]!=name{continue}
        let Some(root)=raw_root.as_ref() else{continue};
        let Some(path)=root.join(&name).canonicalize().ok().filter(|p|p.starts_with(root)) else{continue};
        let bytes=fs::read(&path)?;
        if receipt["source_sha256"]!=format!("{:x}",Sha256::digest(&bytes)){continue}
        let raw:Value=serde_json::from_slice(&bytes)?;
        let Some((ids,done))=crate::window::inspect_x(&raw,day,&cutoff,&id) else{continue};
        let Some(evidence)=ev.add(&path,&docs) else{continue};
        from_workbench=true;
        x_sources.insert(id.clone());
        x.extend(ids.iter().cloned());
        let per=per_list.entry(id.clone()).or_default();per.extend(ids);
        if done{x_lists.insert(id.clone());}
        let idx=stages.iter().position(|row|row["kind"]=="x" && row["id"]==id);
        let row=match idx{Some(i)=>&mut stages[i],None=>{
            stages.push(json!({"id":id,"name":format!("X 名单 {id}"),"kind":"x","window":raw["morning"],"evidence":null}));stages.last_mut().unwrap()
        }};
        if row.get("originals").is_none(){
            let previous=row["evidence"].clone();
            row["originals"]=if previous.is_null(){json!([])}else{json!([previous])};
        }
        if let Some(a)=row["originals"].as_array_mut(){if !a.contains(&json!(evidence)){a.push(json!(evidence));}}
        row["owner"]=json!("名单采集");row["evidence"]=json!(evidence);
        row["status"]=json!(if x_lists.contains(&id){"complete"}else{"partial"});
        row["reason"]=json!(if x_lists.contains(&id){"已核窗内原件和到界记录"}else{"已取得部分窗内原件"});
        row["window_unique"]=json!(per.len());
    }
    let cut=cut.or_else(||from_workbench.then_some(cutoff));
    let log = run.join("first-pass-morning-run.log");
    let start = optional(&log)?.and_then(|s| {
        s.lines()
            .find_map(|l| l.strip_prefix("START ").map(str::to_owned))
    });
    let handoff_path = run.join("09-30-writer-handoff.md");
    let handoff = ev.add(&handoff_path, &docs);
    let intake_path = run.join("intake.md");
    let intake = ev.add(&intake_path, &docs);
    let mut inbox = Vec::new();
    if let Some(raw) = optional(&intake_path)? {
        for (id, marker, label, evidence, replay_ids) in [
            (
                "initial",
                "实际发出时间",
                "写手首批素材",
                handoff.clone(),
                &["01", "02", "03", "04", "05", "06"][..],
            ),
            (
                "black-friday",
                "写手与统筹，发送工具",
                "Raycast / PixVerse 增量",
                ev.add(&run.join("black-friday-delta.md"), &docs),
                &["07", "08"][..],
            ),
            (
                "capcut",
                "最后两列增量",
                "CapCut 回补登记",
                intake.clone(),
                &["09"][..],
            ),
        ] {
            if let Some(line) = raw.lines().find(|l| l.contains(marker)) {
                if id != "initial" && day != "2026-11-28" {
                    continue;
                }
                let handoff_text = if id == "initial" {
                    optional(&handoff_path)?.unwrap_or_default()
                } else {
                    String::new()
                };
                let fact_ids: Vec<_> = facts
                    .keys()
                    .filter(|id| {
                        handoff_text.contains(id.as_str())
                            || (day == "2026-11-28"
                                && replay_ids
                                    .iter()
                                    .any(|tail| id.ends_with(&format!("-{tail}"))))
                    })
                    .cloned()
                    .collect();
                inbox.push(json!({"id":id,"role":"写手","title":label,"summary":line,"fact_ids":fact_ids,
                    "evidence":evidence.or_else(|| intake.clone()),"status":if id=="capcut" {"已登记，未证明送达"} else {"原流程已提交，未证收方已读"}}));
            }
        }
    }
    if inbox.iter().all(|row| row["id"] != "initial") {
        if let Some(source) = handoff {
            if let Some(text) = optional(&handoff_path)? {
                let ids: Vec<_> = facts
                    .keys()
                    .filter(|id| text.contains(id.as_str()))
                    .collect();
                inbox.push(json!({"id":"initial","role":"写手","title":"写手首批素材","summary":"原流程已生成本期交接文件。",
                    "fact_ids":ids,"evidence":source,"status":"已存档，未证明送达"}));
            }
        }
    }
    let assigned: BTreeSet<&str> = inbox
        .iter()
        .filter_map(|row| row["fact_ids"].as_array())
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let ready: Vec<_> = facts
        .keys()
        .filter(|id| !assigned.contains(id.as_str()))
        .collect();
    if !ready.is_empty() {
        inbox.push(json!({"id":"pool-ready","role":"写手","title":"池中待领用素材","summary":"事实卡已经入池，可单独领稿。",
            "fact_ids":ready,"status":"本地可领用"}));
    }
    let mut work = Vec::new();
    for (filename, role, marker) in [
        ("editorial.md", "网站编辑", "pending_review"),
        ("production-review.md", "日报制作", ""),
    ] {
        let file = run.join(filename);
        if let Some(raw) = optional(&file)? {
            let source = ev.add(&file, &docs);
            for line in raw
                .lines()
                .filter(|l| !l.trim().is_empty() && l.contains(marker))
                .take(20)
            {
                work.push(json!({"role":role,"summary":line,"evidence":source}));
            }
        }
    }
    let scratch = reader.join(".scratch");
    let schedule = legacy_schedule(reader)?;
    let interaction = ledger(&scratch.join("x_executor.sqlite3"),
        "SELECT CAST(id AS TEXT),'关注记录',verdict,strftime('%Y-%m-%dT%H:%M:%SZ',pressed_at,'unixepoch'),handle,NULL,NULL FROM follow_action ORDER BY pressed_at DESC,id DESC LIMIT 50")?;
    let start_evidence = ev.add(&log, &docs);
    let counts = json!({"x_unique_observed":x.len(),"x_complete_lists":x_lists.len(),"x_expected_lists":6,
        "x_count_complete":x_lists.len()==6 && x_sources.len()==6,"candidates":candidates.len(),"facts":facts.len(),
        "pools_complete":pools.iter().all(|p| p["status"]=="loaded")});
    let insights = crate::insights::snapshot(&docs, &scratch, day, &mut ev)?;
    let completeness = |key: &str| match status[key].as_bool() {
        Some(legacy) => json!(legacy && counts["x_count_complete"] == true),
        None => Value::Null,
    };
    Ok(
        json!({"date":day,"planned":format!("{day}T07:30:00+08:00"),"started":start,"cutoff":cut,
        "complete":completeness("complete"),"selection_allowed":completeness("selection_allowed"),"counts":counts,
        "collection_owner":if from_workbench{"工作台名单采集与原采集流程"}else{"旧采集流程"},
        "pools":pools,"candidates":candidates.into_values().collect::<Vec<_>>(),"facts":facts.into_values().collect::<Vec<_>>(),"insights":insights,
        "stages":stages,"inbox":inbox,"work":work,"schedule":schedule,"interaction":interaction,
        "receipt_evidence":status_evidence,"start_evidence":start_evidence,"intake_evidence":intake,
        "evidence":ev.paths}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pool_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ym-ops-pool-{}-{name}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn read_pool(dir: &Path, day: &str, text: &str) -> (Vec<Value>, Vec<Value>) {
        let path = dir.join(format!("{day}.md"));
        fs::write(&path, text).unwrap();
        let canon = path.canonicalize().unwrap();
        let root = dir.canonicalize().unwrap();
        let mut ev = Evidence::default();
        let (receipt, candidates, facts) =
            pool_rows(&canon, day, "主池", &root, &mut ev, false).unwrap();
        assert_eq!(receipt["status"], json!("loaded"));
        (candidates, facts)
    }

    // `### P-<日>-02 ｜ 标题` 里 ｜ 前的空格不是卡号的一部分：入台卡号必须是
    // 无空白的规范编号，否则清单与脚本按规范编号引用这张卡永远查不到。
    #[test]
    fn pool_rows_trims_fact_and_candidate_ids() {
        let day = "2026-12-28";
        let dir = pool_dir("trim");
        let (candidates, facts) = read_pool(
            &dir,
            day,
            "| C-20261228-01 候选标题 | ready | 候选摘要 | P-20261228-02 |\n\n\
             ### P-20261228-02 ｜ 事实卡标题\n\n事实正文。\n",
        );
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0]["id"], json!("P-20261228-02"));
        assert_eq!(candidates[0]["id"], json!("C-20261228-01"));
        assert_eq!(candidates[0]["fact"], json!("P-20261228-02"));
        fs::remove_dir_all(&dir).ok();
    }

    // 解析层不吞行：两张卡都读出来，但去空白后撞成同一编号时收表整份报错，
    // 不静默覆盖成一张（否则清单引用会落到另一张卡的事实上）。
    #[test]
    fn duplicate_card_ids_after_trim_fail_closed() {
        let day = "2026-12-28";
        let dir = pool_dir("duplicate");
        let (_, facts) = read_pool(
            &dir,
            day,
            "### P-20261228-02 ｜ 甲卡\n\n甲的正文。\n\n### P-20261228-02｜ 乙卡\n\n乙的正文。\n",
        );
        assert_eq!(facts.len(), 2, "两张卡都在解析结果里");
        let error = card_map(facts, "事实卡", day).unwrap_err();
        assert!(error.to_string().contains("P-20261228-02"), "撞号必须点名卡号：{error}");
        fs::remove_dir_all(&dir).ok();
    }
}
