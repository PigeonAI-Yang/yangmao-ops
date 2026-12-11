//! 扩展名单采集影子车道（item 250 双跑对照面）。
//!
//! 与 x_list_intake（权威车道）同一台串行执行机、同一 protocol 形状，但全部
//! 状态落在独立的表族与材料目录：
//!   权威: x_list_intake_jobs  + docs/sources/x/raw/       → 消费链唯一权威
//!   影子: x_list_shadow_jobs  + docs/sources/x/raw-shadow/ → 只进对照，不进消费
//! 影子车道绝不触碰权威表，因此 yangmao-x-morning.py 的 dispatch_owner 互斥闸
//! 不受影子单影响，双跑期间权威通道的供给地位不变。
//!
//! 授单方式的根本差异：权威车道靠原岗逐日人工签交（12-05 断供的死因）；
//! 影子车道由服务端时钟按班次自动授单，授单前必查业务窗口状态——
//! 车道总开关关闭、账户级停点在场、或本业务日晨班覆盖已收口确认（晨班单）
//! 时不授单。授单节奏与窗口形状全部配置化存 x_list_shadow_config。
use super::{archived, QUEUE};
use super::x_lists::{business_day,intake_packet,stop_scope};
use crate::{invalid,ApiResult,App};
use axum::{extract::State,http::{HeaderMap,StatusCode},Json};
use rusqlite::{params,Connection,OptionalExtension};
use serde_json::{json,Value};
use std::fs;
use std::sync::Arc;

pub(crate) const INTAKE_GAP_SECONDS:u64=90;
const LIGHT_DEPTH_HOURS:i64=4;

fn no(m:&str)->crate::ApiError{invalid(StatusCode::CONFLICT,m)}
fn beijing()->chrono::FixedOffset{chrono::FixedOffset::east_opt(28800).unwrap()}

pub(crate) fn shadow_schema(c:&Connection)->anyhow::Result<()>{
    c.execute_batch("CREATE TABLE IF NOT EXISTS x_list_shadow_jobs(
      id INTEGER PRIMARY KEY,day TEXT NOT NULL,list_id TEXT NOT NULL,shift TEXT NOT NULL,
      actor TEXT NOT NULL,package TEXT NOT NULL,state TEXT NOT NULL,granted_at TEXT NOT NULL,
      due_at TEXT NOT NULL,deadline TEXT NOT NULL,claimed_at TEXT,lease TEXT,receipt TEXT,
      file_name TEXT,finished_at TEXT,visibility_wait TEXT,
      UNIQUE(day,list_id,shift));
      CREATE TABLE IF NOT EXISTS x_list_shadow_lane(
        day TEXT PRIMARY KEY,hold_until TEXT NOT NULL,reason TEXT NOT NULL,
        job_id INTEGER,set_at TEXT NOT NULL,cleared TEXT);
      CREATE TABLE IF NOT EXISTS x_list_shadow_config(
        key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS x_list_shadow_events(
        id INTEGER PRIMARY KEY,at TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL);")?;
    // 配置种子：车道默认关闭——自动授单的启用是操作岗的一次显式动作，
    // 不是部署副作用。时刻按北京时间写死默认，与 legacy ROUNDS 对齐。
    let now=chrono::Utc::now().to_rfc3339();
    for (key,value) in [
        ("enabled","0"),
        ("shift_morning","07:30"),
        ("shift_midday","12:30"),
        ("shift_evening","21:30"),
        ("light_depth_hours","4"),
    ]{
        c.execute("INSERT OR IGNORE INTO x_list_shadow_config VALUES(?1,?2,?3)",params![key,value,now])?;
    }
    Ok(())
}

fn config_get(tx:&Connection,key:&str)->anyhow::Result<Option<String>>{
    Ok(tx.query_row("SELECT value FROM x_list_shadow_config WHERE key=?1",[key],|r|r.get(0)).optional()?)
}
fn config_enabled(tx:&Connection)->anyhow::Result<bool>{
    Ok(config_get(tx,"enabled")?.as_deref()==Some("1"))
}
fn event(tx:&Connection,kind:&str,detail:&Value)->anyhow::Result<()>{
    tx.execute("INSERT INTO x_list_shadow_events(at,kind,detail) VALUES(?1,?2,?3)",
        params![chrono::Utc::now().to_rfc3339(),kind,detail.to_string()])?;
    Ok(())
}

// 拒授事件去重（CTO msg_a307de0d7745 机械规格）：同一 (reason,shift,business_day)
// 三元组在日级别只落一行——tick 高频无害，事件落账必须有转移语义不是心跳语义。
// 实现=以 detail 全等匹配当日已落行；原因状态翻转（detail 变化）天然放行为新行。
fn event_once_daily(tx:&Connection,kind:&str,detail:&Value,day:&str)->anyhow::Result<()>{
    let already:bool=tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM x_list_shadow_events WHERE kind=?1 AND detail=?2 AND substr(at,1,10)=?3)",
        params![kind,detail.to_string(),day],|r|r.get(0)).unwrap_or(false);
    if !already{event(tx,kind,detail)?}
    Ok(())
}

