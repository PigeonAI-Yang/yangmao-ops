use crate::{
    relationship::{self, Draft},
    relationship_parity::{current_unfollow_protections,permanent_unfollow_protection},
    work_handoffs,
};
use anyhow::{ensure, Context, Result};
use chrono::{DateTime, Duration, FixedOffset, NaiveDate, TimeZone, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS relationship_rounds(
        day TEXT NOT NULL,kind TEXT NOT NULL,due TEXT NOT NULL,snapshot_rev INTEGER NOT NULL,
        state TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(kind,due,snapshot_rev));",
    )?;
    Ok(())
}

pub(crate) fn view(c: &Connection, day: &str) -> Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT body FROM relationship_rounds WHERE day=?1 ORDER BY due,kind,snapshot_rev",
    )?;
    let rows = q.query_map([day], |r| r.get::<_, String>(0))?;
    Ok(rows
        .map(|r| Ok(serde_json::from_str(&r?)?))
        .collect::<Result<_>>()?)
}

pub(crate) fn inbox(c: &Connection, day: &str) -> Result<Vec<Value>> {
    let mut q=c.prepare("SELECT w.id,w.title,w.assignee,w.state,x.intent FROM role_work w JOIN relationship_cases x ON x.task=w.id
        WHERE w.day=?1 AND w.state IN ('assigned','claimed') AND x.intent IN ('follow_candidate','unfollow_review')
        ORDER BY w.id")?;
    let rows = q.query_map([day], |r| {
        Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
            r.get::<_,String>(3)?,r.get::<_,String>(4)?))
    })?;
    rows.map(|row| {
        let (id,title,assignee,state,intent)=row?;
        let ledger=relationship::manual_status(c,id)?;
        let phase=ledger.as_ref().and_then(|action|action["status"].as_str())
            .unwrap_or(if state=="claimed" {"awaiting_human_preparation"} else {"awaiting_assignee"});
        Ok(json!({"id":id,"title":title,"assignee":assignee,"intent":intent,
            "phase":phase,"execution_lane":relationship::execution_lane(c,&intent)?}))
    }).collect()
}

pub(crate) fn has_review_day(c: &Connection, day: &str) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(SELECT 1 FROM relationship_rounds WHERE day=?1 AND kind='unfollow_review')",
        [day],
        |r| r.get(0),
    )?)
}

fn beijing() -> FixedOffset {
    FixedOffset::east_opt(28800).unwrap()
}

pub(crate) struct Clock {
    from: NaiveDate,
    test_at: Option<DateTime<FixedOffset>>,
}
impl Clock {
    pub(crate) fn managed_from(&self) -> Option<NaiveDate> {
        self.test_at.is_none().then_some(self.from)
    }
    pub(crate) fn from_args(args: &[String], canonical_daily: bool) -> Result<Option<Self>> {
        let sample = crate::opt(args, "--relationship-test-at");
        let Some(date) = crate::opt(args, "--relationship-from") else {
            ensure!(sample.is_none(), "联调时刻需要同时给 --relationship-from");
            return Ok(None);
        };
        let from = NaiveDate::parse_from_str(date, "%Y-%m-%d")?;
        let test_at = sample.map(DateTime::parse_from_rfc3339).transpose()?;
        if let Some(at) = test_at {
            let now = Utc::now();
            ensure!(
                !canonical_daily
                    && at.offset() == &beijing()
                    && at.date_naive() == from
                    && at.signed_duration_since(now) >= -Duration::minutes(10)
                    && at.signed_duration_since(now) <= Duration::hours(4),
                "联调时刻只允许隔离库，匹配启用日并位于近时窗口；十分钟内可重启校验"
            );
        }
        Ok(Some(Self { from, test_at }))
    }

    fn slots(&self, now: DateTime<Utc>) -> Result<Vec<Slot>> {
        let wall = now.with_timezone(&beijing());
        let today = wall.date_naive();
        if today < self.from {
            return Ok(vec![]);
        }
        let at = |hour, minute| -> Result<DateTime<FixedOffset>> {
            Ok(beijing()
                .from_local_datetime(&today.and_hms_opt(hour, minute, 0).context("无效班次")?)
                .single()
                .context("北京时间班次不唯一")?)
        };
        let zero = self.test_at.unwrap_or(at(0, 0)?);
        let morning = self.test_at.unwrap_or(at(9, 30)?);
        let review_day = if self.test_at.is_some() {
            today
        } else {
            today.pred_opt().context("无法取得前一业务日")?
        };
        let candidates = [
            Slot {
                day: review_day,
                kind: "unfollow_review",
                due: zero,
            },
            Slot {
                day: today,
                kind: "follow_candidate",
                due: morning,
            },
        ];
        Ok(candidates
            .into_iter()
            .filter(|s| s.due <= wall && s.due.date_naive() == today)
            .collect())
    }
}

