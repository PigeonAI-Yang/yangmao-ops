use crate::{invalid, ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::{extract::State, http::{HeaderMap, StatusCode}, Json};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::sync::Arc;

// W1 官方源受管 Chrome 渲染车道。静态 HTTP 已确认拿到的是 JS shell 时，
// 服务端把这一组授给配对扩展做单页只读渲染；扩展只交 DOM 证据，
// 是否 read 仍由服务端按 W1 既有标记/正文/错误页口径裁决。
pub(crate) const LANE:&str="w1-render";
const BROWSER_LANE:&str="w1-render";
const REQUEST_SCHEMA:&str="yangmao-w1-render-request-v1";
const CAPTURE_SCHEMA:&str="yangmao-w1-render-capture-v1";

fn no(m:&str)->crate::ApiError{invalid(StatusCode::CONFLICT,m)}
fn now()->String{chrono::Utc::now().to_rfc3339()}

pub(crate) fn schema(c:&Connection)->Result<()>{
    c.execute_batch("CREATE TABLE IF NOT EXISTS w1_render_jobs(
      id INTEGER PRIMARY KEY,day TEXT NOT NULL,group_id TEXT NOT NULL,url TEXT NOT NULL,
      package TEXT NOT NULL,state TEXT NOT NULL,granted_at TEXT NOT NULL,due_at TEXT NOT NULL,
      deadline TEXT NOT NULL,claimed_at TEXT,lease TEXT,receipt TEXT,finished_at TEXT,
      handover TEXT,browser_engine TEXT,browser_instance_id TEXT,browser_profile_id TEXT,browser_config_version INTEGER,
      UNIQUE(day,group_id));
      CREATE TABLE IF NOT EXISTS w1_render_events(
      id INTEGER PRIMARY KEY,job_id INTEGER,at TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL);")?;
    Ok(())
}

fn event(c:&Connection,job:Option<i64>,kind:&str,body:&Value)->Result<()>{
    c.execute("INSERT INTO w1_render_events(job_id,at,kind,body) VALUES(?1,?2,?3,?4)",
        params![job,now(),kind,body.to_string()])?;
    Ok(())
}

pub(crate) fn settle_expired(c:&Connection,at:&str)->Result<()>{
    let mut q=c.prepare("SELECT id FROM w1_render_jobs
        WHERE state IN ('queued','claimed','capturing') AND julianday(deadline)<=julianday(?1)")?;
    let ids=q.query_map([at],|r|r.get::<_,i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids{
        if c.execute("UPDATE w1_render_jobs SET state='undelivered',finished_at=?2,receipt=?3
            WHERE id=?1 AND state IN ('queued','claimed','capturing')",
            params![id,at,json!({"outcome":"undelivered","reason":"deadline_expired","settled_at":at}).to_string()])?==1{
            event(c,Some(id),"deadline_expired",&json!({"at":at}))?;
        }
    }
    Ok(())
}

fn packet(day:&str,group:&str,url:&str,markers:&[String],source_ids:&[String],authorization:&str,result:&Value)->Value{
    json!({"schema":REQUEST_SCHEMA,"day":day,"group_id":group,"url":url,
        "source_ids":source_ids,"markers":markers,"readonly":true,
        "authorization_sha256":authorization,
        "static_evidence":{
            "outcome":result["outcome"],"reader_state":result["reader_state"],
            "http_status":result["http_status"],"reason":result["reason"],
            "material":result["original"],"observed_at":result["observed_at"]
        },
        "render":{"wait_timeout_ms":45000,"stable_rounds":3,"max_html_chars":524288,"max_text_chars":131072}})
}

fn insert_job(c:&Connection,day:&str,group:&str,url:&str,body:&Value,actor:&str,kind:&str)->Result<i64>{
    let at=now();
    let deadline=(chrono::Utc::now()+chrono::Duration::hours(2)).to_rfc3339();
    let handover=json!({"specified_by":actor,"at":at,"execution":"managed_chrome_extension","kind":kind});
    c.execute("INSERT INTO w1_render_jobs(day,group_id,url,package,state,granted_at,due_at,deadline,handover)
        VALUES(?1,?2,?3,?4,'queued',?5,?5,?6,?7)",
        params![day,group,url,body.to_string(),at,deadline,handover.to_string()])?;
    let id=c.last_insert_rowid();
    event(c,Some(id),"queued",&json!({"actor":actor,"kind":kind,"url":url}))?;
    Ok(id)
}

struct Candidate{
    url:String,
    markers:Vec<String>,
    source_ids:Vec<String>,
    authorization:String,
    result:Value,
}

fn candidate_from_row(row:(String,String,Option<String>,Option<String>,String))->Result<Option<Candidate>>{
    let (url,queued,release,result,state)=row;
    if state!="settled"{return Ok(None)}
    let Some(result)=result else{return Ok(None)};
    let result:Value=serde_json::from_str(&result)?;
    let reason=result["reason"].as_str().unwrap_or_default();
    let protective=matches!(result["outcome"].as_str(),Some("protected_stop"|"denied"|"access_denied"|"challenge"|"not_read"|"transport_failed"))
        ||matches!(result["reader_state"].as_str(),Some("denied"|"challenge"|"http_not_read"|"transport_failed"))
        ||matches!(result["http_status"].as_u64(),Some(401|403|404|407|429));
    if protective||result["outcome"]!="partial"||result["http_status"]!=200
        ||result["request_sent"]!=true||!reason.contains("静态正文不足"){
        return Ok(None);
    }
    if result["original"].as_str().unwrap_or_default().is_empty(){return Ok(None)}
    let release=release.as_deref().map(serde_json::from_str::<Value>).transpose()?;
    let markers=release.as_ref().and_then(|v|v["markers"].as_array()).map(|rows|
        rows.iter().filter_map(|v|v.as_str().map(str::to_owned)).collect::<Vec<_>>()).unwrap_or_default();
    let authorization=release.as_ref().and_then(|v|v["release_sha256"].as_str()).unwrap_or("w1-render-static-shell").to_owned();
    let source_ids=serde_json::from_str::<Vec<String>>(&queued)?;
    Ok(Some(Candidate{url,markers,source_ids,authorization,result}))
}

fn load_shell_candidate(c:&Connection,day:&str,group:&str)->Result<Option<Candidate>>{
    let row=c.query_row("SELECT url,queued_ids,release,result,state FROM w1_groups WHERE day=?1 AND id=?2",
        params![day,group],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,
            r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?)))
        .optional()?.context("W1 渲染组不存在")?;
    let Some(candidate)=candidate_from_row(row)? else{return Ok(None)};
    let material=candidate.result["original"].as_str().unwrap_or_default();
    let body:Vec<u8>=c.query_row("SELECT body FROM w1_materials WHERE day=?1 AND id=?2",params![day,material],|r|r.get(0))
        .optional()?.context("W1 静态原件缺失，不能判定是否 JS shell")?;
    if !crate::public_read::w1_static_shell(&body,candidate.result["content_encoding"].as_str()){return Ok(None)}
    Ok(Some(candidate))
}

// 静态读取工作线程在事务内调用；这里只在确认同一组尚无渲染单时补一张。
pub(crate) fn enqueue_static_shell(c:&Connection,day:&str,group:&str,url:&str,markers:&[String],source_ids:&[String],authorization:&str,result:&Value)->Result<Option<i64>>{
    settle_expired(c,&now())?;
    let existing:Option<(i64,String)>=c.query_row("SELECT id,state FROM w1_render_jobs WHERE day=?1 AND group_id=?2",
        params![day,group],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    let body=packet(day,group,url,markers,source_ids,authorization,result);
    if let Some((id,state))=existing{
        if !matches!(state.as_str(),"failed"|"undelivered"|"received"){return Ok(None)}
        let at=now();
        let deadline=(chrono::Utc::now()+chrono::Duration::hours(2)).to_rfc3339();
        let handover=json!({"specified_by":"workbench-native","at":at,"execution":"managed_chrome_extension","kind":"automatic_static_shell_retry"});
        let changed=c.execute("UPDATE w1_render_jobs SET package=?3,state='queued',granted_at=?4,due_at=?4,deadline=?5,
            claimed_at=NULL,lease=NULL,receipt=NULL,finished_at=NULL,handover=?6,
            browser_engine=NULL,browser_instance_id=NULL,browser_profile_id=NULL,browser_config_version=NULL
            WHERE id=?1 AND state=?2",params![id,state,body.to_string(),at,deadline,handover.to_string()])?;
        if changed==1{
            event(c,Some(id),"automatic_requeued",&json!({"url":url,"prior_state":state}))?;
            return Ok(Some(id));
        }
        return Ok(None);
    }
    insert_job(c,day,group,url,&body,"workbench-native","automatic_static_shell").map(Some)
}

// 人工补跑只重授已失败的渲染单；它不解除、不覆盖、不绕过 W1 组已有回执。
pub(crate) fn enqueue_groups(db:&mut Connection,day:&str,groups:&[String],actor:&str,reason:&str)->Result<Value>{
    ensure!(actor=="采集","只有原采集岗可以办理 W1 渲染补跑");
    ensure!((8..=240).contains(&reason.chars().count()),"W1 渲染补跑必须写明原因");
    ensure!(!groups.is_empty()&&groups.len()<=200,"W1 渲染补跑组数无效");
    ensure!(groups.iter().collect::<std::collections::BTreeSet<_>>().len()==groups.len(),"W1 渲染补跑组重复");
    let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    settle_expired(&tx,&now())?;
    let mut queued=Vec::new();
    let mut already=Vec::new();
    for group in groups{
        let Some(candidate)=load_shell_candidate(&tx,day,group)? else{
            anyhow::bail!("W1 组 {group} 不是无保护停点的静态 JS shell，不能走渲染通道");
        };
        let existing:Option<(i64,String)>=tx.query_row("SELECT id,state FROM w1_render_jobs WHERE day=?1 AND group_id=?2",
            params![day,group],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((id,state))=existing{
            if matches!(state.as_str(),"queued"|"claimed"|"capturing"){
                already.push(json!({"group_id":group,"job_id":id,"state":state}));
                continue;
            }
            ensure!(matches!(state.as_str(),"failed"|"undelivered"|"received"),
                "W1 渲染单状态变化，未重复补跑");
            let body=packet(day,group,&candidate.url,&candidate.markers,&candidate.source_ids,&candidate.authorization,&candidate.result);
            let at=now();
            let deadline=(chrono::Utc::now()+chrono::Duration::hours(2)).to_rfc3339();
            let handover=json!({"specified_by":actor,"at":at,"execution":"managed_chrome_extension","kind":"manual_render_repair","repair_reason":reason});
            let changed=tx.execute("UPDATE w1_render_jobs SET package=?3,state='queued',granted_at=?4,due_at=?4,deadline=?5,
                claimed_at=NULL,lease=NULL,receipt=NULL,finished_at=NULL,handover=?6,
                browser_engine=NULL,browser_instance_id=NULL,browser_profile_id=NULL,browser_config_version=NULL
                WHERE id=?1 AND state=?2",params![id,state,body.to_string(),at,deadline,handover.to_string()])?;
            ensure!(changed==1,"W1 渲染单在补跑期间状态变化");
            event(&tx,Some(id),"repair_requeued",&json!({"actor":actor,"reason":reason}))?;
            queued.push(json!({"group_id":group,"job_id":id,"state":"queued","requeued":true}));
        }else{
            let body=packet(day,group,&candidate.url,&candidate.markers,&candidate.source_ids,&candidate.authorization,&candidate.result);
            let id=insert_job(&tx,day,group,&candidate.url,&body,actor,"manual_render_repair")?;
            queued.push(json!({"group_id":group,"job_id":id,"state":"queued","requeued":false}));
        }
    }
    tx.commit()?;
    Ok(json!({"state":"render_queued","queued":queued,"already_active":already,"count":queued.len()}))
}

fn browser_unchanged(c:&Connection,id:i64,snap:&Value)->Result<bool>{
    let row:Option<(Option<String>,Option<String>,Option<i64>)>=c.query_row(
        "SELECT browser_engine,browser_instance_id,browser_config_version FROM w1_render_jobs WHERE id=?1",
        [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    Ok(match row{
        Some((Some(engine),Some(instance),Some(version)))=>
            engine==snap["engine"]&&instance==snap["instance_id"]&&version==snap["config_version"],
        Some((None,None,None))=>true,
        _=>false,
    })
}

fn next_id(c:&Connection,at:&str)->Result<Option<i64>>{
    let busy:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM w1_render_jobs
        WHERE state IN ('claimed','capturing') AND julianday(deadline)>julianday(?1))",[at],|r|r.get(0))?;
    if busy{return Ok(None)}
    Ok(c.query_row("SELECT id FROM w1_render_jobs WHERE state='queued'
        AND julianday(due_at)<=julianday(?1) AND julianday(deadline)>julianday(?1)
        ORDER BY due_at,id LIMIT 1",[at],|r|r.get(0)).optional()?)
}

fn capture_shape(packet:&Value,capture:&Value)->bool{
    capture["schema"]==CAPTURE_SCHEMA&&capture["readonly"]==true&&
        capture["group_id"]==packet["group_id"]&&capture["initial_url"]==packet["url"]&&
        capture["final_url"].as_str().is_some_and(|u|u.starts_with("https://"))&&
        capture["observed_at"].as_str().is_some()&&
        capture["rendered_text"].as_str().is_some()&&capture["rendered_html"].as_str().is_some()
}

struct Assessment{
    read:bool,
    reader_state:&'static str,
    outcome:&'static str,
    reason:Option<String>,
    stop:Value,
    text_chars:usize,
}

fn assess_capture(packet:&Value,capture:&Value)->Assessment{
    let title=capture["title"].as_str().unwrap_or_default();
    let text=capture["rendered_text"].as_str().unwrap_or_default();
    let html=capture["rendered_html"].as_str().unwrap_or_default();
    let final_url=capture["final_url"].as_str().unwrap_or_default();
    let status=capture["http_status"].as_u64().unwrap_or(200);
    let combined=format!("{title}\n{text}");
    let lower=format!("{final_url}\n{combined}\n{}",html.chars().take(8192).collect::<String>()).to_ascii_lowercase();
    let stop_reason=capture["stop"]["reason"].as_str().unwrap_or_default();
    let blocked=if matches!(status,401|403|407|429)||matches!(stop_reason,"forbidden"|"rate_limit"){
        Some(("denied","浏览器渲染遇到拒绝或限流证据"))
    }else if status!=200||matches!(stop_reason,"http_error"){
        Some(("http_not_read","浏览器渲染未得到 HTTP 200 正文"))
    }else if matches!(stop_reason,"login"|"challenge")
        ||["cf-chl-","verify you are human","just a moment...</title>","/captcha/challenge",
            "<title>sign in","<title>log in","accounts.google.","sign in to continue"]
            .iter().any(|needle|lower.contains(needle)){
        // 渲染与静态 W1 读取器同样允许跟随 HTTPS 跳转（final_url 如实入账）；
        // 只有登录/验证等保护性证据才归为停点，正文里顺带出现「登录」不算。
        Some(("challenge","浏览器渲染遇到登录或验证页面证据"))
    }else{None};
    if let Some((kind,detail))=blocked{
        return Assessment{read:false,reader_state:kind,outcome:"blocked",reason:Some(detail.into()),
            stop:json!({"reason":kind,"detail":detail,"http_status":capture["http_status"],"final_url":final_url}),
            text_chars:text.chars().count()};
    }
    let normalized=crate::public_read::normalized_page_text(&combined);
    let markers=packet["markers"].as_array().cloned().unwrap_or_default();
    let markers_present=!markers.is_empty()&&markers.iter().filter_map(|v|v.as_str()).all(|m|
        normalized.contains(&crate::public_read::normalized_page_text(m)));
    if markers_present{
        return Assessment{read:true,reader_state:"captured",outcome:"read",reason:None,stop:Value::Null,
            text_chars:text.chars().count()};
    }
    if text.chars().count()<120||crate::public_read::error_page_like((!title.is_empty()).then_some(title),text){
        return Assessment{read:false,reader_state:"partial",outcome:"partial",
            reason:Some("渲染后正文仍不足或像错误页".into()),stop:Value::Null,
            text_chars:text.chars().count()};
    }
    Assessment{read:true,reader_state:if markers.is_empty(){"captured_bootstrap"}else{"captured_marker_unconfirmed"},
        outcome:"read",reason:None,stop:Value::Null,text_chars:text.chars().count()}
}

fn render_receipt(job_id:i64,assessment:&Assessment,capture:&Value,raw_id:&str,at:&str)->Value{
    json!({"channel":"managed_chrome","job_id":job_id,"outcome":assessment.outcome,
        "material":raw_id,"observed_at":capture["observed_at"],"final_url":capture["final_url"],
        "title":capture["title"],"text_chars":assessment.text_chars,"http_status":capture["http_status"],
        "reason":assessment.reason.clone(),"stop":assessment.stop.clone(),"assessed_at":at})
}

fn apply_capture(c:&Connection,job_id:i64,day:&str,group:&str,packet:&Value,capture:&Value,raw_id:&str,at:&str)->Result<Value>{
    let assessment=assess_capture(packet,capture);
    let render=render_receipt(job_id,&assessment,capture,raw_id,at);
    let row=c.query_row("SELECT state,result,started_at FROM w1_groups WHERE day=?1 AND id=?2",
        params![day,group],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?))).optional()?;
    let Some((state,result,started))=row else{
        anyhow::bail!("W1 渲染对应来源组不存在");
    };
    if state!="settled"{return Ok(json!({"group_update":"stale","render":render}))}
    let Some(result)=result else{return Ok(json!({"group_update":"stale","render":render}))};
    let mut prior:Value=serde_json::from_str(&result)?;
    if prior["outcome"]!="partial"||prior["original"]!=packet["static_evidence"]["material"]{
        return Ok(json!({"group_update":"stale","render":render}));
    }
    let mut outcome=if assessment.read{
        let started_at=started.or_else(||prior["started_at"].as_str().map(str::to_owned));
        let mut next=json!({"outcome":"read","reader_state":assessment.reader_state,
            "http_status":capture["http_status"],"reason":Value::Null,
            "started_at":started_at,"observed_at":capture["observed_at"],"request_sent":true,"final_url":capture["final_url"],
            "original":raw_id,"source_ids":prior["source_ids"],"recipient":"采集","mode":"managed_chrome"});
        if prior["marker_bootstrap"]==true{next["marker_bootstrap"]=true.into();}
        next
    }else{
        prior["render"]=render.clone();
        prior
    };
    outcome["render"]=render.clone();
    crate::morning_w1::finish(c,day,group,&outcome)?;
    Ok(json!({"group_update":if assessment.read{"read"}else{"still_partial"},"render":render}))
}

pub(crate) fn decorate_groups(c:&Connection,day:&str,groups:&mut [Value])->Result<()>{
    for group in groups{
        let Some(id)=group["id"].as_str() else{continue};
        let row:Option<(i64,String,Option<String>,Option<String>,String,String)>=c.query_row(
            "SELECT id,state,claimed_at,finished_at,due_at,deadline FROM w1_render_jobs WHERE day=?1 AND group_id=?2",
            params![day,id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).optional()?;
        if let Some((job,state,claimed,finished,due,deadline))=row{
            group["render_job"]=json!({"id":job,"state":state,"claimed_at":claimed,"finished_at":finished,
                "due_at":due,"deadline":deadline,"endpoint":"/api/w1-render-intake"});
        }
    }
    Ok(())
}

pub(crate) async fn apply(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Json<Value>>{
    let action=v["action"].as_str().unwrap_or_default();
    if matches!(action,"next"|"claim"|"finish"){
        crate::extension_jobs::host_or_paired(&app,&h)?;
    }else{
        crate::same_host(&app,&h)?;
    }
    let at=now();
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(anyhow::Error::from)?;
    let meter=crate::tx_meter::TxMeter::enter("w1_render.apply");
    settle_expired(&tx,&at)?;
    let response=match action{
        "next"=>{
            let snap=crate::browser_routing::browser_snapshot(&tx,BROWSER_LANE).map_err(|e|no(&e.to_string()))?;
            if snap["engine"]!="chrome"||snap["managed_by"]!="yangmao-ops"{
                json!({"job":null,"browser_blocked":"W1 渲染只接受受管 Chrome；未借用其他浏览器"})
            }else if let Some(id)=next_id(&tx,&at)?{json!({"job":{"id":id}})}else{json!({"job":null})}
        },
        "claim"=>{
            crate::browser_routing::require_selected(&tx,BROWSER_LANE,&v["browser"]).map_err(|e|no(&e.to_string()))?;
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            let snap=crate::browser_routing::browser_snapshot(&tx,BROWSER_LANE).map_err(|e|no(&e.to_string()))?;
            if snap["engine"]!="chrome"||snap["managed_by"]!="yangmao-ops"{
                return Err(no("W1 渲染只接受受管 Chrome；未借用其他浏览器"));
            }
            if !browser_unchanged(&tx,id,&snap)?{return Err(no("浏览器配置或实例在授单后变化；原单停止"));}
            if next_id(&tx,&at)?!=Some(id){return Err(no("这张渲染单尚未轮到他"));}
            let lease:String=tx.query_row("SELECT lower(hex(randomblob(16)))",[],|r|r.get(0)).map_err(anyhow::Error::from)?;
            let changed=tx.execute("UPDATE w1_render_jobs SET state='claimed',claimed_at=?2,lease=?3,
                browser_engine=?4,browser_instance_id=?5,browser_profile_id=?6,browser_config_version=?7
                WHERE id=?1 AND state='queued' AND julianday(deadline)>julianday(?2) AND julianday(due_at)<=julianday(?2)",
                params![id,at,lease,snap["engine"].as_str(),snap["instance_id"].as_str(),snap["profile_id"].as_str(),snap["config_version"].as_i64()])
                .map_err(anyhow::Error::from)?;
            if changed!=1{return Err(no("这张渲染单不在可领取状态"));}
            let (package,deadline):(String,String)=tx.query_row("SELECT package,deadline FROM w1_render_jobs WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?))).map_err(anyhow::Error::from)?;
            let packet:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
            event(&tx,Some(id),"claimed",&json!({"at":at}))?;
            json!({"job":{"id":id,"lease":lease,"packet":packet,"deadline":deadline}})
        },
        "finish"=>{
            let outcome=v["outcome"].as_str().unwrap_or_default();
            if !matches!(outcome,"capture"|"failed"){return Err(no("outcome 只接受 capture/failed"));}
            crate::browser_routing::require_selected(&tx,BROWSER_LANE,&v["browser"]).map_err(|e|no(&e.to_string()))?;
            let snap=crate::browser_routing::browser_snapshot(&tx,BROWSER_LANE).map_err(|e|no(&e.to_string()))?;
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            if !browser_unchanged(&tx,id,&snap)?{return Err(no("浏览器配置或实例在领取后变化；回执未落账"));}
            let row:Option<(String,String,String,String,String)>=tx.query_row(
                "SELECT day,group_id,state,lease,package FROM w1_render_jobs WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional().map_err(anyhow::Error::from)?;
            let Some((day,group,state,stored,package))=row else{return Err(no("渲染单不存在"));};
            if state=="received"||state=="failed"{
                tx.commit().map_err(anyhow::Error::from)?;meter.committed();
                return Ok(Json(json!({"ok":true,"idempotent":true})));
            }
            if stored!=v["lease"].as_str().unwrap_or_default()||!matches!(state.as_str(),"claimed"|"capturing"){
                return Err(no("渲染单或租约不符"));
            }
            let packet:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
            let capture=if outcome=="capture"{
                let body=&v["capture"];
                if !capture_shape(&packet,body){return Err(no("渲染原件形状或组不符"));}
                body.clone()
            }else{
                json!({"schema":CAPTURE_SCHEMA,"group_id":group,"initial_url":packet["url"],
                    "final_url":packet["url"],"observed_at":at,"readonly":true,
                    "title":"","rendered_text":"","rendered_html":"","http_status":Value::Null,
                    "failure":{"reason":v["reason"],"detail":v["detail"]}})
            };
            let raw=serde_json::to_vec(&capture).map_err(anyhow::Error::from)?;
            let disposition=if outcome=="capture"{
                let assessment=assess_capture(&packet,&capture);
                if assessment.read{"read"}else{"partial"}
            }else{"partial"};
            let source_ids=packet["source_ids"].as_array().cloned().unwrap_or_default()
                .iter().filter_map(|v|v.as_str().map(str::to_owned)).collect::<Vec<_>>();
            let raw_id=crate::morning_w1::save(&tx,&day,&group,packet["url"].as_str().unwrap_or_default(),
                &source_ids.join("、"),capture["observed_at"].as_str().unwrap_or(&at),
                "managed_chrome",disposition,&raw).map_err(anyhow::Error::from)?;
            let mut receipt=json!({"outcome":outcome,"reason":v["reason"],"detail":v["detail"],
                "finished_at":at,"raw":raw_id.clone()});
            if outcome=="capture"{
                let applied=apply_capture(&tx,id,&day,&group,&packet,&capture,&raw_id,&at).map_err(|e|no(&e.to_string()))?;
                receipt["group_update"]=applied["group_update"].clone();
                receipt["render"]=applied["render"].clone();
            }
            let job_state=if outcome=="capture"{"received"}else{"failed"};
            tx.execute("UPDATE w1_render_jobs SET state=?2,finished_at=?3,receipt=?4 WHERE id=?1",
                params![id,job_state,at,receipt.to_string()]).map_err(anyhow::Error::from)?;
            event(&tx,Some(id),"finished",&json!({"outcome":outcome,"group_update":receipt["group_update"]}))?;
            json!({"ok":true,"id":id,"receipt":receipt})
        },
        "summary"=>{
            let day=v["day"].as_str().filter(|s|s.len()==10).unwrap_or_default();
            crate::valid_day(day)?;
            let mut st=tx.prepare("SELECT id,group_id,url,state,claimed_at,finished_at,due_at,deadline,receipt
                FROM w1_render_jobs WHERE day=?1 ORDER BY id").map_err(anyhow::Error::from)?;
            let rows=st.query_map([day],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"group_id":r.get::<_,String>(1)?,
                "url":r.get::<_,String>(2)?,"state":r.get::<_,String>(3)?,"claimed_at":r.get::<_,Option<String>>(4)?,
                "finished_at":r.get::<_,Option<String>>(5)?,"due_at":r.get::<_,String>(6)?,"deadline":r.get::<_,String>(7)?,
                "receipt":r.get::<_,Option<String>>(8)?.and_then(|s|serde_json::from_str::<Value>(&s).ok())})))
                .map_err(anyhow::Error::from)?;
            let jobs=rows.collect::<rusqlite::Result<Vec<_>>>().map_err(anyhow::Error::from)?;
            json!({"day":day,"lane":LANE,"jobs":jobs})
        },
        _=>return Err(no("未知动作")),
    };
    tx.commit().map_err(anyhow::Error::from)?;
    meter.committed();
    Ok(Json(response))
}

#[cfg(test)]
mod tests{
    use super::*;
    use axum::{extract::Path as Route,http::{header,HeaderMap,HeaderValue}};
    use std::{fs,sync::Arc};

    static LOCK:std::sync::Mutex<()>=std::sync::Mutex::new(());
    const TOKEN:&str="w1-render-test-token";
    const DAY:&str="2026-12-28";
    const GROUP:&str="g-shell";
    const URL:&str="https://console.example.com/pricing";

    fn headers(token:Option<&str>)->HeaderMap{
        let mut h=HeaderMap::new();
        h.insert(header::HOST,HeaderValue::from_static("127.0.0.1:8774"));
        h.insert(header::ORIGIN,HeaderValue::from_static("http://127.0.0.1:8774"));
        if let Some(token)=token{h.insert("x-ym-extension-pairing",HeaderValue::from_str(token).unwrap());}
        h
    }
    fn browser()->Value{json!({"engine":"chrome","instance_id":"managed-chrome","profile_id":"managed-chrome-profile"})}

    fn fixture(execution:crate::morning_w1::Execution)->Arc<App>{
        let unique=format!("ym-w1-render-test-{}-{}",std::process::id(),chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default());
        let dir=std::env::temp_dir().join(unique);
        fs::create_dir_all(dir.join("docs")).unwrap();
        let mut base=(*crate::finish_entry_tests::test_app()).clone();
        base.db=dir.join("ops.sqlite3");
        base.docs=dir.join("docs");
        base.w1=execution;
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

    fn shell_html()->&'static str{
        "<html><head><title>Example</title><script src=\"/app.js\"></script></head><body><div id=\"root\"></div></body></html>"
    }
    fn substantive_html()->String{
        format!("<html><head><title>Example Pricing</title><script>bootstrap()</script></head><body>{}</body></html>","公开价格、套餐、免费额度与官方说明。".repeat(12))
    }

    fn seed_group(app:&Arc<App>,day:&str,group:&str,body:&[u8],markers:&[&str],outcome:&str,reader:&str,status:i64,reason:&str)->(Value,String){
        let c=crate::connection(&app.db).unwrap();
        let url=if group==GROUP{URL.to_owned()}else{format!("https://console.example.com/{group}")};
        let material=crate::morning_w1::save(&c,day,group,&url,"src-shell",DAY,"native","partial",body).unwrap();
        let result=json!({"outcome":outcome,"reader_state":reader,"http_status":status,"reason":reason,
            "started_at":DAY,"observed_at":DAY,"request_sent":true,"original":material,
            "source_ids":["src-shell"],"recipient":"采集","mode":"native"});
        let release=json!({"release_sha256":"auth-test","markers":markers,"marker_bootstrap":markers.is_empty()});
        c.execute("INSERT INTO w1_groups(day,id,url,origin,queued_ids,archive_ids,eligible,state,release,claimed_at,started_at,result)
            VALUES(?1,?2,?3,'console.example.com','[\"src-shell\"]','[]',1,'settled',?4,?5,?5,?6)",
            params![day,group,url,release.to_string(),DAY,result.to_string()]).unwrap();
        (result,material)
    }

    async fn post(app:&Arc<App>,h:HeaderMap,body:Value)->ApiResult<Json<Value>>{
        apply(State(app.clone()),h,Json(body)).await
    }

    fn capture(group:&str,text:String,title:&str)->Value{
        json!({"schema":CAPTURE_SCHEMA,"group_id":group,"initial_url":URL,"final_url":URL,
            "observed_at":chrono::Utc::now().to_rfc3339(),"readonly":true,"title":title,
            "http_status":200,"rendered_text":text,"rendered_html":"<html><body>rendered</body></html>"})
    }

    #[tokio::test]
    async fn managed_render_claim_finish_upgrades_js_shell_to_read_and_finish_is_idempotent(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture(crate::morning_w1::Execution::Native);
        let (result,static_material)=seed_group(&app,DAY,GROUP,shell_html().as_bytes(),&["Example Pricing"],"partial","partial",200,"标记缺失且静态正文不足或像错误页");
        let c=crate::connection(&app.db).unwrap();
        let id=enqueue_static_shell(&c,DAY,GROUP,URL,&["Example Pricing".into()],&["src-shell".into()],"auth-test",&result).unwrap().unwrap();
        drop(c);
        let next=post(&app,headers(Some(TOKEN)),json!({"action":"next"})).await.unwrap().0;
        assert_eq!(next["job"]["id"],json!(id));
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await;
        assert!(claim.is_ok(),"领取失败: {:?}",claim.err().map(|e|e.1));
        let job=claim.unwrap().0["job"].clone();
        assert_eq!(job["packet"]["schema"],json!(REQUEST_SCHEMA));
        assert_eq!(job["packet"]["readonly"],json!(true));
        assert_eq!(job["packet"]["static_evidence"]["material"],json!(static_material));
        let text="Example Pricing 官方价格页，包含套餐、免费额度、计费方式、控制台说明和购买入口。".repeat(4);
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":job["lease"],"browser":browser(),
            "outcome":"capture","capture":capture(GROUP,text,"Example Pricing")})).await;
        assert!(finish.is_ok(),"交回失败: {:?}",finish.err().map(|e|e.1));
        assert_eq!(finish.unwrap().0["receipt"]["group_update"],json!("read"));
        let c=crate::connection(&app.db).unwrap();
        let (outcome,reader_state,original,mode):(String,String,String,String)=c.query_row(
            "SELECT json_extract(result,'$.outcome'),json_extract(result,'$.reader_state'),json_extract(result,'$.original'),json_extract(result,'$.mode')
             FROM w1_groups WHERE day=?1 AND id=?2",params![DAY,GROUP],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).unwrap();
        assert_eq!(outcome,"read");
        assert_eq!(reader_state,"captured");
        assert_ne!(original,static_material);
        assert_eq!(mode,"managed_chrome");
        let render_outcome:String=c.query_row("SELECT json_extract(result,'$.render.outcome') FROM w1_groups WHERE day=?1 AND id=?2",params![DAY,GROUP],|r|r.get(0)).unwrap();
        assert_eq!(render_outcome,"read");
        let materials:i64=c.query_row("SELECT COUNT(*) FROM w1_materials WHERE day=?1 AND group_id=?2 AND mode='managed_chrome'",params![DAY,GROUP],|r|r.get(0)).unwrap();
        assert_eq!(materials,1);
        let second=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":job["lease"],"browser":browser(),
            "outcome":"capture","capture":capture(GROUP,"重复回执".repeat(30),"Example Pricing")})).await.unwrap().0;
        assert_eq!(second["idempotent"],json!(true));
        let materials_after:i64=c.query_row("SELECT COUNT(*) FROM w1_materials WHERE day=?1 AND group_id=?2 AND mode='managed_chrome'",params![DAY,GROUP],|r|r.get(0)).unwrap();
        assert_eq!(materials_after,1,"重复 finish 不得新增原件或二次入账");
    }

    #[tokio::test]
    async fn protective_or_non_shell_results_are_never_manual_render_candidates(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture(crate::morning_w1::Execution::Native);
        seed_group(&app,DAY,"g-challenge",shell_html().as_bytes(),&[],"partial","challenge",200,"标记缺失且静态正文不足或像错误页");
        seed_group(&app,DAY,"g-403",shell_html().as_bytes(),&[],"denied","denied",403,"HTTP 403，已停止同域后续读取");
        seed_group(&app,DAY,"g-substantive",substantive_html().as_bytes(),&[],"partial","partial",200,"标记缺失且静态正文不足或像错误页");
        seed_group(&app,DAY,"g-404",shell_html().as_bytes(),&[],"not_read","http_not_read",404,"未重试或跟随跳转");
        seed_group(&app,DAY,"g-transport",shell_html().as_bytes(),&[],"transport_failed","transport_failed",0,"DNS 或 TLS 传输失败");
        let mut c=crate::connection(&app.db).unwrap();
        for group in ["g-challenge","g-403","g-substantive","g-404","g-transport"]{
            let out=enqueue_groups(&mut c,DAY,&[group.into()],"采集","测试保护性停点不得进入渲染通道");
            assert!(out.is_err(),"{group} 不应成为渲染候选");
        }
        let jobs:i64=c.query_row("SELECT COUNT(*) FROM w1_render_jobs",[],|r|r.get(0)).unwrap();
        assert_eq!(jobs,0);
    }

    #[tokio::test]
    async fn failed_render_keeps_partial_and_can_be_manually_requeued_once(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let app=fixture(crate::morning_w1::Execution::Native);
        let (result,_)=seed_group(&app,DAY,GROUP,shell_html().as_bytes(),&[],"partial","partial",200,"标记缺失且静态正文不足或像错误页");
        let id={
            let c=crate::connection(&app.db).unwrap();
            enqueue_static_shell(&c,DAY,GROUP,URL,&[],&["src-shell".into()],"auth-test",&result).unwrap().unwrap()
        };
        let claim=post(&app,headers(Some(TOKEN)),json!({"action":"claim","id":id,"browser":browser()})).await.unwrap().0;
        let finish=post(&app,headers(Some(TOKEN)),json!({"action":"finish","id":id,"lease":claim["job"]["lease"],"browser":browser(),
            "outcome":"failed","reason":"w1_render_hydration_timeout"})).await;
        assert!(finish.is_ok(),"失败交回失败: {:?}",finish.err().map(|e|e.1));
        let mut c=crate::connection(&app.db).unwrap();
        let outcome:String=c.query_row("SELECT json_extract(result,'$.outcome') FROM w1_groups WHERE day=?1 AND id=?2",params![DAY,GROUP],|r|r.get(0)).unwrap();
        assert_eq!(outcome,"partial","渲染失败不得伪造 read 或覆盖原静态回执");
        let requeue=enqueue_groups(&mut c,DAY,&[GROUP.into()],"采集","测试渲染失败后的有界人工补跑").unwrap();
        assert_eq!(requeue["queued"][0]["job_id"],json!(id));
        assert_eq!(requeue["queued"][0]["requeued"],json!(true));
        let duplicate=enqueue_groups(&mut c,DAY,&[GROUP.into()],"采集","重复补跑必须幂等返回在途单").unwrap();
        assert_eq!(duplicate["already_active"][0]["job_id"],json!(id));
        let past=(chrono::Utc::now()-chrono::Duration::minutes(1)).to_rfc3339();
        c.execute("UPDATE w1_render_jobs SET deadline=?1 WHERE id=?2",params![past,id]).unwrap();
        settle_expired(&c,&chrono::Utc::now().to_rfc3339()).unwrap();
        let state:String=c.query_row("SELECT state FROM w1_render_jobs WHERE id=?1",[id],|r|r.get(0)).unwrap();
        assert_eq!(state,"undelivered");
        let automatic=enqueue_static_shell(&c,DAY,GROUP,URL,&[],&["src-shell".into()],"auth-test",&result).unwrap();
        assert_eq!(automatic,Some(id),"静态修复重读同一 shell 时终态渲染单应幂等重排");
        let state:String=c.query_row("SELECT state FROM w1_render_jobs WHERE id=?1",[id],|r|r.get(0)).unwrap();
        assert_eq!(state,"queued");
    }

    #[tokio::test]
    async fn morning_w1_render_action_is_the_manual_repair_entry(){
        let _guard=LOCK.lock().unwrap_or_else(|e|e.into_inner());
        let day=DAY;
        let app=fixture(crate::morning_w1::Execution::Native);
        seed_group(&app,day,GROUP,shell_html().as_bytes(),&[],"partial","partial",200,"标记缺失且静态正文不足或像错误页");
        let action=crate::morning_w1::Action::Render{groups:vec![GROUP.into()],actor:"采集".into(),reason:"通过 W1 工单入口补跑静态 JS shell 渲染".into()};
        let out=crate::morning_w1::apply(State(app.clone()),Route(day.to_owned()),headers(None),Json(action)).await;
        assert!(out.is_ok(),"W1 render action 失败: {:?}",out.err().map(|e|e.1));
        let c=crate::connection(&app.db).unwrap();
        let jobs:i64=c.query_row("SELECT COUNT(*) FROM w1_render_jobs WHERE day=?1 AND group_id=?2 AND state='queued'",params![day,GROUP],|r|r.get(0)).unwrap();
        assert_eq!(jobs,1);
    }

    fn render_packet(group:&str,url:&str)->Value{
        json!({"schema":REQUEST_SCHEMA,"group_id":group,"url":url,"markers":[]})
    }
    fn render_capture(group:&str,initial:&str,final_url:&str,title:&str,text:&str,stop:Value)->Value{
        json!({"schema":CAPTURE_SCHEMA,"group_id":group,"initial_url":initial,"final_url":final_url,
            "observed_at":DAY,"readonly":true,"title":title,"http_status":200,
            "rendered_text":text,"rendered_html":"<html><body>rendered</body></html>","stop":stop})
    }

    #[test]
    fn content_with_login_mentions_and_cross_host_redirect_are_read(){
        let p=render_packet("g-coupon","https://console.teleai.com.cn/model-service-web/coupon");
        let body="Tokens 资源包券 免费资源包券将发放至您的平台账号 限时领取 您的专属模型 Tokens 资源包券 活动已结束 领取说明 核销方式：领券后在PC端登录天翼开放平台开通管理，用券核销后即可0元购买。".repeat(3);
        let c=render_capture("g-coupon","https://console.teleai.com.cn/model-service-web/coupon","https://console.teleai.com.cn/model-service-web/coupon","天翼AI开放平台",&body,Value::Null);
        let read=assess_capture(&p,&c);
        assert!(read.read,"正文顺带出现登录字样不应误判登录墙: {:?}",read.reason);
        assert_eq!(read.reader_state,"captured_bootstrap");
        let p2=render_packet("g-mimo","https://platform.xiaomimimo.com/");
        let body2="Token Plan 透明、超值、耐用的订阅计划 Pro、Max 限时开放支持 UltraSpeed 极速模型 个人版 团队版 连续包月 首购优惠 连续包年 88 折".repeat(4);
        let c2=render_capture("g-mimo","https://platform.xiaomimimo.com/","https://mimo.mi.com/platform/token-plan","Xiaomi MiMo 开放平台",&body2,Value::Null);
        let redirected=assess_capture(&p2,&c2);
        assert!(redirected.read,"官方 HTTPS 跳转后的实质正文应入账: {:?}",redirected.reason);
        let login=render_capture("g-login","https://console.example.com/x","https://console.example.com/login","登录",&"登录 请输入手机号 密码 验证码 登录 ".repeat(8),json!({"reason":"login"}));
        let blocked=assess_capture(&render_packet("g-login","https://console.example.com/x"),&login);
        assert!(!blocked.read);
        assert_eq!(blocked.reader_state,"challenge");
    }
}
