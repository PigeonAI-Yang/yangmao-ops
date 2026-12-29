use super::{save, write_stage, QUEUE};
use crate::{invalid, ApiResult, App};
use axum::{extract::State, http::{HeaderMap, StatusCode}, Json};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::Digest;
use std::{collections::BTreeSet, fs, path::Path, sync::{Arc,Mutex}};

// 论坛/Reddit 受管 Chrome 只读采集车道。服务端拥有授权、授单、串行与结算；
// 扩展只按单张指令打开页面、读 DOM、交回原件。任何平台写操作都不存在。
pub(crate) const LANE:&str="forum-reddit-intake";
static FINISH_WRITE_LOCK:Mutex<()>=Mutex::new(());
const BROWSER_LANE:&str="forum";
const TASK_ACCOUNT:&str="@ymtuanlive";

fn no(m:&str)->crate::ApiError{invalid(StatusCode::CONFLICT,m)}
fn is_lane_source(kind:&str)->bool{matches!(kind,"forum"|"reddit")}
fn sources()->impl Iterator<Item=&'static super::Source>{QUEUE.iter().filter(|s|is_lane_source(s.1))}
fn source(id:&str)->Option<&'static super::Source>{sources().find(|s|s.0==id)}
fn ordinal(id:&str)->Option<usize>{QUEUE.iter().position(|s|s.0==id)}

pub(crate) const OWNERSHIP_TASK:&str="morning_forum_w2";

fn ownership_due(day:&str)->anyhow::Result<chrono::DateTime<chrono::FixedOffset>>{
    Ok(chrono::DateTime::parse_from_rfc3339(&format!("{day}T07:30:00+08:00"))?)
}

fn managed_source_ids()->Vec<&'static str>{
    sources().map(|s|s.0).collect()
}

fn validate_managed_source_ids(value:&Value)->anyhow::Result<()>{
    let ids=value.as_array().ok_or_else(||anyhow::anyhow!("持续归属缺来源编号"))?;
    let supplied=ids.iter().map(|id|id.as_str().ok_or_else(||anyhow::anyhow!("持续归属来源编号无效"))).collect::<anyhow::Result<BTreeSet<_>>>()?;
    let wanted=managed_source_ids().into_iter().collect::<BTreeSet<_>>();
    anyhow::ensure!(!ids.is_empty()&&supplied.len()==ids.len()&&supplied.iter().all(|id|wanted.contains(id)),
        "论坛/Reddit 持续归属来源必须属于受管车道且不重复");
    Ok(())
}

// 与 W1 一样，持续归属是版本化、提前生效的执行权记录；单日签署原件仍优先。
pub(crate) fn ownership_decision(c:&Connection,day:&str)->anyhow::Result<Option<Value>>{
    let row=c.query_row("SELECT body FROM task_config_events WHERE task=?1
        AND json_extract(body,'$.forum_w2.effective_day')<=?2
        ORDER BY json_extract(body,'$.forum_w2.effective_day') DESC,version DESC LIMIT 1",
        params![OWNERSHIP_TASK,day],|r|r.get::<_,String>(0)).optional()?;
    row.map(|raw|->anyhow::Result<Value>{
        let doc:Value=serde_json::from_str(&raw)?;
        let mut decision=doc["forum_w2"].clone();
        validate_managed_source_ids(&decision["source_ids"])?;
        anyhow::ensure!(matches!(decision["owner"].as_str(),Some("workbench"|"legacy")) &&
            decision["enabled"].is_boolean()&&decision["version"].as_i64().is_some_and(|v|v>0) &&
            decision["confirmed_handoff"]==true&&
            decision["actor"].as_str().is_some_and(|s|!s.trim().is_empty()) &&
            decision["saved_at"].as_str().and_then(|at|chrono::DateTime::parse_from_rfc3339(at).ok())
                .zip(decision["effective_day"].as_str().and_then(|d|ownership_due(d).ok()))
                .is_some_and(|(saved,due)|saved<due&&saved<=chrono::Utc::now()),
            "论坛/Reddit 持续归属记录不完整");
        decision["sha256"]=format!("{:x}",sha2::Sha256::digest(raw.as_bytes())).into();
        Ok(decision)
    }).transpose()
}

pub(crate) fn latest_ownership(c:&Connection)->anyhow::Result<Option<Value>>{
    let raw=c.query_row("SELECT body FROM task_config_events WHERE task=?1 ORDER BY version DESC LIMIT 1",
        [OWNERSHIP_TASK],|r|r.get::<_,String>(0)).optional()?;
    raw.map(|s|->anyhow::Result<Value>{let doc:Value=serde_json::from_str(&s)?;Ok(doc["forum_w2"].clone())}).transpose()
}

pub(crate) fn continuous_authority(c:&Connection,day:&str)->anyhow::Result<Option<(String,Value)>>{
    let Some(plan)=ownership_decision(c,day)?.filter(|v|v["owner"]=="workbench"&&v["enabled"]==true) else{return Ok(None);};
    let doc=json!({"date":day,"workflow":"information-morning","previous_owner":"legacy-intake",
        "next_owner":"yangmao-ops","role":"采集","legacy_stopped_for_sources":true,"no_requests_in_flight":true,
        "released_by":plan["actor"],"released_at":plan["saved_at"],"source_ids":plan["source_ids"],
        "authority_kind":"continuous","config_version":plan["version"],"effective_day":plan["effective_day"]});
    Ok(Some((plan["sha256"].as_str().unwrap_or_default().to_owned(),doc)))
}

pub(crate) fn save_ownership(c:&Connection,raw_day:&str,actor:&str,reason:&str,expect:i64,
    owner:&str,confirmed:bool,can_run:bool)->anyhow::Result<()>{
    let day=chrono::NaiveDate::parse_from_str(raw_day,"%Y-%m-%d")?;
    anyhow::ensure!(day.to_string()==raw_day,"填写标准业务日期 YYYY-MM-DD");
    let now=chrono::Utc::now();
    let planned=ownership_due(raw_day)?;
    anyhow::ensure!(planned>now,"只能从尚未开始的 07:30 班生效；本班和历史留在原账");
    anyhow::ensure!(!actor.trim().is_empty()&&actor.chars().count()<=80&&!reason.trim().is_empty()&&reason.chars().count()<=500,
        "请填写责任人和变更原因");
    anyhow::ensure!(confirmed,"交接或交还前须确认唯一执行者，且旧边或新边无未决请求要在本班接手");
    let old=latest_ownership(c)?;
    let old_version=old.as_ref().and_then(|v|v["version"].as_i64()).unwrap_or(0);
    anyhow::ensure!(old_version==expect,"归属配置已更新，请刷新后重填");
    let previously_scheduled=old.as_ref().and_then(|v|v["effective_day"].as_str()).unwrap_or("");
    anyhow::ensure!(raw_day>=previously_scheduled,"已有更晚的生效安排；可在该生效日修订，不能在其前插入一条会被覆盖的安排");
    let (enabled,source)=match owner {
        "workbench"=>{
            anyhow::ensure!(can_run,"此实例未启论坛/W2 执行器，不可登记为自动运行");
            (true,"transfer_to_workbench")
        },
        "legacy"=>(false,"return_to_legacy"),
        _=>anyhow::bail!("执行者必须为 workbench 或 legacy"),
    };
    let handled:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM native_round_source_grants WHERE day=?1
        UNION ALL SELECT 1 FROM forum_reddit_intake_jobs WHERE day=?1)",
        [raw_day],|r|r.get(0))?;
    anyhow::ensure!(!handled,"拟生效班次已有领取、交接或未决；不得换人再跑");
    let version=old_version.checked_add(1).ok_or_else(||anyhow::anyhow!("论坛/W2 配置版本超出可用范围"))?;
    let saved=now.with_timezone(planned.offset()).to_rfc3339();
    let source_ids=managed_source_ids();
    let next=json!({"owner":owner,"enabled":enabled,"version":version,"effective_day":raw_day,
        "actor":actor.trim(),"reason":reason.trim(),"saved_at":saved,"confirmed_handoff":confirmed,
        "source_ids":source_ids});
    let current=json!({"enabled":enabled,"at":"07:30","weekday":null,"version":version,"effective_at":planned.to_rfc3339()});
    let previous=old.as_ref().map_or_else(||json!({"enabled":false,"at":"07:30","weekday":null,"version":0,"effective_at":""}),|v|
        json!({"enabled":v["enabled"],"at":"07:30","weekday":null,"version":v["version"],
            "effective_at":v["effective_day"].as_str().and_then(|d|ownership_due(d).ok()).map(|d|d.to_rfc3339())}));
    c.execute("INSERT INTO task_configs VALUES(?1,?2,'07:30',NULL,?3,?4)
        ON CONFLICT(task) DO UPDATE SET enabled=excluded.enabled,version=excluded.version,effective_at=excluded.effective_at",
        params![OWNERSHIP_TASK,enabled,version,planned.to_rfc3339()])?;
    c.execute("INSERT INTO task_config_events VALUES(?1,?2,?3,?4)",params![OWNERSHIP_TASK,version,saved,
        json!({"source":source,"owner":"采集","timezone":"Asia/Shanghai","forum_w2":next,"previous_forum_w2":old,
            "previous":previous,"current":current}).to_string()])?;
    Ok(())
}

fn url_host(url:&str)->&str{url.strip_prefix("https://").and_then(|rest|rest.split('/').next()).unwrap_or("")}

pub(crate) fn schema(c:&Connection)->anyhow::Result<()>{
    c.execute_batch("CREATE TABLE IF NOT EXISTS forum_reddit_intake_jobs(
      id INTEGER PRIMARY KEY,day TEXT NOT NULL,source TEXT NOT NULL,kind TEXT NOT NULL,actor TEXT NOT NULL,
      package TEXT NOT NULL,state TEXT NOT NULL,granted_at TEXT NOT NULL,due_at TEXT NOT NULL,
      deadline TEXT NOT NULL,claimed_at TEXT,lease TEXT,receipt TEXT,file_name TEXT,finished_at TEXT,
      handover TEXT,browser_engine TEXT,browser_instance_id TEXT,browser_profile_id TEXT,browser_config_version INTEGER,
      UNIQUE(day,source));
      CREATE TABLE IF NOT EXISTS forum_reddit_intake_events(
      id INTEGER PRIMARY KEY,job_id INTEGER,at TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL);")?;
    Ok(())
}