struct Slot {
    day: NaiveDate,
    kind: &'static str,
    due: DateTime<FixedOffset>,
}
struct Item {
    case: Draft,
    fact: Option<String>,
    brief: String,
    original_task: Option<i64>,
    original_observation: Option<i64>,
}

fn official_label(label: &str) -> bool {
    let label = label.trim();
    label == "官号"
        || label == "官方 X"
        || label == "官方 X 帖"
        || (label.ends_with(" 官号") && !label.starts_with("非"))
}

fn status_url(url: &str) -> Option<(String, String)> {
    let (head, post) = url.split_once("/status/")?;
    let who = relationship::target(head)?;
    ((15..=20).contains(&post.len())
        && !post.starts_with('0')
        && post.bytes().all(|b| b.is_ascii_digit()))
    .then(|| (who, post.to_owned()))
}

fn follow(snapshot: &Value) -> Vec<Item> {
    // 卡号一律按去掉首尾空白后的规范编号比对：历史池文件让事实卡 id 带着 ｜ 前
    // 的空格入台，精确比对会把这些候选的 ready 事实卡整批漏掉。
    let ready: BTreeSet<_> = snapshot["candidates"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r["status"] == "ready")
        .filter_map(|r| r["fact"].as_str().map(str::trim))
        .collect();
    let mut out = BTreeMap::new();
    for fact in snapshot["facts"].as_array().into_iter().flatten() {
        let Some(fact_id) = fact["id"].as_str().map(str::trim).filter(|id| ready.contains(id)) else {
            continue;
        };
        let Some(title) = fact["title"].as_str().filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        for link in fact["links"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|l| l["label"].as_str().is_some_and(official_label))
        {
            let Some((target, id)) = link["url"].as_str().and_then(status_url) else {
                continue;
            };
            let source = format!("https://x.com/{target}/status/{id}");
            out.entry(target.clone()).or_insert_with(||Item{
                fact:Some(fact_id.to_string()),original_task:None,original_observation:None,
                brief:"核对来源归属、是否已关注，以及是否值得持续跟踪，记录证据和结论交统筹。此单不授权关注，不把已覆盖信源计为新增关注。".into(),
                case:Draft{intent:"follow_candidate".into(),target,source,
                    rationale:format!("已核事实卡 {fact_id} 将其列为官号来源：{}",title.chars().take(180).collect::<String>())},
            });
        }
    }
    out.into_values().collect()
}

fn review(c: &Connection, due: DateTime<FixedOffset>) -> Result<Vec<Item>> {
    let mut q=c.prepare("SELECT a.target,a.task,a.seq,a.at,k.source,
        (SELECT outcome FROM relationship_observations r WHERE r.account=a.account AND r.target=a.target
            AND r.seq>a.seq AND outcome IN ('followback_confirmed','no_followback_observed','observation_unknown')
            ORDER BY seq DESC LIMIT 1)
        FROM relationship_observations a JOIN relationship_cases k ON k.task=a.task
        WHERE a.account=?1 AND a.outcome='followed_manually' AND k.intent='follow_candidate'
        AND a.seq=(SELECT max(m.seq) FROM relationship_observations m WHERE m.account=a.account AND m.target=a.target
         AND m.outcome IN ('followed_manually','unfollowed_manually')) ORDER BY a.at,a.target")?;
    let rows = q.query_map([relationship::ACCOUNT], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, Option<String>>(5)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (target, task, seq, at, source, seen) = row?;
        let Ok(at) = DateTime::parse_from_rfc3339(&at) else {
            continue;
        };
        if due.signed_duration_since(at) < Duration::hours(24)
            || seen.as_deref() == Some("followback_confirmed")
        {
            continue;
        }
        let evidence = if seen.as_deref() == Some("no_followback_observed") {
            "旧观察曾明确未回关，需要重新核对"
        } else {
            "回关状态未知，不能视为未回关"
        };
        out.push(Item{
            fact:None,original_task:Some(task),original_observation:Some(seq),
            brief:format!("只读核对同账号和同目标当前关系，记录实际观察时间和证据，交统筹决定。{evidence}。本单不授权取关。"),
            case:Draft{intent:"unfollow_review".into(),target,source,
                rationale:format!("工作台人工关注回执 #{task}、记录 {seq}，{} 入账；到本轮零点已满 24 小时。",at.with_timezone(&beijing()).to_rfc3339())},
        });
    }
    Ok(out)
}

fn skip(c: &Connection, day: &str, item: &Item) -> Result<Option<&'static str>> {
    let t = &item.case.target;
    if relationship::has_conflict(c, day, &item.case)? {
        return Ok(Some("existing_case_or_unresolved_action"));
    }
    let taken:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_cases x JOIN role_work w ON w.id=x.task
        LEFT JOIN firefox_slots f ON f.task=x.task WHERE x.account=?1 AND x.target=?2 AND x.intent<>'nightly_audit'
        AND ((w.day=?3 AND ?4='follow_candidate') OR f.state IN ('waiting','reserved','attached','human','reconcile')))",
        params![relationship::ACCOUNT,t,day,item.case.intent],|r|r.get(0))?;
    if taken {
        return Ok(Some("same_day_or_reserved"));
    }
    if item.case.intent == "follow_candidate" {
        let known: bool = c.query_row(
            "SELECT EXISTS(SELECT 1 FROM relationship_observations WHERE account=?1 AND target=?2
            AND outcome IN ('followed_manually','unfollowed_manually'))",
            params![relationship::ACCOUNT, t],
            |r| r.get(0),
        )?;
        if known {
            return Ok(Some("existing_relationship_history"));
        }
        let mut statement=c.prepare("SELECT source FROM relationship_cases WHERE account=?1 AND target=?2 AND intent='follow_candidate'")?;
        let rows =
            statement.query_map(params![relationship::ACCOUNT, t], |r| r.get::<_, String>(0))?;
        let current = status_url(&item.case.source);
        for row in rows {
            if status_url(&row?) == current {
                return Ok(Some("same_source_already_reviewed"));
            }
        }
    }
    Ok(None)
}

