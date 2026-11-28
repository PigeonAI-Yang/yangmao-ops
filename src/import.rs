use anyhow::{Context, Result};
use chrono::{DateTime, NaiveDate};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

fn optional(path: &Path) -> Result<Option<String>> {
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
struct Evidence {
    paths: BTreeMap<String, PathBuf>,
}

impl Evidence {
    fn add(&mut self, path: &Path, allowed: &Path) -> Option<String> {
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
                    if id.starts_with(&prefix) {
                        candidates.push(
                            json!({"id": id, "title": title, "status": status, "summary": body,
                            "fact": fact.split_whitespace().find(|word| word.starts_with("P-")),
                            "pool": name, "evidence": source,
                            "links": markdown_links(body, path.parent().unwrap(), docs, ev)}),
                        );
                    }
                }
            }
        }
        if let Some((id, title)) = line.strip_prefix("### ").and_then(|s| s.split_once('｜')) {
            if id.starts_with(&facts_prefix) {
                let body = lines[line_index + 1..]
                    .iter()
                    .copied()
                    .take_while(|s| !s.starts_with('#'))
                    .collect::<Vec<_>>()
                    .join("\n");
                facts.push(
                    json!({"id": id, "title": title, "body":body.trim(),"evidence": source,
                    "links":markdown_links(&body,path.parent().unwrap(),docs,ev)}),
                );
            }
        }
    }
    Ok((
        json!({"id": name, "status": "loaded", "count": candidates.len(), "evidence": source}),
        candidates,
        facts,
    ))
}

fn text_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key)?.as_str()
}

fn x_ids(raw: &Value, day: &str, cut: &str, list: &str) -> Option<BTreeSet<String>> {
    let window = raw.get("morning")?;
    if text_field(window, "date")? != day
        || text_field(window, "end")? != cut
        || text_field(raw, "list_url")?
            .trim_end_matches('/')
            .rsplit('/')
            .next()?
            != list
    {
        return None;
    }
    let start = DateTime::parse_from_rfc3339(text_field(window, "daily_start")?).ok()?;
    let end = DateTime::parse_from_rfc3339(cut).ok()?;
    if end - start != chrono::Duration::hours(24) {
        return None;
    }
    let mut ids = BTreeSet::new();
    for row in raw.get("posts")?.as_array()? {
        let id = text_field(row, "status_id")?;
        if let Some(at) =
            text_field(row, "posted_at_raw").and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        {
            if at > start && at <= end {
                ids.insert(id.to_owned());
            }
        }
    }
    Some(ids)
}

fn ledger(path: &Path, query: &str) -> Result<Value> {
    if !path.is_file() {
        return Ok(json!({"status":"missing","source": path_string(path),"items":[]}));
    }
    let con = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    con.busy_timeout(std::time::Duration::from_secs(2))?;
    let mut stmt = con.prepare(query)?;
    let rows = stmt
        .query_map([], |r| {
            let value = |n| r.get::<_, Option<String>>(n);
            Ok(
                json!({"id":value(0)?,"kind":value(1)?,"status":value(2)?,"at":value(3)?,
            "topic":value(4)?,"url":value(5)?,"receipt":value(6)?}),
            )
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"status":"loaded","source":path_string(path),"limit":50,"items":rows}))
}

pub fn snapshot(site: &Path, reader: &Path, day: &str) -> Result<Value> {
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
        for row in c {
            candidates.insert(row["id"].as_str().unwrap().to_owned(), row);
        }
        for row in f {
            facts.insert(row["id"].as_str().unwrap().to_owned(), row);
        }
    }
    let mut stages = Vec::new();
    let mut x = BTreeSet::new();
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
        if stage["kind"] == "x" {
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
                    if let Some(ids) = cut.as_deref().and_then(|c| x_ids(&raw, day, c, id)) {
                        count = Some(ids.len());
                        x.extend(ids);
                        if stage["status"] == "complete" {
                            x_lists.insert(id.to_owned());
                        }
                    }
                }
            }
        }
        stages.push(
            json!({"id":stage["id"],"name":stage["source"],"kind":stage["kind"],
            "status":stage["status"],"reason":stage["reason"],"window":stage["window"],
            "window_unique":count,"details":stage["evidence"],"evidence":source}),
        );
    }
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
    let schedule = ledger(&scratch.join("x_article_schedule.sqlite3"),
        "SELECT CAST(id AS TEXT),'X 长文',status,at,p_card_id,url,receipt FROM article_schedule ORDER BY at DESC,id DESC LIMIT 50")?;
    let interaction = ledger(&scratch.join("x_executor.sqlite3"),
        "SELECT CAST(id AS TEXT),'关注记录',verdict,strftime('%Y-%m-%dT%H:%M:%SZ',pressed_at,'unixepoch'),handle,NULL,NULL FROM follow_action ORDER BY pressed_at DESC,id DESC LIMIT 50")?;
    let start_evidence = ev.add(&log, &docs);
    let counts = json!({"x_unique_observed":x.len(),"x_complete_lists":x_lists.len(),"x_expected_lists":6,
        "x_count_complete":x_lists.len()==6 && x_sources.len()==6,"candidates":candidates.len(),"facts":facts.len(),
        "pools_complete":pools.iter().all(|p| p["status"]=="loaded")});
    Ok(
        json!({"date":day,"planned":format!("{day}T07:30:00+08:00"),"started":start,"cutoff":cut,
        "complete":status["complete"],"selection_allowed":status["selection_allowed"],"counts":counts,
        "pools":pools,"candidates":candidates.into_values().collect::<Vec<_>>(),"facts":facts.into_values().collect::<Vec<_>>(),
        "stages":stages,"inbox":inbox,"work":work,"schedule":schedule,"interaction":interaction,
        "receipt_evidence":status_evidence,"start_evidence":start_evidence,"intake_evidence":intake,
        "evidence":ev.paths}),
    )
}