fn event(c:&Connection,job:Option<i64>,kind:&str,body:&Value)->anyhow::Result<()>{
    c.execute("INSERT INTO forum_reddit_intake_events(job_id,at,kind,body) VALUES(?1,?2,?3,?4)",
        params![job,chrono::Utc::now().to_rfc3339(),kind,body.to_string()])?;
    Ok(())
}

pub(crate) fn settle_expired(c:&Connection,at:&str)->anyhow::Result<()>{
    let mut q=c.prepare("SELECT id FROM forum_reddit_intake_jobs
        WHERE state IN ('queued','claimed','capturing') AND julianday(deadline)<=julianday(?1)")?;
    let ids=q.query_map([at],|r|r.get::<_,i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids{
        if c.execute("UPDATE forum_reddit_intake_jobs SET state='undelivered',finished_at=?2,receipt=?3
            WHERE id=?1 AND state IN ('queued','claimed','capturing')",
            params![id,at,json!({"outcome":"undelivered","reason":"deadline_expired","settled_at":at}).to_string()])?==1{
            let row:Option<(String,String)>=c.query_row("SELECT day,source FROM forum_reddit_intake_jobs WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
            if let Some((day,source))=row{
                c.execute("UPDATE native_round_stages SET state='not_read',
                    body=json_set(body,'$.state','not_read','$.reason','managed_chrome_delivery_missing','$.finished_at',?3)
                    WHERE day=?1 AND source=?2 AND state IN ('in_flight','receiving')",
                    params![day,source,at])?;
            }
            event(c,Some(id),"deadline_expired",&json!({"at":at}))?;
        }
    }
    Ok(())
}

fn packet(day:&str,s:&super::Source,settings:&crate::task_parameters::ForumW2,auth:&str)->Value{
    let end=format!("{day}T07:30:00+08:00");
    let start=chrono::DateTime::parse_from_rfc3339(&end).ok()
        .map(|t|t-chrono::Duration::hours(24))
        .map(|t|t.to_rfc3339()).unwrap_or_else(||end.clone());
    json!({"source_id":s.0,"kind":s.1,"url":s.2,"account":TASK_ACCOUNT,"readonly":true,
        "window":{"date":day,"start":start,"end":end},
        "authorization_sha256":auth,
        "collect":{
            "request_interval_seconds":settings.request_interval_seconds,
            "reddit_topic_limit":settings.reddit_topic_limit,
            "forum_page_limit":settings.forum_page_limit,
            "forum_topic_limit":settings.forum_topic_limit,
            "time_budget_seconds":3600
        }})
}

pub(crate) fn grant_released(c:&Connection,day:&str,source_id:&str,actor:&str,at:&str,auth:&str,
    settings:&crate::task_parameters::ForumW2)->anyhow::Result<Value>{
    let s=source(source_id).ok_or_else(||anyhow::anyhow!("来源不在论坛/Reddit 受管车道"))?;
    let snap=crate::browser_routing::browser_snapshot(c,BROWSER_LANE)?;
    anyhow::ensure!(snap["engine"]=="chrome"&&snap["managed_by"]=="yangmao-ops",
        "论坛/Reddit 车道只接受管 Chrome；未借用其他浏览器");
    let due=at.to_owned();
    let deadline=(chrono::DateTime::parse_from_rfc3339(at)?.with_timezone(&chrono::Utc)+chrono::Duration::hours(24)).to_rfc3339();
    let body=packet(day,s,settings,auth);
    let handover=json!({"specified_by":actor,"at":at,"authorization_sha256":auth,"execution":"managed_chrome_extension"});
    let inserted=c.execute("INSERT OR IGNORE INTO forum_reddit_intake_jobs(day,source,kind,actor,package,state,granted_at,due_at,deadline,handover,browser_engine,browser_instance_id,browser_profile_id,browser_config_version)
        VALUES(?1,?2,?3,?4,?5,'queued',?6,?7,?8,?9,?10,?11,?12,?13)",
        params![day,s.0,s.1,actor,body.to_string(),at,due,deadline,handover.to_string(),
            snap["engine"].as_str(),snap["instance_id"].as_str(),snap["profile_id"].as_str(),snap["config_version"].as_i64()])?;
    let (id,state):(i64,String)=c.query_row("SELECT id,state FROM forum_reddit_intake_jobs WHERE day=?1 AND source=?2",params![day,s.0],|r|Ok((r.get(0)?,r.get(1)?)))?;
    if inserted==0{
        anyhow::ensure!(state=="failed"&&actor!="workbench-native",
            "当日该来源已有采集单，状态 {state}；未重复授单");
        let changed=c.execute("UPDATE forum_reddit_intake_jobs SET actor=?2,package=?3,state='queued',granted_at=?4,due_at=?5,deadline=?6,
            claimed_at=NULL,lease=NULL,receipt=NULL,file_name=NULL,finished_at=NULL,handover=?7,
            browser_engine=?8,browser_instance_id=?9,browser_profile_id=?10,browser_config_version=?11
            WHERE id=?1 AND state='failed'",
            params![id,actor,body.to_string(),at,due,deadline,handover.to_string(),
                snap["engine"].as_str(),snap["instance_id"].as_str(),snap["profile_id"].as_str(),snap["config_version"].as_i64()])?;
        anyhow::ensure!(changed==1,"当日该来源采集单状态已变化；未重复授单");
        event(c,Some(id),"requeued",&json!({"actor":actor,"at":at}))?;
    }
    Ok(json!({"job_id":id,"source":s.0,"state":"queued","due_at":due,"deadline":deadline,
        "browser":{"engine":snap["engine"],"instance_id":snap["instance_id"],"profile_id":snap["profile_id"],"config_version":snap["config_version"]}}))
}

fn capture_listing_window_proven(capture:&Value)->Option<bool> {
    let start=chrono::DateTime::parse_from_rfc3339(capture["window"]["start"].as_str()?).ok()?.timestamp_millis();
    let mut last=None;
    for page in capture["pages"].as_array()? {
        if page["page_kind"]!="listing"{continue}
        for item in page["items"].as_array().into_iter().flatten() {
            if let Some(at)=item["active_at"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok()) {
                last=Some(at.timestamp_millis());
            }
        }
    }
    Some(last.is_some_and(|at|at<=start))
}

fn capture_reddit_window_unreached(capture:&Value)->bool{
    let Some(end_raw)=capture["window"]["end"].as_str() else{return false};
    let Ok(end)=chrono::DateTime::parse_from_rfc3339(end_raw) else{return false};
    let end_ms=end.timestamp_millis();
    let mut seen=false;
    let Some(pages)=capture["pages"].as_array() else{return false};
    for page in pages{
        if page["page_kind"]!="listing"{continue}
        for item in page["posts"].as_array().into_iter().flatten(){
            let Some(at_raw)=item["active_at"].as_str() else{return false};
            let Ok(at)=chrono::DateTime::parse_from_rfc3339(at_raw) else{return false};
            if at.timestamp_millis()<=end_ms{return false}
            seen=true;
        }
    }
    seen
}

fn repair_received(c:&Connection,day:&str,source_id:&str,actor:&str,at:&str,reason:&str,
    settings:&crate::task_parameters::ForumW2)->anyhow::Result<Value>{
    anyhow::ensure!(reason.chars().count()>=8,"修复重采需要说明原回执缺陷");
    let s=source(source_id).ok_or_else(||anyhow::anyhow!("来源不在论坛/Reddit 受管车道"))?;
    anyhow::ensure!(s.1=="forum"||s.1=="reddit","覆盖证据修复只适用于论坛/Reddit 来源");
    let snap=crate::browser_routing::browser_snapshot(c,BROWSER_LANE)?;
    anyhow::ensure!(snap["engine"]=="chrome"&&snap["managed_by"]=="yangmao-ops",
        "论坛/Reddit 车道只接受管 Chrome；未借用其他浏览器");
    let (id,state,package_raw,receipt_raw):(i64,String,String,String)=c.query_row(
        "SELECT id,state,package,receipt FROM forum_reddit_intake_jobs WHERE day=?1 AND source=?2",
        params![day,s.0],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get::<_,Option<String>>(3)?.unwrap_or_default())))
        .optional()?.ok_or_else(||anyhow::anyhow!("当日该来源没有采集单"))?;
    anyhow::ensure!(state=="received","只有已形成捕获回执但覆盖证据矛盾的单可以修复重采；当前状态 {state}");
    let receipt:Value=serde_json::from_str(&receipt_raw)?;
    anyhow::ensure!(receipt["outcome"]=="capture","只有 capture 回执可以修复重采");
    let raw_id=receipt["raw"].as_str().ok_or_else(||anyhow::anyhow!("原回执缺原件摘要"))?;
    let raw:Vec<u8>=c.query_row("SELECT body FROM native_round_materials WHERE day=?1 AND source=?2 AND id=?3",
        params![day,s.0,raw_id],|r|r.get(0))?;
    let capture:Value=serde_json::from_slice(&raw)?;
    match s.1{
        "forum"=>{
            anyhow::ensure!(capture["coverage"]["window_proven"]==true,"原回执未声称窗口已证毕；不按此缺陷重采");
            anyhow::ensure!(capture_listing_window_proven(&capture)==Some(false),
                "按列表顺序复核最后一条带时间帖子仍已越过窗口起点；未发现可修复的误证毕");
        },
        "reddit"=>{
            anyhow::ensure!(capture["coverage"]["window_proven"]==false,"Reddit 原回执已声称窗口证毕；不按未达窗口缺陷重采");
            anyhow::ensure!(capture_reddit_window_unreached(&capture),
                "Reddit 列表已覆盖窗口内或窗口前证据；真实部分覆盖不能用修复洗成重采");
        },
        _=>return Err(anyhow::anyhow!("覆盖证据修复只适用于论坛/Reddit 来源")),
    }
    let old_packet:Value=serde_json::from_str(&package_raw)?;
    let auth=old_packet["authorization_sha256"].as_str().unwrap_or("manual-managed-chrome-grant");
    let body=packet(day,s,settings,auth);
    let due=at.to_owned();
    let deadline=(chrono::DateTime::parse_from_rfc3339(at)?.with_timezone(&chrono::Utc)+chrono::Duration::hours(24)).to_rfc3339();
    let handover=json!({"specified_by":actor,"at":at,"authorization_sha256":auth,"execution":"managed_chrome_extension",
        "repair_of_raw":raw_id,"repair_reason":reason});
    let changed=c.execute("UPDATE forum_reddit_intake_jobs SET actor=?2,package=?3,state='queued',granted_at=?4,due_at=?5,deadline=?6,
        claimed_at=NULL,lease=NULL,receipt=NULL,file_name=NULL,finished_at=NULL,handover=?7,
        browser_engine=?8,browser_instance_id=?9,browser_profile_id=?10,browser_config_version=?11
        WHERE id=?1 AND state='received'",
        params![id,actor,body.to_string(),at,due,deadline,handover.to_string(),
            snap["engine"].as_str(),snap["instance_id"].as_str(),snap["profile_id"].as_str(),snap["config_version"].as_i64()])?;
    anyhow::ensure!(changed==1,"当日该来源采集单状态已变化；未重复修复");
    event(c,Some(id),"repair_requeued",&json!({"actor":actor,"at":at,"reason":reason,"prior_raw":raw_id}))?;
    let ord=ordinal(s.0).ok_or_else(||anyhow::anyhow!("采集单不在晨班队列"))?;
    write_stage(c,day,ord,s,"in_flight",&json!({"state":"in_flight","mode":"managed_chrome",
        "authorization_sha256":auth,"source_id":s.0,"managed_chrome_job":id,
        "browser":{"engine":snap["engine"],"instance_id":snap["instance_id"],"profile_id":snap["profile_id"],"config_version":snap["config_version"]},
        "started_at":at,"repair_of_raw":raw_id,"repair_reason":reason,
        "detail":"原捕获的窗口证毕与列表顺序矛盾；已按审计修复重新排队"}))?;
    Ok(json!({"job_id":id,"source":s.0,"state":"queued","repaired":true,"prior_raw":raw_id,
        "due_at":due,"deadline":deadline,
        "browser":{"engine":snap["engine"],"instance_id":snap["instance_id"],"profile_id":snap["profile_id"],"config_version":snap["config_version"]}}))
}

fn browser_unchanged(c:&Connection,id:i64,snap:&Value)->anyhow::Result<bool>{
    let row:Option<(Option<String>,Option<String>,Option<i64>)>=c.query_row(
        "SELECT browser_engine,browser_instance_id,browser_config_version FROM forum_reddit_intake_jobs WHERE id=?1",
        [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    Ok(matches!(row,Some((Some(engine),Some(instance),Some(version)))
        if engine==snap["engine"]&&instance==snap["instance_id"]&&version==snap["config_version"]))
}

fn next_id(c:&Connection,at:&str)->anyhow::Result<Option<i64>>{
    let busy:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM forum_reddit_intake_jobs
        WHERE state IN ('claimed','capturing') AND julianday(deadline)>julianday(?1))",[at],|r|r.get(0))?;
    if busy{return Ok(None)}
    Ok(c.query_row("SELECT id FROM forum_reddit_intake_jobs WHERE state='queued'
        AND julianday(due_at)<=julianday(?1) AND julianday(deadline)>julianday(?1)
        ORDER BY due_at,id LIMIT 1",[at],|r|r.get(0)).optional()?)
}

fn atomic_write(path:&Path,bytes:&[u8])->anyhow::Result<()>{
    if let Some(parent)=path.parent(){fs::create_dir_all(parent)?;}
    fs::write(path,bytes)?;
    Ok(())
}

fn legacy_topic_id(url:&str)->Value{
    if let Some(rest)=url.strip_prefix("https://www.v2ex.com/t/"){
        let id=rest.split(['?','#','/']).next().unwrap_or("");
        if !id.is_empty()&&id.bytes().all(|b|b.is_ascii_digit()){return json!(id);}
    }
    if let Some(rest)=url.strip_prefix("https://linux.do/t/"){
        if let Some(id)=rest.split('/').find(|part|!part.is_empty()&&part.bytes().all(|b|b.is_ascii_digit())){
            return json!(id);
        }
    }
    Value::Null
}

fn legacy_list_item(item:&Value)->Value{
    json!({"title":item["title"],"permalink":item["url"],"pinned":item["pinned"].as_bool().unwrap_or(false),
        "activity_text":item["active_text"],"activity_tooltip":item["active_at"],
        "displayed_replies":item["reported_replies"].as_i64().map(|n|n.to_string()),
        "displayed_views":item["reported_views"].as_i64().map(|n|n.to_string()),
        "author":item["author"]})
}

fn legacy_reply(reply:&Value)->Value{
    json!({"id":reply["id"],"author":reply["author"],
        "posted_at_displayed":reply["posted_at_displayed"].as_str().or_else(||reply["active_at"].as_str()),
        "text":reply["body"],"links":reply["links"].as_array().cloned().unwrap_or_default(),
        "displayed_likes":reply["displayed_likes"]})
}

// first-pass/morning/<source>/forum-page-*.json 是既有素材池合同，不是新格式。
// 这里把扩展结构化页面投影回该合同；受管 Chrome 身份只改 client/profile/auth_mode，
// 不改字段语义。原始完整 capture 另存摘要和 native_round_materials，双方都能追。
fn legacy_forum_page(capture:&Value,page:&Value,index:usize)->Value{
    let kind=if page["page_kind"]=="listing"{"list"}else{"topic"};
    let mut out=json!({"client":"managed Chrome browser extension","profile":"ym-managed","cdp":Value::Null,
        "beijing_round_date":capture["window"]["date"],"auth_mode":"managed Chrome shared cookie jar; sign-in state not collected",
        "managed_by":"yangmao-ops","browser_target_id":page["document_id"],
        "requested_url":capture["initial_url"],"first_pass_window":{"start":capture["window"]["start"],"end":capture["window"]["end"]},
        "page_index":index+1,"kind":kind,"final_url":page["final_url"].as_str().or_else(||page["url"].as_str()),
        "http_status":page["http_status"].as_i64().unwrap_or(200),"outcome":"read","observed_at":page["observed_at"]});
    if kind=="list"{
        out["topics"]=json!(page["items"].as_array().cloned().unwrap_or_default().iter().map(legacy_list_item).collect::<Vec<_>>());
        out["next_visible_url"]=page["next_url"].clone();
        out["visible_listing_end"]=json!(capture["coverage"]["window_proven"].as_bool().unwrap_or(false));
        out["scroll_visible_url"]=Value::Null;
    }else{
        let url=page["url"].as_str().unwrap_or("");
        out["topic_id"]=legacy_topic_id(url);
        out["title"]=page["topic"]["title"].clone();
        out["author"]=page["topic"]["author"].clone();
        out["posted_at_displayed"]=page["topic"]["active_at"].clone();
        out["body"]=page["body"].clone();
        out["links"]=json!(page["links"].as_array().cloned().unwrap_or_default());
        out["media"]=json!(page["media"].as_array().cloned().unwrap_or_default());
        out["displayed_header"]=Value::Null;
        out["displayed_reply_summary"]=Value::Null;
        out["replies"]=json!(page["replies"].as_array().cloned().unwrap_or_default().iter().map(legacy_reply).collect::<Vec<_>>());
    }
    out
}

fn write_forum_files(root:&Path,source:&str,capture:&Value)->anyhow::Result<Vec<String>>{
    let mut out=Vec::new();
    let dir=root.join(source);
    if let Some(pages)=capture["pages"].as_array(){
        for (idx,page) in pages.iter().enumerate(){
            let legacy=legacy_forum_page(capture,page,idx);
            let bytes=serde_json::to_vec_pretty(&legacy)?;
            let sha=format!("{:x}",sha2::Sha256::digest(&bytes));
            let stamp=chrono::DateTime::parse_from_rfc3339(page["observed_at"].as_str().unwrap_or_default())
                .map(|t|t.timestamp_millis()).unwrap_or_else(|_|chrono::Utc::now().timestamp_millis());
            let name=format!("forum-page-{stamp}-{}.json",&sha[..6]);
            atomic_write(&dir.join(&name),&bytes)?;
            out.push(format!("first-pass/morning/{source}/{name}"));
        }
    }
    let summary=serde_json::to_vec_pretty(capture)?;
    let name=format!("{source}-managed-summary.json");
    atomic_write(&dir.join(&name),&summary)?;
    out.push(format!("first-pass/morning/{source}/{name}"));
    Ok(out)
}

fn legacy_reddit_post(post:&Value)->Value{
    let permalink=post["url"].as_str().and_then(|url|url.strip_prefix("https://www.reddit.com")).unwrap_or(post["url"].as_str().unwrap_or(""));
    json!({"permalink":permalink,"author":post["author"],"title":post["title"],
        "posted_at":post["active_at"],"score_attribute":post["score"].as_i64().map(|n|n.to_string()),
        "comments_attribute":post["reported_replies"].as_i64().map(|n|n.to_string()),
        "excerpt":post["excerpt"]})
}

fn legacy_reddit(capture:&Value)->Value{
    let listing=capture["pages"].as_array().and_then(|pages|pages.iter().find(|p|p["page_kind"]=="listing")).cloned().unwrap_or(Value::Null);
    json!({"community":capture["source_id"],"url":capture["initial_url"],"observed_at":capture["observed_at"],
        "http_status":listing["http_status"].as_i64().unwrap_or(200),"retry_after":Value::Null,"navigation_error":Value::Null,
        "final_url":listing["final_url"].as_str().or_else(||capture["final_url"].as_str()),
        "title":listing["title"],"account_menu_visible":false,
        "posts":capture["posts"].as_array().cloned().unwrap_or_default().iter().map(legacy_reddit_post).collect::<Vec<_>>(),
        "outcome":"read","attempt":1,"client":"managed Chrome browser extension","profile":"ym-managed","managed_by":"yangmao-ops"})
}

fn legacy_reddit_detail(capture:&Value,page:&Value)->Value{
    let post=&page["post"];
    let url=post["url"].as_str().or_else(||page["url"].as_str()).unwrap_or("");
    let permalink=url.strip_prefix("https://www.reddit.com").unwrap_or(url);
    let replies=page["replies"].as_array().cloned().unwrap_or_default();
    json!({"community":capture["source_id"],"url":url,"observed_at":page["observed_at"],
        "http_status":page["http_status"].as_i64().unwrap_or(200),"retry_after":Value::Null,"navigation_error":Value::Null,
        "final_url":page["final_url"].as_str().or_else(||page["url"].as_str()),"title":page["title"],"account_menu_visible":false,
        "posts":[{"permalink":permalink,"author":post["author"],"title":post["title"],"posted_at":post["active_at"],
            "links":page["links"].as_array().cloned().unwrap_or_default(),"media":page["media"].as_array().cloned().unwrap_or_default(),
            "score_attribute":post["score"].as_i64().map(|n|n.to_string()),
            "comments_attribute":post["reported_replies"].as_i64().map(|n|n.to_string()),
            "visible_buttons":[],"text_original":page["body"]}],
        "author_comments":replies.iter().map(|reply|json!({"author":reply["author"],"posted_at":reply["active_at"],"text":reply["body"]})).collect::<Vec<_>>(),
        "more_comments_visible":false,"outcome":"read","attempt":1,
        "client":"managed Chrome browser extension","profile":"ym-managed","managed_by":"yangmao-ops"})
}

fn write_reddit_files(round_root:&Path,morning_root:&Path,source:&str,capture:&Value)->anyhow::Result<Vec<String>>{
    let mut out=Vec::new();
    let bytes=serde_json::to_vec_pretty(capture)?;
    let single=format!("reddit-{source}-managed.json");
    atomic_write(&morning_root.join(&single),&bytes)?;
    out.push(format!("first-pass/morning/{single}"));
    // 兼容原晨采消费面：reddit-morning.json 固定在业务日根目录，四个板块按 community 合并。
    let aggregate=round_root.join("reddit-morning.json");
    let legacy=legacy_reddit(capture);
    let mut rows:Vec<Value>=match fs::read(&aggregate){
        Ok(raw)=>serde_json::from_slice(&raw).ok().and_then(|v:Value|v.as_array().cloned()).unwrap_or_default(),
        Err(_)=>Vec::new(),
    };
    rows.retain(|row|row["community"]!=source);
    rows.push(legacy);
    rows.sort_by_key(|row|row["community"].as_str().unwrap_or("").to_owned());
    atomic_write(&aggregate,&serde_json::to_vec_pretty(&Value::Array(rows))?)?;
    out.push("reddit-morning.json".into());

    let details_path=round_root.join("reddit-morning-details.json");
    let mut details:Vec<Value>=match fs::read(&details_path){
        Ok(raw)=>serde_json::from_slice(&raw).ok().and_then(|v:Value|v.as_array().cloned()).unwrap_or_default(),
        Err(_)=>Vec::new(),
    };
    details.retain(|row|row["community"]!=source);
    if let Some(pages)=capture["pages"].as_array(){
        for page in pages.iter().filter(|page|page["page_kind"]=="topic"&&page["post"]["url"].is_string()){
            details.push(legacy_reddit_detail(capture,page));
        }
    }
    details.sort_by_key(|row|row["url"].as_str().unwrap_or("").to_owned());
    atomic_write(&details_path,&serde_json::to_vec_pretty(&Value::Array(details))?)?;
    out.push("reddit-morning-details.json".into());
    Ok(out)
}

fn persist_capture(app:&App,day:&str,s:&super::Source,capture:&Value)->anyhow::Result<Vec<String>>{
    let docs=app.docs.canonicalize()?;
    let round_root=docs.join("runs").join(day);
    let root=round_root.join("first-pass/morning");
    anyhow::ensure!(root.starts_with(&docs),"晨采回执目录越界");
    if s.1=="forum"{write_forum_files(&root,s.0,capture)}else{write_reddit_files(&round_root,&root,s.0,capture)}
}

fn capture_valid(kind:&str,capture:&Value)->bool{
    capture["schema"]=="yangmao-forum-reddit-intake-v1"&&capture["readonly"]==true&&
        capture["source_kind"]==kind&&capture["final_url"].as_str().is_some_and(|u|u.starts_with("https://"))&&
        capture["observed_at"].as_str().is_some()
}

fn finish_state(outcome:&str,capture:&Value)->(&'static str,&'static str){
    match outcome{
        "capture"=>{
            let state=capture["coverage"]["state"].as_str().unwrap_or("partial");
            (match state{"sampled"|"local_evidence"=>"sampled",_=>"partial"},"received")
        },
        "stop"=>("access_stop","failed"),
        _=>("partial","failed"),
    }
}

fn summarize(day:&str,s:&super::Source,ordinal:usize,job:&Value,capture:&Value,outcome:&str,raw_id:&str,files:&[String],at:&str)->Value{
    let (stage,_)=finish_state(outcome,capture);
    json!({"state":stage,"mode":"managed_chrome","source_id":s.0,"ordinal":ordinal,
        "managed_chrome_job":job["id"],"authorization_sha256":capture["authorization_sha256"],
        "raw":[raw_id],"receipt":format!("/api/days/{day}/native-material/{raw_id}"),
        "files":files,"coverage":capture["coverage"],"listed":capture["coverage"]["listed"],
        "bodies":capture["coverage"]["bodies"],"new_request":true,"finished_at":at,
        "first_batch_count":1,"incremental_count":0})
}

pub(crate) async fn apply(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Json<Value>>{
    let action=v["action"].as_str().unwrap_or("");
    if matches!(action,"next"|"claim"|"finish"){
        crate::extension_jobs::host_or_paired(&app,&h)?;
    }else{
        crate::same_host(&app,&h)?;
    }
    let now=chrono::Utc::now();let at=now.to_rfc3339();

    // finish 的浏览器文件落盘发生在写事务外；数据库 Immediate 事务内不做阻塞 IO。
    // 同一进程内串行化 finish 准备，防止并发重放在已结案后先覆盖落盘原件、再拿到幂等响应。
    let _finish_guard=if action=="finish"{Some(FINISH_WRITE_LOCK.lock().unwrap_or_else(|e|e.into_inner()))}else{None};
    let mut prepared=None;
    if action=="finish"{
        let reader=crate::connection_read(&app.db)?;
        let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
        let lease=v["lease"].as_str().unwrap_or("");
        let row:Option<(String,String,String,Option<String>)>=reader.query_row(
            "SELECT day,source,state,lease FROM forum_reddit_intake_jobs WHERE id=?1",[id],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional().map_err(anyhow::Error::from)?;
        let Some((day,source_id,state,stored))=row else{return Err(no("采集单不存在"));};
        if stored.as_deref()!=Some(lease)||lease.len()!=32{return Err(no("采集单或租约不符"));}
        if state=="received"||state=="failed"{return Ok(Json(json!({"ok":true,"idempotent":true})));}
        if state!="claimed"&&state!="capturing"{return Err(no("采集单不在交回状态"));}
        if v["outcome"]=="capture"{
            let s=source(&source_id).ok_or_else(||no("采集单来源无效"))?;
            let capture=&v["capture"];
            if !capture_valid(s.1,capture)||capture["source_id"]!=s.0{return Err(no("原件形状或来源不符"));}
            let files=persist_capture(&app,&day,s,capture).map_err(|e|no(&format!("原件落盘失败:{e:#}")))?;
            prepared=Some((id,day,source_id,files));
        }else{prepared=Some((id,day,source_id,Vec::new()));}
    }

    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(anyhow::Error::from)?;
    let meter=crate::tx_meter::TxMeter::enter("forum_reddit_intake.apply");
    settle_expired(&tx,&at)?;
    let response=match action{
        "next"=>{
            let snap=crate::browser_routing::browser_snapshot(&tx,BROWSER_LANE).map_err(|e|no(&e.to_string()))?;
            if snap["engine"]!="chrome"||snap["managed_by"]!="yangmao-ops"{
                json!({"job":null,"browser_blocked":"选定的受管 Chrome 不可用；未借用其他浏览器"})
            }else if let Some(id)=next_id(&tx,&at)?{json!({"job":{"id":id}})}else{json!({"job":null})}
        },
        "claim"=>{
            crate::browser_routing::require_selected(&tx,BROWSER_LANE,&v["browser"]).map_err(|e|no(&e.to_string()))?;
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            let snap=crate::browser_routing::browser_snapshot(&tx,BROWSER_LANE).map_err(|e|no(&e.to_string()))?;
            if !browser_unchanged(&tx,id,&snap)?{return Err(no("浏览器配置或实例在授单后变化；原单停止，未借用其他浏览器"));}
            if next_id(&tx,&at)?!=Some(id){return Err(no("这张采集单尚未轮到他")); }
            let lease:String=tx.query_row("SELECT lower(hex(randomblob(16)))",[],|r|r.get(0)).map_err(anyhow::Error::from)?;
            let changed=tx.execute("UPDATE forum_reddit_intake_jobs SET state='claimed',claimed_at=?2,lease=?3
                WHERE id=?1 AND state='queued' AND julianday(deadline)>julianday(?2) AND julianday(due_at)<=julianday(?2)",
                params![id,at,lease]).map_err(anyhow::Error::from)?;
            if changed!=1{return Err(no("这张采集单不在可领取状态"));}
            let (package,deadline):(String,String)=tx.query_row("SELECT package,deadline FROM forum_reddit_intake_jobs WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(anyhow::Error::from)?;
            let packet:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
            event(&tx,Some(id),"claimed",&json!({"at":at}))?;
            json!({"job":{"id":id,"lease":lease,"packet":packet,"deadline":deadline}})
        },
        "finish"=>{
            let Some((id,day,source_id,files))=prepared else{return Err(no("缺交回准备"));};
            let s=source(&source_id).ok_or_else(||no("采集单来源无效"))?;
            let outcome=v["outcome"].as_str().unwrap_or("");
            if !matches!(outcome,"capture"|"stop"|"failed"){return Err(no("outcome 只接受 capture/stop/failed"));}
            crate::browser_routing::require_selected(&tx,BROWSER_LANE,&v["browser"]).map_err(|e|no(&e.to_string()))?;
            let snap=crate::browser_routing::browser_snapshot(&tx,BROWSER_LANE).map_err(|e|no(&e.to_string()))?;
            if !browser_unchanged(&tx,id,&snap)?{return Err(no("浏览器配置或实例在领取后变化；回执未落账"));}
            let row:Option<(String,String,String)>=tx.query_row("SELECT state,lease,package FROM forum_reddit_intake_jobs WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(anyhow::Error::from)?;
            let Some((state,stored,package))=row else{return Err(no("采集单不存在"));};
            if state=="received"||state=="failed"{
                tx.commit().map_err(anyhow::Error::from)?;meter.committed();
                return Ok(Json(json!({"ok":true,"idempotent":true})));
            }
            if stored!=v["lease"].as_str().unwrap_or("")||(state!="claimed"&&state!="capturing"){return Err(no("采集单或租约不符"));}
            let packet:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
            let capture=if outcome=="capture"{
                let mut body=v["capture"].clone();
                body["authorization_sha256"]=packet["authorization_sha256"].clone();
                body
            }else{
                let mut body=if capture_valid(s.1,&v["capture"])&&v["capture"]["source_id"]==s.0{
                    v["capture"].clone()
                }else{json!({"schema":"yangmao-forum-reddit-intake-v1","source_id":s.0,"source_kind":s.1,
                    "final_url":packet["url"],"observed_at":at,"readonly":true})};
                body["outcome"]=json!(outcome);
                body["reason"]=v["reason"].clone();
                body["detail"]=v["detail"].clone();
                body["authorization_sha256"]=packet["authorization_sha256"].clone();
                body
            };
            let raw=serde_json::to_vec(&capture).map_err(anyhow::Error::from)?;
            let raw_id=save(&tx,&day,s,"native",packet["url"].as_str().unwrap_or(s.2),&raw)?;
            // 请求台账按真实交回页面补记为 observed：服务端不在扩展浏览途中代发请求，
            // 但每一张已发生 URL 仍需在晨班同一审计表可查，绝不能留下无台账浏览。
            if let Some(pages)=capture["pages"].as_array(){
                for page in pages{
                    if let Some(url)=page["url"].as_str().filter(|u|u.starts_with("https://")){
                        let observed=page["observed_at"].as_str().unwrap_or(&at);
                        tx.execute("INSERT OR IGNORE INTO native_round_requests(day,source,url,state,at,raw)
                            VALUES(?1,?2,?3,'observed',?4,?5)",params![day,s.0,url,observed,raw_id])
                            .map_err(anyhow::Error::from)?;
                    }
                }
            }
            let host=packet["url"].as_str().unwrap_or(s.2).strip_prefix("https://")
                .and_then(|rest|rest.split('/').next()).unwrap_or("");
            if outcome=="stop"{
                tx.execute("INSERT INTO native_round_site_holds VALUES(?1,?2,?3)
                    ON CONFLICT(origin) DO UPDATE SET at=excluded.at,body=excluded.body",
                    params![host,at,capture.to_string()]).map_err(anyhow::Error::from)?;
                // 同平台队列不得继续敲门。已授未领的兄弟单立即以 access_stop 结算，
                // 复用同一份停点原件；它们没有发出任何新请求。
                for other in sources().filter(|other|other.0!=s.0&&url_host(other.2)==host){
                    let row:Option<(i64,String)>=tx.query_row("SELECT id,state FROM forum_reddit_intake_jobs
                        WHERE day=?1 AND source=?2",params![day,other.0],|r|Ok((r.get(0)?,r.get(1)?)))
                        .optional().map_err(anyhow::Error::from)?;
                    let Some((other_id,other_state))=row else{continue};
                    if other_state!="queued"{continue}
                    let other_raw_id=save(&tx,&day,other,"native",other.2,&raw)?;
                    let other_receipt=json!({"outcome":"platform_hold","reason":"managed_chrome_platform_hold",
                        "detail":"同平台访问停点已成立；本单未发新请求","finished_at":at,"raw":other_raw_id});
                    tx.execute("UPDATE forum_reddit_intake_jobs SET state='failed',finished_at=?2,receipt=?3
                        WHERE id=?1 AND state='queued'",params![other_id,at,other_receipt.to_string()])
                        .map_err(anyhow::Error::from)?;
                    if let Some(other_ord)=ordinal(other.0){
                        write_stage(&tx,&day,other_ord,other,"access_stop",&json!({"state":"access_stop","mode":"managed_chrome",
                            "source_id":other.0,"managed_chrome_job":other_id,"reason":"managed_chrome_platform_hold",
                            "detail":"同平台访问停点已成立；未发新请求","new_request":false,"raw":[other_raw_id],
                            "receipt":format!("/api/days/{day}/native-material/{other_raw_id}"),
                            "stop":capture["detail"]["stop_evidence"],"finished_at":at}))?;
                    }
                    event(&tx,Some(other_id),"platform_hold",&json!({"host":host,"evidence_job":id,"at":at}))?;
                }
            }else if outcome=="capture"{
                // 同源真实页面已经读回，平台停点即解除；否则一次 403 会把后续每天永久冻结。
                tx.execute("DELETE FROM native_round_site_holds WHERE origin=?1",[host])
                    .map_err(anyhow::Error::from)?;
            }
            let (stage_state,job_state)=finish_state(outcome,&capture);
            let receipt=json!({"outcome":outcome,"reason":v["reason"],"detail":v["detail"],"finished_at":at,
                "raw":raw_id,"files":files,"stop":capture["coverage"]["stop"],"coverage":capture["coverage"]});
            tx.execute("UPDATE forum_reddit_intake_jobs SET state=?2,finished_at=?3,receipt=?4,file_name=?5 WHERE id=?1",
                params![id,job_state,at,receipt.to_string(),files.first()]).map_err(anyhow::Error::from)?;
            let ord=ordinal(s.0).ok_or_else(||no("采集单不在晨班队列"))?;
            let mut stage=summarize(&day,s,ord,&json!({"id":id}),&capture,outcome,&raw_id,&files,&at);
            stage["state"]=stage_state.into();
            if outcome!="capture"{
                stage["reason"]=v["reason"].clone();
                stage["detail"]=v["detail"].clone();
                if outcome=="stop"{stage["stop"]=v["reason"].clone();}
            }
            write_stage(&tx,&day,ord,s,stage_state,&stage)?;
            event(&tx,Some(id),"finished",&json!({"outcome":outcome,"stage":stage_state,"raw":raw_id}))?;
            json!({"ok":true,"id":id,"receipt":receipt})
        },
        "set_ownership"=>{
            if !crate::daily_database(&app.db){return Err(crate::invalid(StatusCode::FORBIDDEN,"持续论坛/Reddit 归属只登记在正式工作台"));}
            let day=v["effective_day"].as_str().filter(|s|s.len()==10).ok_or_else(||no("缺生效业务日"))?;
            crate::valid_day(day)?;
            let owner=v["owner"].as_str().ok_or_else(||no("缺执行者"))?;
            let actor=v["actor"].as_str().unwrap_or("").trim();
            let reason=v["reason"].as_str().unwrap_or("").trim();
            let expected=v["expected_version"].as_i64().ok_or_else(||no("缺预期归属版本"))?;
            save_ownership(&tx,day,actor,reason,expected,owner,
                v["confirmed_handoff"].as_bool().unwrap_or(false),app.forum_w2_native)
                .map_err(|e|no(&format!("{e:#}")))?;
            json!({"ok":true,"ownership":{"current":ownership_decision(&tx,day)?,"latest":latest_ownership(&tx)?}})
        },
        "grant"=>{
            let day=v["day"].as_str().filter(|s|s.len()==10).ok_or_else(||no("缺业务日"))?;
            crate::valid_day(day)?;
            let actor=v["actor"].as_str().unwrap_or("").trim();
            if actor.is_empty(){return Err(no("授单需要办理人"));}
            let source_id=v["source"].as_str().ok_or_else(||no("缺来源"))?;
            crate::task_parameters::freeze_forum_w2(&tx,day).map_err(anyhow::Error::from)?;
            let (_,settings)=crate::task_parameters::for_day(&tx,day)?;
            let auth=v["authorization_sha256"].as_str().unwrap_or("manual-managed-chrome-grant");
            grant_released(&tx,day,source_id,actor,&at,auth,&settings).map_err(|e|no(&e.to_string()))?
        },
        "repair"=>{
            let day=v["day"].as_str().filter(|s|s.len()==10).ok_or_else(||no("缺业务日"))?;
            crate::valid_day(day)?;
            let actor=v["actor"].as_str().unwrap_or("").trim();
            if actor.is_empty(){return Err(no("修复重采需要办理人"));}
            let source_id=v["source"].as_str().ok_or_else(||no("缺来源"))?;
            let reason=v["reason"].as_str().unwrap_or("").trim();
            crate::task_parameters::freeze_forum_w2(&tx,day).map_err(anyhow::Error::from)?;
            let (_,settings)=crate::task_parameters::for_day(&tx,day)?;
            repair_received(&tx,day,source_id,actor,&at,reason,&settings).map_err(|e|no(&e.to_string()))?
        },
        "summary"=>{
            let day=v["day"].as_str().filter(|s|s.len()==10).unwrap_or("");
            crate::valid_day(day)?;
            let mut rows=Vec::new();
            for s in sources(){
                let row:Option<(i64,String,Option<String>,Option<String>,String,String)>=tx.query_row(
                    "SELECT id,state,claimed_at,finished_at,due_at,deadline FROM forum_reddit_intake_jobs WHERE day=?1 AND source=?2",
                    params![day,s.0],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).optional().map_err(anyhow::Error::from)?;
                rows.push(json!({"source":s.0,"kind":s.1,"url":s.2,"job":row.map(|(id,state,claimed,finished,due,deadline)|
                    json!({"id":id,"state":state,"claimed_at":claimed,"finished_at":finished,"due_at":due,"deadline":deadline}))}));
            }
            json!({"day":day,"lane":LANE,"sources":rows,
                "ownership":{"current":ownership_decision(&tx,day)?,"latest":latest_ownership(&tx)?,
                    "continuous_authority":continuous_authority(&tx,day)?.map(|(sha,doc)|
                        json!({"sha256":sha,"source_ids":doc["source_ids"],"config_version":doc["config_version"],
                            "effective_day":doc["effective_day"]}))}})
        },
        _=>return Err(no("未知动作")),
    };
    tx.commit().map_err(anyhow::Error::from)?;
    meter.committed();
    Ok(Json(response))
}

// 晨班原班在让出授权内把论坛/Reddit 来源交给受管 Chrome；HN/routine-search 仍走原有路径。
pub(crate) fn offer(c:&Connection,day:&str,source_id:&str,at:&str,auth:&str,
    settings:&crate::task_parameters::ForumW2)->anyhow::Result<Value>{
    grant_released(c,day,source_id,"workbench-native",at,auth,settings)
}

#[cfg(test)]
mod tests{
    use super::*;
    use axum::http::{header,HeaderMap,HeaderValue};
    use std::sync::Arc;

    static LOCK:std::sync::Mutex<()>=std::sync::Mutex::new(());
    const TOKEN:&str="forum-reddit-test-token";
    const DAY:&str="2026-12-28";

    fn headers(token:Option<&str>)->HeaderMap{
        let mut h=HeaderMap::new();
        h.insert(header::HOST,HeaderValue::from_static("127.0.0.1:8774"));
        h.insert(header::ORIGIN,HeaderValue::from_static("http://127.0.0.1:8774"));
        if let Some(token)=token{h.insert("x-ym-extension-pairing",HeaderValue::from_str(token).unwrap());}
        h
    }

    fn browser()->Value{json!({"engine":"chrome","instance_id":"managed-chrome","profile_id":"managed-chrome-profile"})}

    fn fixture()->Arc<App>{
        let unique=format!("ym-forum-reddit-test-{}-{}",std::process::id(),chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default());
        let dir=std::env::temp_dir().join(unique);
        fs::create_dir_all(dir.join("docs")).unwrap();
        let mut base=(*crate::finish_entry_tests::test_app()).clone();
        base.db=dir.join("ops.sqlite3");
        base.docs=dir.join("docs");
        base.forum_w2_native=true;
        let app=Arc::new(base);
        let at=chrono::Utc::now().to_rfc3339();
        let exe="isolated://chrome/managed-profile";
        let c=crate::connection(&app.db).unwrap();
        c.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,?1,?2)",params![TOKEN,at]).unwrap();
        c.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)",[&at]).unwrap();
        c.execute("INSERT INTO desktop_browser_identities VALUES('global','managed-chrome','managed-chrome-profile',?1,'yangmao-ops',?2)",params![exe,at]).unwrap();
        c.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','managed-chrome','managed-chrome-profile',?1)",[&at]).unwrap();
        c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,first_seen_at,last_seen_at,seen_count)
            VALUES('test-build',?1,'0','chrome-extension://test','managed-chrome','chrome','managed-chrome-profile',?1,?1,1)",[&at]).unwrap();
        app
    }

    async fn post(app:&Arc<App>,h:HeaderMap,body:Value)->ApiResult<Json<Value>>{
        apply(State(app.clone()),h,Json(body)).await
    }

    fn capture(source:&str,kind:&str)->Value{
        json!({"schema":"yangmao-forum-reddit-intake-v1","source_id":source,"source_kind":kind,
            "community":if kind=="reddit"{Value::String(source.into())}else{Value::Null},
            "initial_url":"https://linux.do/c/welfare/36","final_url":"https://linux.do/t/topic/123/1",
            "observed_at":chrono::Utc::now().to_rfc3339(),"readonly":true,
            "window":{"date":DAY,"start":"2026-12-27T07:30:00+08:00","end":"2026-12-28T07:30:00+08:00"},
            "pages":[
                {"page_kind":"listing","url":"https://linux.do/c/welfare/36","observed_at":chrono::Utc::now().to_rfc3339(),"items":[]},
                {"page_kind":"topic","url":"https://linux.do/t/topic/123/1","observed_at":chrono::Utc::now().to_rfc3339(),"body":"正文"}
            ],
            "items":[{"url":"https://linux.do/t/topic/123/1","title":"测试主题"}],
            "coverage":{"listed":1,"selected":1,"bodies":1,"pages":2,"window_proven":true,
                "missing_time_or_identity":0,"state":"sampled","reason":"window_oldest_item_before_start"}})
    }

    fn beijing_day(offset_days:i64)->String{
        (chrono::Utc::now()+chrono::Duration::days(offset_days))
            .with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap()).date_naive().to_string()
    }

    #[tokio::test]
    async fn continuous_ownership_supplies_authority_without_daily_release_file(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let day=beijing_day(1);
        let unconfirmed=post(&app,headers(None),json!({"action":"set_ownership","effective_day":day,"owner":"workbench",
            "confirmed_handoff":false,"actor":"tester","reason":"未确认唯一执行者不得交接","expected_version":0})).await;
        assert!(unconfirmed.is_err(),"未确认唯一执行者不得登记持续归属");
        let granted=post(&app,headers(None),json!({"action":"set_ownership","effective_day":day,"owner":"workbench",
            "confirmed_handoff":true,"actor":"tester","reason":"Issue 181 已批准论坛/Reddit 全量迁入受管 Chrome","expected_version":0})).await;
        assert!(granted.is_ok(),"持续归属登记失败: {:?}",granted.err().map(|e|e.1));
        let body=granted.unwrap().0;
        assert_eq!(body["ownership"]["current"]["version"],json!(1));
        assert_eq!(body["ownership"]["current"]["owner"],json!("workbench"));
        let c=crate::connection(&app.db).unwrap();
        let release=crate::morning_round::native::release_status(&c,&app,&day).unwrap();
        assert_eq!(release["state"],json!("released"));
        assert_eq!(release["authority_kind"],json!("continuous"));
        assert_eq!(release["config_version"],json!(1));
        assert_eq!(release["accepted"],json!(false));
        let ids=release["source_ids"].as_array().unwrap();
        assert_eq!(ids.len(),9);
        assert!(ids.iter().any(|id|id=="linux-do-welfare"));
        assert!(ids.iter().any(|id|id=="GoogleGeminiAI"));
        assert!(!ids.iter().any(|id|id=="HN"||id=="routine-search"),"持续受管车道不接管 HN/常规检索");
        let summary=post(&app,headers(None),json!({"action":"summary","day":day})).await.unwrap().0;
        assert_eq!(summary["ownership"]["continuous_authority"]["config_version"],json!(1));
        let conflict=post(&app,headers(None),json!({"action":"set_ownership","effective_day":day,"owner":"legacy",
            "confirmed_handoff":true,"actor":"tester","reason":"版本冲突必须失败","expected_version":0})).await;
        assert!(conflict.is_err(),"过期版本不得覆盖持续归属");
        let returned=post(&app,headers(None),json!({"action":"set_ownership","effective_day":day,"owner":"legacy",
            "confirmed_handoff":true,"actor":"tester","reason":"测试交还原采集，验证持续授权会关闭","expected_version":1})).await;
        assert!(returned.is_ok(),"交还登记失败: {:?}",returned.err().map(|e|e.1));
        let release=crate::morning_round::native::release_status(&c,&app,&day).unwrap();
        assert_eq!(release["state"],json!("legacy_owner"));
    }

    #[tokio::test]
    async fn single_day_release_file_wins_over_continuous_authority(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let day=beijing_day(1);
        let granted=post(&app,headers(None),json!({"action":"set_ownership","effective_day":day,"owner":"workbench",
            "confirmed_handoff":true,"actor":"tester","reason":"持续归属作为兜底","expected_version":0})).await;
        assert!(granted.is_ok(),"持续归属登记失败: {:?}",granted.err().map(|e|e.1));
        let release=json!({"date":day,"workflow":"information-morning","previous_owner":"legacy-intake",
            "next_owner":"yangmao-ops","role":"采集","legacy_stopped_for_sources":true,"no_requests_in_flight":true,
            "released_by":"tester","released_at":chrono::Utc::now().to_rfc3339(),
            "source_ids":["linux-do-welfare"]});
        let raw=serde_json::to_vec_pretty(&release).unwrap();
        let dir=app.docs.join("runs").join(&day).join("first-pass/morning");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("native-forum-w2-release.json"),&raw).unwrap();
        let c=crate::connection(&app.db).unwrap();
        let status=crate::morning_round::native::release_status(&c,&app,&day).unwrap();
        assert_eq!(status["state"],json!("released"));
        assert_eq!(status["authority_kind"],json!("single_day"));
        assert_eq!(status["sha256"],json!(format!("{:x}",sha2::Sha256::digest(&raw))));
        assert_eq!(status["source_ids"],json!(["linux-do-welfare"]));
    }

    #[tokio::test]
    async fn grant_claim_finish_persists_stage_material_files_and_request_ledger(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let grant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"linux-do-welfare","actor":"tester"})).await;
        assert!(grant.is_ok(),"授单失败: {:?}",grant.err().map(|e|e.1));
        let id=grant.unwrap().0["job_id"].as_i64().unwrap();
        let next=post(&app,headers(Some(TOKEN)),json!({"action":"next"})).await.unwrap().0;
        assert_eq!(next["job"]["id"],json!(id));
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await;
        assert!(claim.is_ok(),"领取失败: {:?}",claim.err().map(|e|e.1));
        let job=claim.unwrap().0["job"].clone();
        assert_eq!(job["packet"]["source_id"],json!("linux-do-welfare"));
        assert_eq!(job["packet"]["readonly"],json!(true));
        {
            let c=crate::connection(&app.db).unwrap();
            c.execute("INSERT INTO native_round_site_holds VALUES('linux.do',?1,'{}')",[chrono::Utc::now().to_rfc3339()]).unwrap();
        }
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":job["lease"],"browser":browser(),
            "outcome":"capture","capture":capture("linux-do-welfare","forum")})).await;
        assert!(finish.is_ok(),"交回失败: {:?}",finish.err().map(|e|e.1));
        let c=crate::connection(&app.db).unwrap();
        let state:String=c.query_row("SELECT state FROM forum_reddit_intake_jobs WHERE id=?1",[id],|r|r.get(0)).unwrap();
        assert_eq!(state,"received");
        let stage:String=c.query_row("SELECT state FROM native_round_stages WHERE day=?1 AND source='linux-do-welfare'",[DAY],|r|r.get(0)).unwrap();
        assert_eq!(stage,"sampled");
        let materials:i64=c.query_row("SELECT COUNT(*) FROM native_round_materials WHERE day=?1 AND source='linux-do-welfare'",[DAY],|r|r.get(0)).unwrap();
        assert_eq!(materials,1);
        let requests:i64=c.query_row("SELECT COUNT(*) FROM native_round_requests WHERE day=?1 AND source='linux-do-welfare' AND state='observed'",[DAY],|r|r.get(0)).unwrap();
        assert_eq!(requests,2);
        let held:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM native_round_site_holds WHERE origin='linux.do')",[],|r|r.get(0)).unwrap();
        assert!(!held,"成功读回必须解除同站访问停点");
        let dir=app.docs.join("runs").join(DAY).join("first-pass/morning/linux-do-welfare");
        assert!(dir.join("linux-do-welfare-managed-summary.json").is_file(),"摘要文件必须落盘");
        assert!(fs::read_dir(&dir).unwrap().any(|e|e.unwrap().file_name().to_string_lossy().starts_with("forum-page-")),"页面原件必须落盘");
    }

    #[tokio::test]
    async fn manual_grant_requeues_failed_job_and_never_false_reports_existing_job(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let grant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"linux-do-welfare","actor":"tester"})).await.unwrap().0;
        let id=grant["job_id"].as_i64().unwrap();
        let duplicate=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"linux-do-welfare","actor":"tester"})).await;
        assert!(duplicate.is_err(),"排队中的同日同源重复授单不得被报成新 queued");
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await.unwrap().0;
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":claim["job"]["lease"],"browser":browser(),
            "outcome":"failed","reason":"test_failure"})).await;
        assert!(finish.is_ok(),"失败交回失败: {:?}",finish.err().map(|e|e.1));
        let regrant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"linux-do-welfare","actor":"tester"})).await;
        assert!(regrant.is_ok(),"失败单人工重授失败: {:?}",regrant.err().map(|e|e.1));
        assert_eq!(regrant.unwrap().0["job_id"],json!(id));
        let c=crate::connection(&app.db).unwrap();
        let (state,claimed,finished,receipt):(String,Option<String>,Option<String>,Option<String>)=c.query_row(
            "SELECT state,claimed_at,finished_at,receipt FROM forum_reddit_intake_jobs WHERE id=?1",[id],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
        assert_eq!(state,"queued");
        assert!(claimed.is_none()&&finished.is_none()&&receipt.is_none());
        let requeued:i64=c.query_row("SELECT COUNT(*) FROM forum_reddit_intake_events WHERE job_id=?1 AND kind='requeued'",[id],|r|r.get(0)).unwrap();
        assert_eq!(requeued,1);
    }

    #[tokio::test]
    async fn repair_requeues_received_capture_only_when_order_disproves_window_proof(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let grant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"linux-do-welfare","actor":"tester"})).await.unwrap().0;
        let id=grant["job_id"].as_i64().unwrap();
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await.unwrap().0;
        let mut false_proven=capture("linux-do-welfare","forum");
        false_proven["pages"][0]["items"]=json!([
            {"url":"https://linux.do/t/new-after-window","title":"窗后新帖","active_at":"2026-12-28T12:39:12.000Z"},
            {"url":"https://linux.do/t/bumped-before-window","title":"被顶起旧帖","active_at":"2026-12-26T13:48:58.000Z"},
            {"url":"https://linux.do/t/still-after-start","title":"列表尾部仍晚于窗口起点","active_at":"2026-12-28T09:01:18.000Z"}
        ]);
        assert_eq!(capture_listing_window_proven(&false_proven),Some(false));
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":claim["job"]["lease"],"browser":browser(),
            "outcome":"capture","capture":false_proven})).await;
        assert!(finish.is_ok(),"误证毕捕获交回失败: {:?}",finish.err().map(|e|e.1));
        let repair=post(&app,headers(None),json!({"action":"repair","day":DAY,"source":"linux-do-welfare","actor":"tester",
            "reason":"旧帖穿插导致全局最旧时间误证毕，列表尾部仍在窗口之后"})).await;
        assert!(repair.is_ok(),"修复重采失败: {:?}",repair.err().map(|e|e.1));
        assert_eq!(repair.unwrap().0["job_id"],json!(id));
        let c=crate::connection(&app.db).unwrap();
        let state:String=c.query_row("SELECT state FROM forum_reddit_intake_jobs WHERE id=?1",[id],|r|r.get(0)).unwrap();
        assert_eq!(state,"queued");
        let stage:String=c.query_row("SELECT state FROM native_round_stages WHERE day=?1 AND source='linux-do-welfare'",[DAY],|r|r.get(0)).unwrap();
        assert_eq!(stage,"in_flight");
        let events:i64=c.query_row("SELECT COUNT(*) FROM forum_reddit_intake_events WHERE job_id=?1 AND kind='repair_requeued'",[id],|r|r.get(0)).unwrap();
        assert_eq!(events,1);
        let duplicate=post(&app,headers(None),json!({"action":"repair","day":DAY,"source":"linux-do-welfare","actor":"tester",
            "reason":"重复修复不应再次入队"})).await;
        assert!(duplicate.is_err());

        let mut proven=capture("linux-do-welfare","forum");
        proven["pages"][0]["items"]=json!([
            {"url":"https://linux.do/t/in-window","title":"窗内话题","active_at":"2026-12-28T06:00:00+08:00"},
            {"url":"https://linux.do/t/before-window","title":"窗前旧帖","active_at":"2026-12-27T06:00:00+08:00"}
        ]);
        assert_eq!(capture_listing_window_proven(&proven),Some(true));
    }

    #[tokio::test]
    async fn serial_lane_hides_next_job_while_one_is_claimed(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        for source in ["v2ex-deals","v2ex-gemini"]{
            let _=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":source,"actor":"tester"})).await.unwrap();
        }
        let next=post(&app,headers(Some(TOKEN)),json!({"action":"next"})).await.unwrap().0;
        let id=next["job"]["id"].as_i64().unwrap();
        let _=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await.unwrap();
        let blocked=post(&app,headers(Some(TOKEN)),json!({"action":"next"})).await.unwrap().0;
        assert_eq!(blocked["job"],Value::Null,"串行车道在已领取单交回前不得授下一单");
    }
    fn reddit_capture(source:&str)->Value{
        json!({"schema":"yangmao-forum-reddit-intake-v1","source_id":source,"source_kind":"reddit","community":source,
            "initial_url":format!("https://www.reddit.com/r/{source}/new/"),"final_url":format!("https://www.reddit.com/r/{source}/comments/abc123/post/"),
            "observed_at":chrono::Utc::now().to_rfc3339(),"readonly":true,
            "window":{"date":DAY,"start":"2026-12-27T07:30:00+08:00","end":"2026-12-28T07:30:00+08:00"},
            "pages":[
                {"page_kind":"listing","url":format!("https://www.reddit.com/r/{source}/new/"),"final_url":format!("https://www.reddit.com/r/{source}/new/"),"observed_at":chrono::Utc::now().to_rfc3339(),"http_status":200,"posts":[]},
                {"page_kind":"topic","url":format!("https://www.reddit.com/r/{source}/comments/abc123/post/"),"final_url":format!("https://www.reddit.com/r/{source}/comments/abc123/post/"),"observed_at":chrono::Utc::now().to_rfc3339(),"http_status":200,
                    "post":{"url":format!("https://www.reddit.com/r/{source}/comments/abc123/post/"),"title":"真实帖","author":"tester","active_at":"2026-12-28T06:00:00+08:00","score":2,"reported_replies":1},
                    "body":"正文","links":["https://example.com"],"media":[],"replies":[{"author":"replyer","active_at":"2026-12-28T06:10:00+08:00","body":"回复"}]}
            ],
            "posts":[{"url":format!("https://www.reddit.com/r/{source}/comments/abc123/post/"),"title":"真实帖","author":"tester","active_at":"2026-12-28T06:00:00+08:00","score":2,"reported_replies":1}],
            "coverage":{"listed":1,"selected":1,"bodies":1,"pages":2,"window_proven":true,
                "missing_time_or_identity":0,"state":"sampled","reason":"window_oldest_item_before_start"}})
    }

    #[tokio::test]
    async fn repair_requeues_reddit_capture_that_never_reached_window(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let grant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"ClaudeAI","actor":"tester"})).await.unwrap().0;
        let id=grant["job_id"].as_i64().unwrap();
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await.unwrap().0;
        let mut unreached=reddit_capture("ClaudeAI");
        unreached["pages"][0]["posts"]=json!([
            {"url":"https://www.reddit.com/r/ClaudeAI/comments/new1/post/","title":"窗口后的新帖","author":"a","active_at":"2026-12-28T08:00:00.000Z","score":1,"reported_replies":1},
            {"url":"https://www.reddit.com/r/ClaudeAI/comments/new2/post/","title":"列表尾部仍晚于窗口终点","author":"b","active_at":"2026-12-28T06:00:00.000Z","score":1,"reported_replies":1}
        ]);
        unreached["posts"]=json!([]);
        unreached["coverage"]=json!({"listed":2,"selected":0,"bodies":0,"pages":1,"window_proven":false,
            "missing_time_or_identity":0,"state":"partial","reason":"page_or_time_limit_before_window_start","reported_replies":0});
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":claim["job"]["lease"],"browser":browser(),
            "outcome":"capture","capture":unreached})).await;
        assert!(finish.is_ok(),"未达窗口捕获交回失败: {:?}",finish.err().map(|e|e.1));
        let repair=post(&app,headers(None),json!({"action":"repair","day":DAY,"source":"ClaudeAI","actor":"tester",
            "reason":"列表尾部仍在窗口终点之后，原捕获对目标窗口没有任何覆盖证据"})).await;
        assert!(repair.is_ok(),"未达窗口捕获应可修复重采: {:?}",repair.err().map(|e|e.1));
        assert_eq!(repair.unwrap().0["job_id"],json!(id));
        let c=crate::connection(&app.db).unwrap();
        let state:String=c.query_row("SELECT state FROM forum_reddit_intake_jobs WHERE id=?1",[id],|r|r.get(0)).unwrap();
        assert_eq!(state,"queued");
        let events:i64=c.query_row("SELECT COUNT(*) FROM forum_reddit_intake_events WHERE job_id=?1 AND kind='repair_requeued'",[id],|r|r.get(0)).unwrap();
        assert_eq!(events,1);
    }

    #[tokio::test]
    async fn repair_rejects_reddit_true_partial_coverage(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let grant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"cursor","actor":"tester"})).await.unwrap().0;
        let id=grant["job_id"].as_i64().unwrap();
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await.unwrap().0;
        let mut partial=reddit_capture("cursor");
        partial["pages"][0]["posts"]=json!([
            {"url":"https://www.reddit.com/r/cursor/comments/in1/post/","title":"窗内帖","author":"a","active_at":"2026-12-28T06:00:00+08:00","score":1,"reported_replies":1},
            {"url":"https://www.reddit.com/r/cursor/comments/in2/post/","title":"仍未到窗口起点","author":"b","active_at":"2026-12-27T08:00:00+08:00","score":1,"reported_replies":1}
        ]);
        partial["coverage"]=json!({"listed":2,"selected":2,"bodies":1,"pages":2,"window_proven":false,
            "missing_time_or_identity":0,"state":"partial","reason":"page_or_time_limit_before_window_start","reported_replies":2});
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":claim["job"]["lease"],"browser":browser(),
            "outcome":"capture","capture":partial})).await;
        assert!(finish.is_ok(),"真实部分覆盖捕获交回失败: {:?}",finish.err().map(|e|e.1));
        let repair=post(&app,headers(None),json!({"action":"repair","day":DAY,"source":"cursor","actor":"tester",
            "reason":"真实部分覆盖不能用修复洗掉"})).await;
        assert!(repair.is_err(),"已有窗内证据的真实 partial 不得修复重采");
    }

    #[tokio::test]
    async fn reddit_finish_writes_legacy_aggregate_and_detail_receipts(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let grant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"LocalLLaMA","actor":"tester"})).await.unwrap().0;
        let id=grant["job_id"].as_i64().unwrap();
        let _=post(&app,headers(Some(TOKEN)),json!({"action":"next"})).await.unwrap();
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await.unwrap().0;
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":claim["job"]["lease"],"browser":browser(),
            "outcome":"capture","capture":reddit_capture("LocalLLaMA")})).await;
        assert!(finish.is_ok(),"Reddit 交回失败: {:?}",finish.err().map(|e|e.1));
        let round=app.docs.join("runs").join(DAY);
        let aggregate:Value=serde_json::from_slice(&fs::read(round.join("reddit-morning.json")).unwrap()).unwrap();
        let row=aggregate.as_array().unwrap().iter().find(|row|row["community"]=="LocalLLaMA").unwrap();
        assert_eq!(row["outcome"],json!("read"));
        assert_eq!(row["profile"],json!("ym-managed"));
        assert_eq!(row["posts"][0]["permalink"],json!("/r/LocalLLaMA/comments/abc123/post/"));
        let details:Value=serde_json::from_slice(&fs::read(round.join("reddit-morning-details.json")).unwrap()).unwrap();
        let detail=details.as_array().unwrap().iter().find(|row|row["community"]=="LocalLLaMA").unwrap();
        assert_eq!(detail["posts"][0]["text_original"],json!("正文"));
        assert_eq!(detail["author_comments"][0]["text"],json!("回复"));
    }

    #[tokio::test]
    async fn expired_delivery_settles_native_stage_as_not_read(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let grant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"LocalLLaMA","actor":"tester"})).await.unwrap().0;
        let id=grant["job_id"].as_i64().unwrap();
        let c=crate::connection(&app.db).unwrap();
        let s=source("LocalLLaMA").unwrap();
        let ord=ordinal("LocalLLaMA").unwrap();
        write_stage(&c,DAY,ord,s,"in_flight",&json!({"state":"in_flight","mode":"managed_chrome"})).unwrap();
        let past=(chrono::Utc::now()-chrono::Duration::minutes(1)).to_rfc3339();
        c.execute("UPDATE forum_reddit_intake_jobs SET deadline=?1 WHERE id=?2",params![past,id]).unwrap();
        settle_expired(&c,&chrono::Utc::now().to_rfc3339()).unwrap();
        let job:String=c.query_row("SELECT state FROM forum_reddit_intake_jobs WHERE id=?1",[id],|r|r.get(0)).unwrap();
        assert_eq!(job,"undelivered");
        let (stage,reason):(String,String)=c.query_row("SELECT state,json_extract(body,'$.reason') FROM native_round_stages WHERE day=?1 AND source='LocalLLaMA'",[DAY],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(stage,"not_read");
        assert_eq!(reason,"managed_chrome_delivery_missing");
    }

    #[tokio::test]
    async fn access_stop_finish_freezes_platform_hold(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let grant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":"v2ex-deals","actor":"tester"})).await.unwrap().0;
        let id=grant["job_id"].as_i64().unwrap();
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await.unwrap().0;
        let partial=json!({"schema":"yangmao-forum-reddit-intake-v1","source_id":"v2ex-deals","source_kind":"forum",
            "final_url":"https://www.v2ex.com/go/deals","observed_at":chrono::Utc::now().to_rfc3339(),"readonly":true,
            "pages":[{"page_kind":"listing","url":"https://www.v2ex.com/go/deals","observed_at":chrono::Utc::now().to_rfc3339(),
                "stop":{"reason":"login","http_status":401}}]});
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":claim["job"]["lease"],"browser":browser(),
            "outcome":"stop","reason":"forum_reddit_access_stop","capture":partial,
            "detail":{"stop_evidence":{"reason":"login","http_status":401}}})).await;
        assert!(finish.is_ok(),"停点交回失败: {:?}",finish.err().map(|e|e.1));
        let c=crate::connection(&app.db).unwrap();
        let ledger:i64=c.query_row("SELECT COUNT(*) FROM native_round_requests WHERE day=?1 AND source='v2ex-deals'
            AND url='https://www.v2ex.com/go/deals' AND state='observed'",[DAY],|r|r.get(0)).unwrap();
        assert_eq!(ledger,1,"停点前真实发生的页面也必须入请求台账");
        let held:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM native_round_site_holds WHERE origin='www.v2ex.com')",[],|r|r.get(0)).unwrap();
        assert!(held,"访问停点必须冻结同站后续自动读取");
        let stage:String=c.query_row("SELECT state FROM native_round_stages WHERE day=?1 AND source='v2ex-deals'",[DAY],|r|r.get(0)).unwrap();
        assert_eq!(stage,"access_stop");
    }

    #[tokio::test]
    async fn access_stop_suppresses_queued_same_platform_jobs_without_new_requests(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture();
        let mut ids=Vec::new();
        for source in ["v2ex-deals","v2ex-gemini","v2ex-create"]{
            let grant=post(&app,headers(None),json!({"action":"grant","day":DAY,"source":source,"actor":"tester"})).await.unwrap().0;
            ids.push((source,grant["job_id"].as_i64().unwrap()));
        }
        let first=ids[0].1;
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":first,"browser":browser()})).await.unwrap().0;
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":first,"lease":claim["job"]["lease"],"browser":browser(),
            "outcome":"stop","reason":"forum_reddit_access_stop","detail":{"stop_evidence":{"reason":"challenge","http_status":403}}})).await;
        assert!(finish.is_ok(),"停点交回失败: {:?}",finish.err().map(|e|e.1));
        let c=crate::connection(&app.db).unwrap();
        for (source,id) in ids.iter().skip(1){
            let job:String=c.query_row("SELECT state FROM forum_reddit_intake_jobs WHERE id=?1",[id],|r|r.get(0)).unwrap();
            assert_eq!(job,"failed","{source} 应被同平台停点压停");
            let (stage,new_request):(String,i64)=c.query_row("SELECT state,json_extract(body,'$.new_request') FROM native_round_stages
                WHERE day=?1 AND source=?2",params![DAY,source],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
            assert_eq!(stage,"access_stop");
            assert_eq!(new_request,0);
        }
        let requests:i64=c.query_row("SELECT COUNT(*) FROM native_round_requests WHERE day=?1 AND source IN ('v2ex-gemini','v2ex-create')",[DAY],|r|r.get(0)).unwrap();
        assert_eq!(requests,0,"被压停来源不得补记任何新请求");
    }

}