fn run(c: &Connection, reader: &Path, s: &Slot, now: DateTime<Utc>, include_legacy:bool, managed:bool) -> Result<()> {
    let day = s.day.to_string();
    let due = s.due.to_rfc3339();
    let snap = c
        .query_row("SELECT body,rev FROM snapshots WHERE day=?1", [&day], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .optional()?;
    let rev = snap.as_ref().map_or(0, |s| s.1);
    let key = if s.kind == "follow_candidate" { rev } else { 0 };
    let old: Option<String> = c
        .query_row(
            "SELECT state FROM relationship_rounds WHERE kind=?1 AND due=?2 AND snapshot_rev=?3",
            params![s.kind, due, key],
            |r| r.get(0),
        )
        .optional()?;
    if old
        .as_deref()
        .is_some_and(|st| !matches!(st, "awaiting_material" | "account_held"))
    {
        return Ok(());
    }
    let mut assigned = Vec::new();
    let mut skipped = Vec::new();
    let mut scanned = 0;
    let mut source_complete = None;
    let mut legacy_summary=Value::Null;
    let automatic=managed&&s.kind=="unfollow_review"&&relationship::unfollow_queue::enabled(c)?;
    let state = if snap.is_some() || s.kind == "unfollow_review" {
        let items = if s.kind == "follow_candidate" {
            let snapshot: Value =
                serde_json::from_str(&snap.as_ref().context("缺关注候选材料")?.0)?;
            source_complete = Some(snapshot["counts"]["pools_complete"] == true);
            follow(&snapshot)
        } else {
            review(c, s.due)?
        };
        scanned = items.len();
        let protections=if s.kind=="unfollow_review"
            && items.iter().any(|item|permanent_unfollow_protection(&item.case.target).is_none()) {
            current_unfollow_protections(reader,now)?
        } else {
            BTreeMap::new()
        };
        for item in items {
            if s.kind=="unfollow_review" {
                if let Some(protection)=permanent_unfollow_protection(&item.case.target)
                    .or_else(||protections.get(&item.case.target).copied()) {
                    skipped.push(json!({"target":item.case.target,"reason":protection.code(),
                        "detail":protection.explanation(),"protected_until":protection.until(),"source":item.case.source,
                        "original_task":item.original_task,"original_observation":item.original_observation}));
                    continue;
                }
            }
            if let Some(reason) = skip(c, &day, &item)? {
                skipped.push(json!({"target":item.case.target,"reason":reason,"source":item.case.source}));
                continue;
            }
            let origin=if automatic {
                relationship::unfollow_queue::origin(c,&item.case.target,item.original_task,item.original_observation)?
            } else {None};
            if let Some(origin)=&origin {
                if relationship::unfollow_queue::terminal_episode(c,origin.observation)? {
                    skipped.push(json!({"target":item.case.target,"reason":"same_episode_already_not_following",
                        "original_observation":item.original_observation}));
                    continue;
                }
                if let Some(stop)=relationship::unfollow_queue::target_read_hold(c,&origin.uid)
                    .map_err(|e| anyhow::anyhow!("{}",e.1))? {
                    skipped.push(json!({"target":item.case.target,"uid":origin.uid,"reason":"target_profile_request_held",
                        "original_observation":item.original_observation,"request_hold":stop}));
                    continue;
                }
                if let Some((task,execution,requeued))=relationship::unfollow_queue::reuse_by_uid(
                    c,&origin,s.due.with_timezone(&Utc),now)
                    .map_err(|e| anyhow::anyhow!("取关队列按 UID 去重失败：{e}"))? {
                    let row=json!({"task":task,"target":item.case.target,"uid":origin.uid,
                        "original_task":item.original_task,"original_observation":item.original_observation,
                        "execution":execution,"reused":true});
                    if requeued {assigned.push(row);}
                    else {skipped.push(json!({"target":item.case.target,"uid":origin.uid,
                        "task":task,"reason":execution,"reused":true}));}
                    continue;
                }
            }
            let brief=if origin.is_some() {"零点班核同 UID、当前关注与回关；明确符合旧规则才自动办理，结果回到此单。"}
                else {&item.brief};
            let id = work_handoffs::assign_relationship(
                c,
                &day,
                &now.to_rfc3339(),
                &item.case,
                item.fact.as_deref(),
                brief,
            )
            .map_err(|e| anyhow::anyhow!("关系单写入失败：{}", e.1))?;
            let execution=if let Some(origin)=origin {
                relationship::unfollow_queue::enqueue(c,id,&origin,s.due.with_timezone(&Utc),now)?
            } else {"review_only"};
            assigned.push(json!({"task":id,"target":item.case.target,"fact":item.fact,"source":item.case.source,
                "original_task":item.original_task,"original_observation":item.original_observation,"execution":execution}));
        }
        if s.kind=="unfollow_review" && include_legacy {
            let legacy=crate::relationship_parity::legacy_night(reader,s.due)?;
            legacy_summary=legacy.summary;
            scanned+=legacy.eligible.len();
            let current_protections=if legacy.eligible.is_empty() {BTreeMap::new()}
                else {current_unfollow_protections(reader,now)?};
            let mut uid_counts=BTreeMap::new();
            for item in &legacy.eligible {*uid_counts.entry(item.uid.clone()).or_insert(0usize)+=1;}
            for baseline in legacy.eligible {
                let target=&baseline.target;
                if let Some(hold)=permanent_unfollow_protection(target)
                    .or_else(||current_protections.get(target).copied()) {
                    skipped.push(json!({"target":target,"reason":hold.code(),"detail":hold.explanation(),"protected_until":hold.until()}));
                    continue;
                }
                if uid_counts.get(&baseline.uid).is_some_and(|n|*n>1) {
                    skipped.push(json!({"target":target,"reason":"legacy_shared_uid_requires_review","uid":baseline.uid}));
                    continue;
                }
                let stamped=DateTime::parse_from_rfc3339(&baseline.followed_at)?;
                let newer:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_observations
                    WHERE account=?1 AND target=?2 AND julianday(at)>=julianday(?3)
                    AND outcome IN ('followed_manually','unfollowed_manually','followback_confirmed','action_unknown'))",
                    params![relationship::ACCOUNT,target,stamped.to_rfc3339()],|r|r.get(0))?;
                let item=Item{fact:None,original_task:None,original_observation:None,
                    brief:format!("旧关注底账已核同一关注记录和 UID {}。只读核对当前仍关注及回关证据，回关未知就保留待核。此单不授权取关。",baseline.uid),
                    case:Draft{intent:"unfollow_review".into(),target:target.clone(),source:format!("https://x.com/{target}"),
                        rationale:format!("原关注底账 {} 第 {} 条，{}；当前派单不补做旧队列。",
                            baseline.archive_file,baseline.line,baseline.followed_at)}};
                let reason=if newer {Some("newer_workbench_relationship")} else {skip(c,&day,&item)?};
                if let Some(reason)=reason {
                    skipped.push(json!({"target":target,"reason":reason,"source":item.case.source}));
                    continue;
                }
                let id=work_handoffs::assign_relationship(c,&day,&now.to_rfc3339(),&item.case,None,&item.brief)
                    .map_err(|e|anyhow::anyhow!("历史底账复核单写入失败：{}",e.1))?;
                c.execute("INSERT INTO relationship_legacy_episodes(task,target,uid,followed_at,body) VALUES(?1,?2,?3,?4,?5)",
                    params![id,target,baseline.uid,baseline.followed_at,serde_json::to_string(&baseline)?])?;
                assigned.push(json!({"task":id,"target":target,"source":item.case.source,"baseline":"legacy_follow_ledger",
                    "uid":baseline.uid,"followed_at":baseline.followed_at}));
            }
        }
        if !assigned.is_empty() {
            "assigned"
        } else if source_complete == Some(false) {
            "source_incomplete"
        } else {
            "no_eligible"
        }
    } else {
        "awaiting_material"
    };
    if old.as_deref() == Some(state) {
        return Ok(());
    }
    let note = json!({"state":state,"kind":s.kind,"business_day":day,"due":due,
        "checked_at":now.with_timezone(&beijing()).to_rfc3339(),"snapshot_revision":rev,
        "account":relationship::ACCOUNT,"assignee":"采集","recipient":"统筹",
        "candidate_source_complete":source_complete,"eligible_before_dedup":scanned,"assigned":assigned,
        "skipped":skipped,"scope":"local_assignment_only","platform_actions_by_scheduler":0,
        "night_audit":if automatic{"paired_chrome_due_queue"}else{"read_local_ledger_only"},
        "legacy_follow_baseline":legacy_summary});
    c.execute("INSERT INTO relationship_rounds (day,kind,due,snapshot_rev,state,body) VALUES(?1,?2,?3,?4,?5,?6)
        ON CONFLICT(kind,due,snapshot_rev) DO UPDATE SET state=excluded.state,body=excluded.body",
        params![day,s.kind,due,key,state,note.to_string()])?;
    Ok(())
}