fn lane_hold(tx:&Connection,at:&str)->anyhow::Result<Option<Value>>{
    let row=tx.query_row("SELECT day,hold_until,reason,job_id,set_at FROM x_list_shadow_lane
        WHERE cleared IS NULL AND julianday(hold_until)>julianday(?1) ORDER BY set_at DESC LIMIT 1",
        [at],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
            r.get::<_,Option<i64>>(3)?,r.get::<_,String>(4)?))).optional()?;
    Ok(row.map(|(day,until,reason,job,set)|json!({"day":day,"hold_until":until,"reason":reason,"job_id":job,"set_at":set})))
}

fn record_account_hold(tx:&Connection,day:&str,job:i64,reason:&str,at:&str)->anyhow::Result<()>{
    let end=chrono::NaiveDate::parse_from_str(day,"%Y-%m-%d")
        .map_err(|e|anyhow::anyhow!("业务日格式错误:{e}"))?+chrono::Duration::days(1);
    let until=format!("{end}T07:30:00+08:00");
    tx.execute("INSERT INTO x_list_shadow_lane VALUES(?1,?2,?3,?4,?5,NULL)
        ON CONFLICT(day) DO UPDATE SET hold_until=excluded.hold_until,reason=excluded.reason,
        job_id=excluded.job_id,set_at=excluded.set_at,cleared=NULL",
        params![day,until,reason,job,at])?;
    Ok(())
}

fn settle_expired(tx:&Connection,at:&str)->anyhow::Result<u64>{
    let mut st=tx.prepare("SELECT id,state,lease,claimed_at,visibility_wait FROM x_list_shadow_jobs
        WHERE state IN ('queued','claimed','capturing') AND julianday(deadline)<=julianday(?1)")?;
    let rows=st.query_map([at],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
        r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut settled=0;
    for (id,state,lease,claimed,wait) in rows{
        let wait=wait.and_then(|value|serde_json::from_str::<Value>(&value).ok());
        let reason=if state=="queued"{"window_closed_before_claim"}
            else if wait.as_ref().is_some_and(|v|v["status"]=="waiting"){"window_closed_while_waiting_for_visibility"}
            else{"claim_expired_without_receipt"};
        let receipt=json!({"outcome":"undelivered","reason":reason,"visibility_wait":wait,
            "settled_at":at,"claimed_at":claimed,
            "lease_evidence":lease.map(|s|format!("{s:.8}")),
            "note":"业务窗口已关闭；原派单、领取记录及租约原样保留，不重授"});
        settled+=tx.execute("UPDATE x_list_shadow_jobs SET state='undelivered',receipt=?2,finished_at=?3
            WHERE id=?1 AND state IN ('queued','claimed','capturing')",
            params![id,receipt.to_string(),at])?;
    }
    Ok(settled as u64)
}

fn recent_delivery(c:&Connection,at:&str)->anyhow::Result<bool>{
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM x_list_shadow_jobs WHERE state IN ('received','failed')
      AND julianday(finished_at)>julianday(?1,?2))",
      params![at,format!("-{INTAKE_GAP_SECONDS} seconds")],|r|r.get(0))?)
}