fn needs_run(c:&Connection,s:&Slot)->Result<bool>{
    let day=s.day.to_string();
    let due=s.due.to_rfc3339();
    let snap=c.query_row("SELECT rev FROM snapshots WHERE day=?1",[&day],|r|r.get::<_,i64>(0)).optional()?;
    let key=if s.kind=="follow_candidate"{snap.unwrap_or(0)}else{0};
    let old:Option<String>=c.query_row(
        "SELECT state FROM relationship_rounds WHERE kind=?1 AND due=?2 AND snapshot_rev=?3",
        params![s.kind,due,key],|r|r.get(0)).optional()?;
    Ok(old.is_none_or(|state|matches!(state.as_str(),"awaiting_material"|"account_held")))
}

pub(crate) struct PreparedFollowCapture {
    evidence:Value, version:i64, automatic:bool, browser_batch:Option<(i64,Value)>,
    screened:Vec<Value>, skipped:Vec<Value>, planned:Vec<PlannedFollowItem>,
}

struct PlannedFollowItem {
    item:Item, row:Value, uid:String, reply:String, source:String,
}

// 外部增长原件解码、策略快照与候选筛选在读池完成；调用方随后才开短写事务。
pub(crate) fn prepare_follow_capture(
    c:&Connection,reader:&Path,day:NaiveDate,due:DateTime<FixedOffset>,now:DateTime<Utc>,
    growth_update:Option<crate::relationship_parity::DispatchCapture>,
)->Result<Option<PreparedFollowCapture>>{
    let date=day.to_string();
    let plan=due.to_rfc3339();
    let prior:Option<(i64,Value)>=c.query_row(
        "SELECT snapshot_rev,body FROM relationship_rounds
         WHERE day=?1 AND kind='follow_candidate' AND due=?2 AND json_type(body,'$.growth_evidence')='object'
         ORDER BY snapshot_rev DESC LIMIT 1",params![date,plan],
        |r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?)))
        .optional()?.map(|(rev,body)|Ok::<_,anyhow::Error>((rev,serde_json::from_str(&body)?))).transpose()?;
    if growth_update.is_none()&&prior.is_some(){return Ok(None);}
    let dir=reader.join(".scratch");
    let input=growth_update.unwrap_or_else(||crate::relationship_parity::load_dispatch_capture(&dir));
    let browser_batch:Option<(i64,Value)>=c.query_row("SELECT CAST(json_extract(body,'$.policy_version') AS INTEGER),body
        FROM growth_browser_batches WHERE day=?1 AND finished_at IS NOT NULL
        AND json_extract(body,'$.sha256')=?2 AND json_extract(body,'$.status')='captured'
        AND json_extract(body,'$.source')='workbench_chrome' AND json_extract(body,'$.follow_mode')='automatic_uid_policy'
        ORDER BY finished_at DESC LIMIT 1",params![date,input.sha.as_deref().unwrap_or_default()],
        |r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?
        .map(|(version,body)|Ok::<_,anyhow::Error>((version,serde_json::from_str(&body)?))).transpose()?;
    let (version,policy)=if let Some((version,_))=&browser_batch{
        (*version,crate::growth_policy::at_version(c,*version)?)
    }else if let Some((_,note))=&prior{
        let version=note["strategy_version"].as_i64().context("原增长班缺策略版本")?;
        (version,crate::growth_policy::at_version(c,version)?)
    }else{
        let (version,policy,_)=crate::growth_policy::active(c)?;(version,policy)
    };
    let evidence=crate::relationship_parity::dispatch_capture(&dir,&input,day,now,&policy);
    let automatic=browser_batch.is_some();
    let mut skipped=evidence["skipped"].as_array().cloned().unwrap_or_default();
    let mut screened=evidence["candidates"].as_array().cloned().unwrap_or_default();
    if automatic {
        screened.sort_by(|a,b|{
            let count=|row:&Value,key:&str|row[key].as_u64().unwrap_or(0);
            count(b,"recent_replies").cmp(&count(a,"recent_replies"))
                .then_with(||count(b,"recent_days").cmp(&count(a,"recent_days")))
                .then_with(||{
                    let left=count(b,"replies")*count(a,"sampled").max(1);
                    let right=count(a,"replies")*count(b,"sampled").max(1);
                    left.cmp(&right)
                })
        });
    }
    let mut planned=Vec::new();
    if let Some(source)=evidence["thread"].as_str().filter(|_|evidence["status"]=="available"){
        for row in &screened {
            let verdict=row["verdict"].as_str().unwrap_or("profile_or_relationship_unconfirmed");
            let target=row["handle"].as_str().context("增长证据缺对象")?;
            if verdict!="high" {
                skipped.push(json!({"target":target,"reply":row["reply"],"reason":verdict}));
                continue;
            }
            let uid=row["uid"].as_str().context("合格对象缺已核 UID")?;
            let reply=row["reply"].as_str().context("合格对象缺原回复")?;
            let previous:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_rounds rounds,
                json_each(rounds.body,'$.assigned') item
                WHERE rounds.kind='follow_candidate' AND json_type(rounds.body,'$.growth_evidence')='object'
                AND (json_extract(item.value,'$.uid')=?1 OR json_extract(item.value,'$.target')=?2))",
                params![uid,target],|r|r.get(0))?;
            if previous||planned.iter().any(|p:&PlannedFollowItem|p.uid==uid) {
                skipped.push(json!({"target":target,"reply":reply,"reason":"growth_target_already_dispatched"}));
                continue;
            }
            let item=Item{case:Draft{intent:"follow_candidate".into(),target:target.into(),source:source.into(),
                rationale:format!("AI 原帖最新评论候选。证据 {}，策略版本 {version}，活跃回复样本 {}/{}。",
                    evidence["sha256"].as_str().unwrap_or_default(),row["replies"],row["sampled"])},
                fact:None,original_task:None,original_observation:None,
                brief:if automatic{format!("原班策略按原帖 {source} 与原回复 {reply} 选出 UID {uid}。工作台按开关和额度办理，回执以实际读回为准。")}
                    else{format!("对照原帖 {source} 与原回复 {reply}，核对对象 UID {uid}、关系和候选资格。只派人工复核，本单不授权关注。")}};
            if let Some(reason)=skip(c,&date,&item)? {
                skipped.push(json!({"target":target,"reply":reply,"reason":reason}));
                continue;
            }
            planned.push(PlannedFollowItem{item,row:row.clone(),uid:uid.to_string(),reply:reply.to_string(),source:source.to_string()});
        }
    }
    Ok(Some(PreparedFollowCapture{evidence,version,automatic,browser_batch,screened,skipped,planned}))
}

pub(crate) fn run_managed(
    c: &Connection,
    reader: &Path,
    day: NaiveDate,
    kind: &'static str,
    due: DateTime<FixedOffset>,
    now: DateTime<Utc>,
    prepared: Option<PreparedFollowCapture>,
    include_legacy: bool,
) -> Result<Value> {
    let revision: i64 = c.query_row(
        "SELECT coalesce((SELECT rev FROM snapshots WHERE day=?1),0)",
        [day.to_string()],
        |r| r.get(0),
    )?;
    if kind == "follow_candidate" {
        let date = day.to_string();
        let plan = due.to_rfc3339();
        let prior: Option<(i64, Value)> = c
            .query_row(
                "SELECT snapshot_rev,body FROM relationship_rounds
            WHERE day=?1 AND kind=?2 AND due=?3 AND json_type(body,'$.growth_evidence')='object'
            ORDER BY snapshot_rev DESC LIMIT 1",
                params![date, kind, plan],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
            .map(|(rev, body)| Ok::<_, anyhow::Error>((rev, serde_json::from_str(&body)?)))
            .transpose()?;
        let Some(PreparedFollowCapture{evidence,version,automatic,browser_batch,screened,skipped,planned})=prepared else {
            if let Some((_,note))=&prior {
                let mut note=note.clone();
                note["prior_slot"]=true.into();
                return Ok(note);
            }
            anyhow::bail!("缺增长捕获读池预计算结果");
        };
        let growth_sha=evidence["sha256"].as_str().unwrap_or_default();
        let mut assigned: Vec<Value> = vec![];
        for planned in planned {
            // 唯一键是最终防重复写闸；规划及昂贵的 JSON/历史检查已在读池完成。
            let key=format!("relationship:follow_candidate:{}",planned.item.case.target);
            let exists:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM role_work WHERE day=?1 AND request_key=?2)",
                params![date,key],|r|r.get(0))?;
            if exists{continue;}
            let id=work_handoffs::assign_relationship(
                c,&date,&now.to_rfc3339(),&planned.item.case,None,&planned.item.brief)
                .map_err(|e|anyhow::anyhow!("增长复核单写入失败：{}",e.1))?;
            assigned.push(json!({"task":id,"target":planned.item.case.target,"uid":planned.uid,
                "source":planned.source,"reply":planned.reply,
                "quality":{"recent_replies":planned.row["recent_replies"],"recent_days":planned.row["recent_days"],
                    "replies":planned.row["replies"],"sampled":planned.row["sampled"]}}));
        }
        let newly_assigned = assigned.clone();
        if let Some((_, note)) = &prior {
            let mut combined = note["assigned"].as_array().cloned().unwrap_or_default();
            combined.extend(assigned);
            assigned = combined;
        }
        let complete = evidence["complete"] == true;
        let state = if !assigned.is_empty() {
            if complete {
                "assigned"
            } else {
                "growth_assigned_partial"
            }
        } else if complete {
            "no_eligible"
        } else {
            "growth_evidence_incomplete"
        };
        let mut report = json!({"state":state,"kind":kind,"business_day":date,"due":plan,
            "checked_at":now.with_timezone(&beijing()).to_rfc3339(),"snapshot_revision":revision,
            "strategy_version":version,"track":"growth","account":relationship::ACCOUNT,"assignee":"采集","recipient":"统筹",
            "growth_evidence":{"artifact":evidence["artifact"],"sha256":evidence["sha256"],"thread":evidence["thread"],
                "observed_at":evidence["observed_at"],"status":evidence["status"],"reason":evidence["reason"]},
            "candidate_source_complete":complete,
            "eligible_before_dedup":screened.iter().filter(|r|r["verdict"]=="high").count(),
            "screened":screened,"assigned":assigned,"newly_assigned":newly_assigned,"skipped":skipped,
            "editorial_sources_not_growth_candidates":true,"platform_actions_by_scheduler":0,"online_requests":0});
        let written = if let Some((original_revision, _)) = prior {
            c.execute(
                "UPDATE relationship_rounds SET state=?5,body=?6
                WHERE day=?1 AND kind=?2 AND due=?3 AND snapshot_rev=?4",
                params![
                    date,
                    kind,
                    plan,
                    original_revision,
                    state,
                    report.to_string()
                ],
            )?
        } else {
            c.execute(
                "INSERT INTO relationship_rounds(day,kind,due,snapshot_rev,state,body)
          VALUES(?1,?2,?3,?4,?5,?6)
          ON CONFLICT(kind,due,snapshot_rev) DO UPDATE SET state=excluded.state,body=excluded.body
          WHERE relationship_rounds.state IN ('awaiting_material','account_held')",
                params![date, kind, plan, revision, state, report.to_string()],
            )?
        };
        ensure!(written == 1, "已有原班回执，未覆盖先前派单结果");
        if automatic {
            let mut queued=Vec::new();
            for row in &newly_assigned {
                let id=row["task"].as_i64().context("原班关注单缺任务号")?;
                let target=row["target"].as_str().context("原班关注单缺对象")?;
                let uid=row["uid"].as_str().context("原班关注单缺 UID")?;
                let mut result=relationship::follow_queue::enqueue_policy_follow(c,&date,id,target,uid,growth_sha,version,now)?;
                if result["state"]=="queued" {
                    let (_, batch)=browser_batch.as_ref().context("增长回执没有浏览器批次")?;
                    let quality=&row["quality"];
                    c.execute("INSERT INTO relationship_follow_rank(task,home_run,home_batch,recent,recent_days,replies,sampled)
                        VALUES(?1,?2,?3,?4,?5,?6,?7)",params![id,batch["parent_run"].as_i64().filter(|_|batch["home_batch"].is_i64()),
                            batch["home_batch"].as_i64(),quality["recent_replies"].as_i64(),quality["recent_days"].as_i64(),
                            quality["replies"].as_i64(),quality["sampled"].as_i64()])?;
                    result["quality"]=quality.clone();
                    result["home_batch"]=batch["home_batch"].clone();
                }
                queued.push(result);
            }
            report["follow_mode"]=json!("automatic_uid_policy");
            report["quality_order"]=json!(["recent_replies","recent_days","reply_ratio"]);
            if let Some((_, batch))=browser_batch.as_ref(){
                report["discovery_parameter_version"]=batch["parameter_version"].clone();
                report["home_batch"]=batch["home_batch"].clone();
                if let (Some(run),Some(number),Some(sample))=(batch["parent_run"].as_i64(),
                    batch["home_batch"].as_i64(),batch["source_sample"].as_i64()){
                    c.execute("UPDATE growth_chrome_home SET receipt=json_insert(receipt,'$.consumed_source_ids[#]',?4)
                        WHERE day=?1 AND task_run=?2 AND json_extract(receipt,'$.batch')=?3
                        AND EXISTS(SELECT 1 FROM json_each(receipt,'$.source_ids') WHERE value=?4)
                        AND NOT EXISTS(SELECT 1 FROM json_each(receipt,'$.consumed_source_ids') WHERE value=?4)",
                        params![date,run,number,sample])?;
                }
            }
            report["automatic_follow_queue"]=json!(queued);
            let revision=prior.as_ref().map_or(revision,|(rev,_)|*rev);
            c.execute("UPDATE relationship_rounds SET body=?5 WHERE day=?1 AND kind=?2 AND due=?3 AND snapshot_rev=?4",
                params![date,kind,plan,revision,report.to_string()])?;
        }
        return Ok(report);
    }
    let previous = |c: &Connection| -> Result<Option<Value>> {
        let note: Option<String> = c
            .query_row(
                "SELECT body FROM relationship_rounds WHERE day=?1 AND kind=?2
                AND state NOT IN ('awaiting_material','account_held')
                AND (?2 <> 'follow_candidate' OR snapshot_rev=?3)
                ORDER BY due DESC,snapshot_rev DESC LIMIT 1",
                params![day.to_string(), kind, revision],
                |r| r.get(0),
            )
            .optional()?;
        note.map(|raw| -> Result<Value> {
            let mut v: Value = serde_json::from_str(&raw)?;
            v["prior_slot"] = json!(true);
            Ok(v)
        })
        .transpose()
    };
    if let Some(note) = previous(c)? {
        return Ok(note);
    }
    run(c, reader, &Slot { day, kind, due }, now,include_legacy,true)?;
    Ok(c.query_row(
        "SELECT body FROM relationship_rounds WHERE day=?1 AND kind=?2 AND due=?3
         AND snapshot_rev=CASE WHEN ?2='follow_candidate' THEN ?4 ELSE 0 END",
        params![day.to_string(), kind, due.to_rfc3339(), revision],
        |r| r.get::<_, String>(0),
    )
    .map(|raw| serde_json::from_str(&raw))??)
}