fn next_queue_entry(c:&Connection,at:&str)->anyhow::Result<Option<i64>>{
    Ok(c.query_row("SELECT id FROM x_list_shadow_jobs WHERE state='queued'
        AND julianday(due_at)<=julianday(?1) AND julianday(deadline)>julianday(?1)
        ORDER BY julianday(due_at),due_at,id LIMIT 1",[at],|r|r.get(0)).optional()?)
}

// 影子车道自己的覆盖账本：与权威 ledger 同构但扫描 raw-shadow/，只取
// morning 班的边界证明（文件名含 -morning-）。漏采回补的窗口起点从这里起算。
fn shadow_ledger(app:&App,day:&str,list:&str)->anyhow::Result<(Option<String>,Option<String>)>{
    let root=app.docs.join("sources/x/raw-shadow");
    let dir=match root.canonicalize(){Ok(p)=>p,Err(_)=>return Ok((None,None))};
    let today=chrono::NaiveDate::parse_from_str(day,"%Y-%m-%d")
        .map_err(|_|anyhow::anyhow!("业务日格式错误"))?;
    let oldest=today.checked_sub_signed(chrono::Duration::days(7)).unwrap_or(today);
    let suffix=format!("-list-{list}-morning-");
    let mut intervals=Vec::new();
    for entry in fs::read_dir(&dir)?.flatten(){
        let name=entry.file_name().to_string_lossy().into_owned();
        if !name.get(10..).is_some_and(|s|s.starts_with(&suffix)&&s.ends_with(".json"))
            || !entry.file_type().is_ok_and(|t|t.is_file()){continue}
        let Some(file_day)=name.get(..10)else{continue};
        let Ok(date)=chrono::NaiveDate::parse_from_str(file_day,"%Y-%m-%d")else{continue};
        if date<oldest || date>today{continue}
        let cutoff=format!("{file_day}T07:30:00+08:00");
        let Ok((_bytes,v))=archived(&dir,&entry.path())else{continue};
        let Some((_,Some(from)))=crate::window::inspect_x_window(&v,file_day,&cutoff,list)else{continue};
        let end=chrono::DateTime::parse_from_rfc3339(&cutoff)?;
        intervals.push((from,end,name));
    }
    intervals.sort_unstable();
    let mut coverage=None;
    for (from,end,name) in intervals{
        match coverage.as_ref(){
            None=>coverage=Some((end,name)),
            Some((prior,_)) if from>*prior=>break,
            Some((prior,_)) if end>*prior=>coverage=Some((end,name)),
            _=>{}
        }
    }
    Ok(coverage.map_or((None,None),|(end,name)|(Some(end.to_rfc3339()),Some(name))))
}

// 业务日已确认收口后，晨班覆盖性采集对本业务日的写班意义已失——影子车道
// 与权威补采同口径：当日 intake_closeout confirmed 即不再授 morning 单。
fn closeout_confirmed(tx:&Connection,day:&str)->anyhow::Result<bool>{
    Ok(tx.query_row("SELECT EXISTS(SELECT 1 FROM intake_closeouts WHERE business_day=?1 AND confirmed_at IS NOT NULL)",
        [day],|r|r.get(0)).unwrap_or(false))
}

struct ShiftSpec{name:&'static str,hour_key:&'static str,default_time:&'static str,lists:usize}
const SHIFTS:[ShiftSpec;3]=[
    ShiftSpec{name:"morning",hour_key:"shift_morning",default_time:"07:30",lists:6},
    ShiftSpec{name:"midday",hour_key:"shift_midday",default_time:"12:30",lists:3},
    ShiftSpec{name:"evening",hour_key:"shift_evening",default_time:"21:30",lists:4},
];

// 服务端时钟自动授单：每个写 tick 评估一次三班。班次时刻过后且当班未授
// （unique(day,list_id,shift) 逐单幂等挡）即插入 queued 单；执行位由
// next/claim 的串行条件自然排序，绝不并发。每一次授与跳都留事件。
pub(crate) fn tick(app:&App)->anyhow::Result<()>{
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let now=chrono::Utc::now();let at=now.to_rfc3339();
    settle_expired(&tx,&at)?;
    if !config_enabled(&tx)?{tx.commit()?;return Ok(());}
    if !crate::task_admin::dispatch_enabled(&tx,"x-intake")?{
        let day0=business_day(&now);
        event_once_daily(&tx,"grant_skipped",&json!({"reason":"x-intake channel disabled"}),&day0)?;
        tx.commit()?;return Ok(());
    }
    if lane_hold(&tx,&at)?.is_some(){tx.commit()?;return Ok(());}
    let day=business_day(&now);
    let date=chrono::NaiveDate::parse_from_str(&day,"%Y-%m-%d")?;
    let closeout=closeout_confirmed(&tx,&day)?;
    for spec in SHIFTS.iter(){
        let t=config_get(&tx,spec.hour_key)?.unwrap_or_else(||spec.default_time.into());
        let depth=config_get(&tx,"light_depth_hours")?.and_then(|v|v.parse::<i64>().ok()).unwrap_or(LIGHT_DEPTH_HOURS);
        let shift_dt=chrono::NaiveTime::parse_from_str(&t,"%H:%M").ok()
            .and_then(|time|date.and_time(time).and_local_timezone(beijing()).single());
        let Some(shift_dt)=shift_dt else{continue};
        let shift_utc=shift_dt.with_timezone(&chrono::Utc);
        if now<shift_utc{continue}
        // 业务窗口门：晨班覆盖件在收口确认后不再授（业务窗口对写班已关）。
        if spec.name=="morning"&&closeout{
            event_once_daily(&tx,"grant_skipped",&json!({"shift":"morning","day":day,"reason":"business_window_closed_closeout_confirmed"}),&day)?;
            continue
        }
        let end=shift_dt.to_rfc3339();
        let deadline_dt=shift_utc+chrono::Duration::hours(24);
        if now>=deadline_dt{continue}
        for list in QUEUE.iter().filter(|s|s.1=="x").take(spec.lists){
            let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_list_shadow_jobs WHERE day=?1 AND list_id=?2 AND shift=?3)",
                params![day,list.0,spec.name],|r|r.get(0))?;
            if exists{continue}
            let (start,receipt)=if spec.name=="morning"{
                let (proven,receipt)=shadow_ledger(app,&day,list.0)?;
                // 无证明时的回退深度如实偏离权威车道：权威负供给责任，断供时
                // 回补 7 天是业务义务；影子只进对照不进消费，回补 7 天买不到
                // 任何对照价值，反而独占串行执行机数小时挤掉权威单。影子无证明
                // 时回退 24h——与权威连续供单后的常态晨窗同量级，对照可对齐。
                (proven.unwrap_or_else(||(shift_dt-chrono::Duration::hours(24)).to_rfc3339()),receipt)
            }else{
                let start_dt=shift_dt-chrono::Duration::hours(if depth>0{depth}else{LIGHT_DEPTH_HOURS});
                (start_dt.to_rfc3339(),None)
            };
            let mut packet=intake_packet(&day,list,&start,&end,receipt.as_deref());
            packet["window"]["shift"]=json!(spec.name);
            let deadline=deadline_dt.to_rfc3339();
            let due=now.to_rfc3339();
            let changed=tx.execute("INSERT OR IGNORE INTO x_list_shadow_jobs(day,list_id,shift,actor,package,state,granted_at,due_at,deadline)
                VALUES(?1,?2,?3,'server-clock',?4,'queued',?5,?6,?7)",
                params![day,list.0,spec.name,packet.to_string(),at,due,deadline])?;
            if changed==1{
                event(&tx,"granted",&json!({"job_id":tx.last_insert_rowid(),"list_id":list.0,
                    "shift":spec.name,"day":day,"start":start,"end":end,"due_at":due}))?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}
pub(crate) async fn shadow_apply(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Json<Value>>{
    const EXTENSION_ACTIONS:[&str;4]=["next","claim","visibility","finish"];
    let action_field=v["action"].as_str().unwrap_or("");
    if EXTENSION_ACTIONS.contains(&action_field){
        crate::extension_jobs::host_or_paired(&app,&h)?;
    }else{
        crate::same_host(&app,&h)?;
    }
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|e|anyhow::Error::from(e))?;
    let now=chrono::Utc::now();let at=now.to_rfc3339();
    settle_expired(&tx,&at)?;
    let action=v["action"].as_str().unwrap_or("");
    let response=match action{
        "configure"=>{
            // 操作岗的唯一控制面：车道开关与班次时刻。每次变更留事件。
            let actor=v["actor"].as_str().unwrap_or("").trim().to_string();
            if actor.is_empty(){return Err(no("配置需要办理人"))}
            let mut changed=Vec::new();
            for key in ["enabled","shift_morning","shift_midday","shift_evening","light_depth_hours"]{
                if let Some(value)=v[key].as_str(){
                    let old=config_get(&tx,key)?.unwrap_or_default();
                    tx.execute("INSERT INTO x_list_shadow_config VALUES(?1,?2,?3)
                        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
                        params![key,value,at]).map_err(anyhow::Error::from)?;
                    changed.push(json!({"key":key,"from":old,"to":value}));
                }
            }
            if changed.is_empty(){return Err(no("没有可识别的配置项"))}
            event(&tx,"configured",&json!({"actor":actor,"changed":changed}))?;
            json!({"ok":true,"changed":changed})
        },
        "status"=>{
            let cfg={
                let mut out=serde_json::Map::new();
                for key in ["enabled","shift_morning","shift_midday","shift_evening","light_depth_hours"]{
                    out.insert(key.into(),json!(config_get(&tx,key)?.unwrap_or_default()));
                }
                Value::Object(out)
            };
            json!({"config":cfg,"channel_enabled":crate::task_admin::dispatch_enabled(&tx,"x-intake")?,
                "lane_hold":lane_hold(&tx,&at)?})
        },
        "clear_hold"=>{
            let actor=v["actor"].as_str().unwrap_or("").trim().to_string();
            if actor.is_empty(){return Err(no("解除持有需要办理人"))}
            let day=v["day"].as_str().unwrap_or("");
            let changed=tx.execute("UPDATE x_list_shadow_lane SET cleared=?2 WHERE day=?1 AND cleared IS NULL",
                params![day,at]).map_err(anyhow::Error::from)?;
            event(&tx,"hold_cleared",&json!({"actor":actor,"day":day,"changed":changed}))?;
            json!({"cleared":changed})
        },
        "next"=>{
            if !config_enabled(&tx)?||!crate::task_admin::dispatch_enabled(&tx,"x-intake").map_err(|e|anyhow::Error::from(e))?{
                json!({"job":null,"channel_enabled":false})
            }else if let Some(hold)=lane_hold(&tx,&at)?{
                json!({"job":null,"channel_enabled":true,"lane_hold":hold})
            }else if recent_delivery(&tx,&at)?{
                json!({"job":null})
            }else{
                let busy:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_list_shadow_jobs
                    WHERE state IN ('claimed','capturing') AND julianday(deadline)>julianday(?1))",
                    [at.as_str()],|r|r.get(0)).map_err(|e|anyhow::Error::from(e))?;
                let id=if busy{None}else{next_queue_entry(&tx,&at)?};
                match id{
                    Some(id)=>json!({"job":{"id":id}}),
                    None=>json!({"job":null}),
                }
            }
        },
        "claim"=>{
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            if !config_enabled(&tx)?||!crate::task_admin::dispatch_enabled(&tx,"x-intake").map_err(|e|anyhow::Error::from(e))?{
                return Err(no("名单影子车道已暂停，不能领取"));
            }
            if let Some(hold)=lane_hold(&tx,&at)?{
                return Err(no(&format!("账户级停点未解除（{}），不能领取",
                    hold["reason"].as_str().unwrap_or("unknown"))))
            }
            let busy:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_list_shadow_jobs
                WHERE state IN ('claimed','capturing') AND id<>?1 AND julianday(deadline)>julianday(?2))",
                params![id,at],|r|r.get(0)).map_err(|e|anyhow::Error::from(e))?;
            if busy{return Err(no("另一份名单正在采集，等它交回"))}
            if recent_delivery(&tx,&at)?{return Err(no("上一份采集刚交回，间隔未满，稍后再领"))}
            if next_queue_entry(&tx,&at)?!=Some(id){return Err(no("这份采集单尚未轮到，未领取"));}
            let lease:String=tx.query_row("SELECT lower(hex(randomblob(16)))",[],|r|r.get(0)).map_err(|e|anyhow::Error::from(e))?;
            let changed=tx.execute("UPDATE x_list_shadow_jobs SET state='claimed',claimed_at=?2,lease=?3
                WHERE id=?1 AND state='queued' AND julianday(deadline)>julianday(?2)
                AND julianday(due_at)<=julianday(?2)",
                params![id,at,lease]).map_err(|e|anyhow::Error::from(e))?;
            if changed!=1{return Err(no("这份采集单不在可领取状态"))}
            let (package,due_at,deadline):(String,String,String)=tx.query_row(
                "SELECT package,due_at,deadline FROM x_list_shadow_jobs WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(|e|anyhow::Error::from(e))?;
            let packet:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
            json!({"job":{"id":id,"lease":lease,"packet":packet,"due_at":due_at,"deadline":deadline}})
        },
        "visibility"=>{
            let id=v["id"].as_i64().ok_or_else(||no("缺采集单编号"))?;
            let lease=v["lease"].as_str().filter(|value|value.len()==32).ok_or_else(||no("缺原单租约"))?;
            let phase=v["phase"].as_str().filter(|value|matches!(*value,"before_navigation"|"during_capture"))
                .ok_or_else(||no("未知的可见性检查阶段"))?;
            let status=v["status"].as_str().filter(|value|matches!(*value,"waiting"|"resumed"))
                .ok_or_else(||no("未知的可见性结果"))?;
            let old=tx.query_row("SELECT visibility_wait FROM x_list_shadow_jobs
                WHERE id=?1 AND lease=?2 AND state IN ('claimed','capturing') AND julianday(deadline)>julianday(?3)",
                params![id,lease,at],|r|r.get::<_,Option<String>>(0)).optional().map_err(|e|anyhow::Error::from(e))?
                .ok_or_else(||no("采集单未在办理，不能更新可见性结果"))?;
            let old=old.and_then(|value|serde_json::from_str::<Value>(&value).ok());
            let same_wait=old.as_ref().is_some_and(|v|v["phase"]==phase&&v["status"]=="waiting");
            if status=="resumed"&&!same_wait{return Err(no("没有对应阶段的等待记录"));}
            let since=if same_wait{old.as_ref().and_then(|v|v["since"].as_str()).unwrap_or(&at)}else{&at};
            let evidence=json!({"phase":phase,"status":status,"since":since,"observed_at":at});
            tx.execute("UPDATE x_list_shadow_jobs SET visibility_wait=?2 WHERE id=?1",params![id,evidence.to_string()])
                .map_err(anyhow::Error::from)?;
            json!({"id":id,"visibility_wait":evidence})
        },
        "finish"=>{
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            let lease=v["lease"].as_str().unwrap_or("");
            let row:Option<(String,String,String,String,String,Option<String>)>=tx.query_row("SELECT day,list_id,shift,state,package,visibility_wait
                FROM x_list_shadow_jobs WHERE id=?1 AND lease=?2",params![id,lease],
                |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).optional().map_err(|e|anyhow::Error::from(e))?;
            let Some((day,list_id,shift,state,package,visibility_wait))=row else{return Err(no("采集单或租约不符"))};
            let visibility_wait=visibility_wait.and_then(|value|serde_json::from_str::<Value>(&value).ok());
            if state=="received"{
                let receipt:Option<String>=tx.query_row("SELECT receipt FROM x_list_shadow_jobs WHERE id=?1",
                    [id],|r|r.get(0)).optional().map_err(|e|anyhow::Error::from(e))?.flatten();
                return Ok(Json(json!({"ok":true,"idempotent":true,
                    "receipt":receipt.and_then(|s|serde_json::from_str::<Value>(&s).ok())})));
            }
            if state=="undelivered"||state=="failed"{
                let outcome=v["outcome"].as_str().unwrap_or("unknown");
                let late=json!({"at":at,"outcome":format!("{outcome}_arrived_after_settlement"),
                    "reason":v["reason"].clone(),"state_at_arrival":state,"note":"未落账，未改动原单"});
                tx.execute("UPDATE x_list_shadow_jobs SET receipt=json_set(COALESCE(receipt,'{}'),'$.late_delivery',json(?2)) WHERE id=?1",
                    params![id,late.to_string()]).map_err(|e|anyhow::Error::from(e))?;
                tx.commit().map_err(|e|anyhow::Error::from(e))?;
                return Ok(Json(json!({"ok":false,"late":true,
                    "note":"这份采集单已终结（届满结算或失败），交回未落账；交回事实已记入回执证据"})));
            }
            if state!="claimed"&&state!="capturing"{return Err(no("这份采集单不在交回状态"))}
            let outcome=v["outcome"].as_str().unwrap_or("");
            match outcome{
                "capture"=>{
                    let capture=&v["capture"];
                    if capture.is_null()||capture["posts"].as_array().is_none(){
                        return Err(no("原件格式不符"))
                    }
                    let packet:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
                    let pwin=&packet["window"];
                    let want_url=format!("https://x.com/i/lists/{list_id}");
                    let mut mismatches=Vec::new();
                    if capture["list_url"].as_str()!=Some(want_url.as_str()){
                        mismatches.push(format!("list_url: 单={want_url} 件={}",capture["list_url"].as_str().unwrap_or("缺")));
                    }
                    if capture["morning"]["date"].as_str()!=Some(day.as_str()){
                        mismatches.push(format!("morning.date: 单={day} 件={}",capture["morning"]["date"].as_str().unwrap_or("缺")));
                    }
                    for (key,label) in [("start","morning.start"),("daily_start","morning.daily_start"),("end","morning.end")]{
                        let want=pwin[key].as_str().unwrap_or("");
                        if capture["morning"][key].as_str()!=Some(want){
                            mismatches.push(format!("{label}: 单={want} 件={}",capture["morning"][key].as_str().unwrap_or("缺")));
                        }
                    }
                    if capture["boundary"]["until"].as_str()!=pwin["start"].as_str(){
                        mismatches.push(format!("boundary.until: 单={} 件={}",
                            pwin["start"].as_str().unwrap_or("缺"),capture["boundary"]["until"].as_str().unwrap_or("缺")));
                    }
                    if !mismatches.is_empty(){
                        return Err(no(&format!("捕获账与本单冻结身份不符，未落盘：{}",mismatches.join("；"))))
                    }
                    let pretty=serde_json::to_vec_pretty(capture).map_err(anyhow::Error::from)?;
                    if pretty.len()>16*1024*1024{return Err(no("原件超过 16 MiB，未落盘"))}
                    let sha_full=super::digest(&pretty);
                    let sha=&sha_full[..8];
                    let name=format!("{day}-list-{list_id}-{shift}-{}-{sha}.json",now.format("%H%M%S"));
                    // 影子原件只进 raw-shadow/——消费链（import.rs 按权威表
                    // file_name 与 raw/ 对账）物理上看不见这批文件。
                    let root=app.docs.join("sources/x/raw-shadow");
                    fs::create_dir_all(&root).map_err(anyhow::Error::from)?;
                    let canon_root=root.canonicalize().map_err(anyhow::Error::from)?;
                    if !canon_root.starts_with(app.docs.canonicalize().map_err(anyhow::Error::from)?){
                        return Err(no("名单材料目录不在已登记来源内"))
                    }
                    let path=canon_root.join(&name);
                    let tmp=canon_root.join(format!(".{name}.tmp"));
                    if path.try_exists().map_err(anyhow::Error::from)?{
                        let (existing,_)=archived(&canon_root,&path)?;
                        if existing!=pretty{return Err(no("同名名单原件已存在，保留原件，未覆盖"));}
                    }else{
                        fs::write(&tmp,&pretty).map_err(anyhow::Error::from)?;
                        fs::rename(&tmp,&path).map_err(anyhow::Error::from)?;
                    }
                    // 覆盖证明只对 morning 班求值——轻班深度封顶不构成 24h
                    // 覆盖证据，这是形状决定的不是缺陷。
                    let (window_count,complete)=if shift=="morning"{
                        let cutoff=format!("{day}T07:30:00+08:00");
                        let parsed:Value=serde_json::from_slice(&pretty).map_err(anyhow::Error::from)?;
                        crate::window::inspect_x(&parsed,&day,&cutoff,&list_id)
                            .map(|(posts,done)|(posts.len(),done)).unwrap_or((0,false))
                    }else{
                        let parsed:Value=serde_json::from_slice(&pretty).map_err(anyhow::Error::from)?;
                        (parsed["posts"].as_array().map(|a|a.len()).unwrap_or(0),false)
                    };
                    let parsed:Value=serde_json::from_slice(&pretty).map_err(anyhow::Error::from)?;
                    let cap_reason=parsed["boundary"]["stop_reason"].as_str().unwrap_or("unknown");
                    let cap_scope=stop_scope(cap_reason,&parsed["boundary"]["network_stop_evidence"]);
                    let receipt=json!({"file":name,"source_sha256":sha_full,
                        "window_count":window_count,"boundary_reached":complete,
                        "stop":parsed["boundary"]["stop_reason"].clone(),
                        "stop_scope":cap_scope,"received_at":at,"visibility_wait":visibility_wait});
                    tx.execute("UPDATE x_list_shadow_jobs SET state='received',receipt=?2,file_name=?3,finished_at=?4
                        WHERE id=?1",params![id,receipt.to_string(),name,at])
                        .map_err(|e|anyhow::Error::from(e))?;
                    if cap_scope=="account"{
                        record_account_hold(&tx,&day,id,cap_reason,&at)?;
                    }
                    json!({"ok":true,"receipt":receipt})
                },
                "failed"|"stop"=>{
                    let reason=v["reason"].as_str().unwrap_or("unknown");
                    let detail=&v["detail"];
                    let scope=stop_scope(reason,&detail["network_evidence"]);
                    let receipt=json!({"outcome":outcome,"reason":reason,"detail":detail.clone(),"at":at,"stop_scope":scope,
                        "visibility_wait":visibility_wait});
                    tx.execute("UPDATE x_list_shadow_jobs SET state='failed',receipt=?2,finished_at=?3 WHERE id=?1",
                        params![id,receipt.to_string(),at]).map_err(|e|anyhow::Error::from(e))?;
                    if scope=="account"{
                        record_account_hold(&tx,&day,id,reason,&at)?;
                    }
                    json!({"ok":true,"receipt":receipt})
                },
                _=>return Err(no("交回结果必须是 capture、failed 或 stop")),
            }
        },
        "summary"=>shadow_summary(&app,&tx,&v["day"].as_str().filter(|s|s.len()==10).unwrap_or(
            &chrono::Utc::now().with_timezone(&beijing()).date_naive().to_string()))?,
        "revoke"=>{
            let actor=v["actor"].as_str().unwrap_or("").trim().to_string();
            if actor.is_empty(){return Err(no("撤销需要办理人"))}
            let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
            let row:Option<(String,Option<String>)>=tx.query_row("SELECT state,claimed_at FROM x_list_shadow_jobs WHERE id=?1",
                [id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(|e|anyhow::Error::from(e))?;
            let Some((state,claimed))=row else{return Err(no("采集单不存在"))};
            if !matches!(state.as_str(),"queued"|"claimed"|"capturing"){
                return Err(no("已终结的单不接受撤销"));
            }
            let receipt=json!({"outcome":"revoked","revoked_by":actor,"at":at,"state_at_revoke":state,"claimed_at":claimed});
            tx.execute("UPDATE x_list_shadow_jobs SET state='revoked',receipt=?2,finished_at=?3 WHERE id=?1",
                params![id,receipt.to_string(),at]).map_err(|e|anyhow::Error::from(e))?;
            json!({"revoked":id})
        },
        _=>return Err(no("未知动作")),
    };
    tx.commit().map_err(|e|anyhow::Error::from(e))?;
    Ok(Json(response))
}

fn shadow_summary(app:&App,c:&Connection,day:&str)->ApiResult<Value>{
    let now=chrono::Utc::now();
    let enabled=config_enabled(c).map_err(|e|crate::invalid(StatusCode::INTERNAL_SERVER_ERROR,&e.to_string()))?
        &&crate::task_admin::dispatch_enabled(c,"x-intake").map_err(|e|crate::invalid(StatusCode::INTERNAL_SERVER_ERROR,&e.to_string()))?;
    let hold=lane_hold(c,&now.to_rfc3339()).map_err(|e|crate::invalid(StatusCode::INTERNAL_SERVER_ERROR,&e.to_string()))?;
    let mut lists=Vec::new();
    for list in QUEUE.iter().filter(|s|s.1=="x"){
        let jobs={
            let mut st=c.prepare("SELECT id,shift,state,claimed_at,receipt,due_at,deadline,finished_at,file_name FROM x_list_shadow_jobs
                WHERE day=?1 AND list_id=?2 ORDER BY shift").map_err(|e|crate::invalid(StatusCode::INTERNAL_SERVER_ERROR,&e.to_string()))?;
            let rows=st.query_map(params![day,list.0],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"shift":r.get::<_,String>(1)?,
                "state":r.get::<_,String>(2)?,"claimed_at":r.get::<_,Option<String>>(3)?,
                "receipt":r.get::<_,Option<String>>(4)?.and_then(|s|serde_json::from_str::<Value>(&s).ok()),
                "due_at":r.get::<_,String>(5)?,"deadline":r.get::<_,String>(6)?,
                "finished_at":r.get::<_,Option<String>>(7)?,"file_name":r.get::<_,Option<String>>(8)?})))
                .map_err(|e|crate::invalid(StatusCode::INTERNAL_SERVER_ERROR,&e.to_string()))?;
            rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e|crate::invalid(StatusCode::INTERNAL_SERVER_ERROR,&e.to_string()))?
        };
        let (proven,receipt)=shadow_ledger(app,day,list.0).map_err(|e|crate::invalid(StatusCode::INTERNAL_SERVER_ERROR,&e.to_string()))?;
        lists.push(json!({"list_id":list.0,"url":list.2,"proven_until":proven,"receipt_file":receipt,"jobs":jobs}));
    }
    Ok(json!({"day":day,"lane":"x-list-shadow","lists":lists,"channel_enabled":enabled,"lane_hold":hold}))
}

#[cfg(test)]
mod tests{
    #[test]
    fn shadow_config_seeded_defaults(){
        let c=rusqlite::Connection::open_in_memory().unwrap();
        super::shadow_schema(&c).unwrap();
        let enabled:String=c.query_row("SELECT value FROM x_list_shadow_config WHERE key='enabled'",[],|r|r.get(0)).unwrap();
        assert_eq!(enabled,"0","影子车道必须默认关闭——启用是操作岗的显式动作");
        for (key,want) in [("shift_morning","07:30"),("shift_midday","12:30"),("shift_evening","21:30")]{
            let got:String=c.query_row("SELECT value FROM x_list_shadow_config WHERE key=?1",[key],|r|r.get(0)).unwrap();
            assert_eq!(got,want);
        }
    }
    #[test]
    fn shadow_tables_isolated_from_authority(){
        let c=rusqlite::Connection::open_in_memory().unwrap();
        super::shadow_schema(&c).unwrap();
        let names:Vec<String>={
            let mut st=c.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'x_list_shadow%'").unwrap();
            st.query_map([],|r|r.get(0)).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        assert!(names.contains(&"x_list_shadow_jobs".to_string()));
        assert!(names.contains(&"x_list_shadow_lane".to_string()));
        assert!(names.contains(&"x_list_shadow_config".to_string()));
        assert!(names.iter().all(|n|n.starts_with("x_list_shadow")),"影子表族必须全部带 shadow 前缀");
    }
}