pub(crate) fn tick(db: &Path, reader: &Path, config: &Clock) -> Result<()> {
    let now = Utc::now();
    let slots = config.slots(now)?;
    if slots.is_empty() {
        return Ok(());
    }
    for s in slots {
        let needed={
            let reader=crate::connection_read(db)?;
            needs_run(&reader,&s)?
        };
        if !needed{continue;}
        let _slot_role=crate::pool::enter_http_write_role(format!("clock:relationship-schedule:{}",s.kind));
        let mut c = crate::connection(db)?;
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        run(&tx, reader, &s, now,false,false)?;
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relationship_rounds_use_original_beijing_windows() {
        let config = Clock {
            from: NaiveDate::from_ymd_opt(2026, 11, 29).unwrap(),
            test_at: None,
        };
        let at = |s| DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc);
        assert!(config
            .slots(at("2026-11-28T23:59:59+08:00"))
            .unwrap()
            .is_empty());
        let midnight = config.slots(at("2026-11-29T00:00:00+08:00")).unwrap();
        assert_eq!(midnight.len(), 1);
        assert_eq!(midnight[0].kind, "unfollow_review");
        assert_eq!(midnight[0].day.to_string(), "2026-11-28");
        let morning = config.slots(at("2026-11-29T09:30:00+08:00")).unwrap();
        assert_eq!(morning.len(), 2);
        assert_eq!(morning[1].kind, "follow_candidate");
        assert_eq!(morning[1].day.to_string(), "2026-11-29");
    }
}
