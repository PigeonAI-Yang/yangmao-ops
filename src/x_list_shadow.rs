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
//!
//! 停用（站长裁定）：自动授单/签发/领取三路已全部关闭——tick 不再产生
//! queued 单，next 恒空、claim 恒拒；历史在途单的 visibility/finish/
//! reader_terminal 与 raw-shadow 只读资料原样保留，自然收场不补派。
use super::{archived, QUEUE};
use super::x_lists::{business_day,intake_packet,stop_scope};
use crate::{invalid,ApiResult,App};
use axum::{extract::State,http::{HeaderMap,StatusCode},Json};
use rusqlite::{params,Connection,OptionalExtension};
use serde_json::{json,Value};
use std::fs;
use std::sync::Arc;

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
// 拒授事件去重按「业务日三元组」落键而非 UTC 日历日——12-12 事故实证：
// substr(at,1,10) 是 UTC 日期，与北京时间 00:00-08:00 业务日错位，导致去重
// 键每 tick 失配、事件表每秒一行的假阴性。实现=把业务日并入 detail（值已
// 在者不改写），键全等匹配 detail 本身，三元组天然随 day 字段迭代。
fn event_once_daily(tx:&Connection,kind:&str,detail:&Value,day:&str)->anyhow::Result<()>{
    let mut keyed=detail.clone();
    if let Some(obj)=keyed.as_object_mut(){
        if !obj.contains_key("day"){
            obj.insert("day".into(),serde_json::Value::String(day.into()));
        }
    }
    let already:bool=tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM x_list_shadow_events WHERE kind=?1 AND detail=?2)",
        params![kind,keyed.to_string()],|r|r.get(0)).unwrap_or(false);
    if !already{event(tx,kind,&keyed)?}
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

// 租约最长寿命：领取后 60 分钟无交件即判孤儿租约到期。上限依据——影子单
// 采集窗口 24h 翻页在实测中最久约十分钟级，可见性等待与间隔闸有独立计
// 时，60 分钟数倍于一切合法在办形状；超过即意味着执行帧死亡（SW 重启、
// 浏览器崩溃），租约里已没有任何活物。
const CLAIM_LEASE_SECONDS:i64=60*60;

fn settle_expired(tx:&Connection,at:&str)->anyhow::Result<u64>{
    // 孤儿租约回收（CTO msg_4d6b6448616c 派单形状）：领取死亡后无善终的
    // claimed/capturing 单若只靠 deadline 结算，会把串行闸卡死数小时——
    // job3（2026-12-12 实证）领取后执行机死、deadline 在 13.5 小时后，
    // busy 闸整晚拒领后续单。租约过期即结算，状态转移必落事件。
    // 截止时间在 Rust 侧算：SQLite 修饰符不支持 "-3600 seconds" 复合写法，
    // 参数化复合修饰符会让 julianday 返回 NULL，孤儿查询永远匹配零行。
    let cutoff=(chrono::DateTime::parse_from_rfc3339(at)?-chrono::Duration::seconds(CLAIM_LEASE_SECONDS)).to_rfc3339();
    let mut orphan_st=tx.prepare("SELECT id,state,lease,claimed_at,visibility_wait FROM x_list_shadow_jobs
        WHERE state IN ('claimed','capturing') AND claimed_at IS NOT NULL
        AND julianday(claimed_at)<=julianday(?1)")?;
    let orphans=orphan_st.query_map(params![cutoff],
        |r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
            r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut settled=0;
    for (id,state,lease,claimed,wait) in orphans{
        let wait=wait.and_then(|value|serde_json::from_str::<Value>(&value).ok());
        let receipt=json!({"outcome":"interrupted","reason":"claim_orphaned_no_receipt",
            "visibility_wait":wait,"settled_at":at,"claimed_at":claimed,
            "lease_evidence":lease.map(|s|format!("{s:.8}")),
            "note":"租约到期无交件：执行帧死亡（SW 重启/实例中断）后无善终，按孤儿租约回收结案；对照缺口如实记账，不重授"});
        let n=tx.execute("UPDATE x_list_shadow_jobs SET state='undelivered',receipt=?2,finished_at=?3
            WHERE id=?1 AND state IN ('claimed','capturing')",
            params![id,receipt.to_string(),at])?;
        settled+=n;
        if n>0{
            event(tx,"lease_reclaimed",&json!({"job_id":id,"prior_state":state,
                "reason":"claim_orphaned_no_receipt"}))?;
        }
    }
    let mut st=tx.prepare("SELECT id,state,lease,claimed_at,visibility_wait FROM x_list_shadow_jobs
        WHERE state IN ('queued','claimed','capturing') AND julianday(deadline)<=julianday(?1)")?;
    let rows=st.query_map([at],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
        r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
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
    // 返回值为两段结算的合计（孤儿租约回收+到期结算），此前内层
    // `let mut settled=0` 遮蔽孤儿段计数导致返回值漏算孤儿结案。
    Ok(settled as u64)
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
    // This phase reads configuration and scans raw-shadow files.  The clock
    // thread normally uses the single write pool, so taking a normal
    // connection here would hold the write lane across slow disk I/O and
    // block every HTTP writer.  Use a read-pool connection, then acquire the
    // write lane only for the short INSERT/UPDATE transaction below.
    let c=crate::connection_read(&app.db)?;
    let now=chrono::Utc::now();let at=now.to_rfc3339();
    // 两阶段结构（2026-12-12 写锁风暴修复）：写锁持窗内只允许毫秒级 SQL。
    // 文件系统扫描（shadow_ledger 读 raw-shadow 目录逐文件解析，j: 盘饱和时
    // 单遍可达数秒）必须在事务外完成——8774 急诊实证：tick 把慢盘 IO 夹在
    // BEGIN IMMEDIATE 与 COMMIT 之间，写锁被长时间占用，全部服务端写者堵成
    // busy_timeout 队列，API 端点批量 500。阶段一只读预计算，阶段二短事务落账。
    struct Cand{shift:&'static str,list_id:String,packet:Value,start:String,end:String,deadline:String,due:String}
    let mut cands:Vec<Cand>=Vec::new();
    let mut skip_events:Vec<(String,String)>=Vec::new(); // (detail_json, business_day)
    // 影子自动授单已停用（站长裁定）：班次评估整体关闭，tick 只保留
    // 届满结算与孤儿租约回收，不再产生 queued 单。enabled/班次配置键
    // 仅作 status/summary 只读展示，不再驱动授单。
    let gated_out=false;
    if config_enabled(&c)?&&!crate::task_admin::dispatch_enabled(&c,"x-intake")?{
        let day0=business_day(&now);
        skip_events.push((json!({"reason":"x-intake channel disabled"}).to_string(),day0));
    }
    if gated_out{
        let day=business_day(&now);
        let date=chrono::NaiveDate::parse_from_str(&day,"%Y-%m-%d")?;
        let closeout=closeout_confirmed(&c,&day)?;
        for spec in SHIFTS.iter(){
            let t=config_get(&c,spec.hour_key)?.unwrap_or_else(||spec.default_time.into());
            let depth=config_get(&c,"light_depth_hours")?.and_then(|v|v.parse::<i64>().ok()).unwrap_or(LIGHT_DEPTH_HOURS);
            let shift_dt=chrono::NaiveTime::parse_from_str(&t,"%H:%M").ok()
                .and_then(|time|date.and_time(time).and_local_timezone(beijing()).single());
            let Some(shift_dt)=shift_dt else{continue};
            let shift_utc=shift_dt.with_timezone(&chrono::Utc);
            if now<shift_utc{continue}
            // 业务窗口门：晨班覆盖件在收口确认后不再授（业务窗口对写班已关）。
            if spec.name=="morning"&&closeout{
                skip_events.push((json!({"shift":"morning","day":day,"reason":"business_window_closed_closeout_confirmed"}).to_string(),day.clone()));
                continue
            }
            let end=shift_dt.to_rfc3339();
            let deadline_dt=shift_utc+chrono::Duration::hours(24);
            if now>=deadline_dt{continue}
            for list in QUEUE.iter().filter(|s|s.1=="x").take(spec.lists){
                let exists:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM x_list_shadow_jobs WHERE day=?1 AND list_id=?2 AND shift=?3)",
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
                cands.push(Cand{shift:spec.name,list_id:list.0.to_string(),packet,
                    start,end:end.clone(),deadline:deadline_dt.to_rfc3339(),due:now.to_rfc3339()});
            }
        }
    }
    drop(c);
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    settle_expired(&tx,&at)?;
    for (detail,biz_day) in &skip_events{
        let v:Value=serde_json::from_str(detail).unwrap_or_else(|_|json!({"reason":"unknown"}));
        event_once_daily(&tx,"grant_skipped",&v,biz_day)?;
    }
    for cand in &cands{
        let day=business_day(&now);
        let changed=tx.execute("INSERT OR IGNORE INTO x_list_shadow_jobs(day,list_id,shift,actor,package,state,granted_at,due_at,deadline)
            VALUES(?1,?2,?3,'server-clock',?4,'queued',?5,?6,?7)",
            params![day,cand.list_id,cand.shift,cand.packet.to_string(),at,cand.due,cand.deadline])?;
        if changed==1{
            event(&tx,"granted",&json!({"job_id":tx.last_insert_rowid(),"list_id":cand.list_id,
                "shift":cand.shift,"day":day,"start":cand.start,"end":cand.end,"due_at":cand.due}))?;
        }
    }
    tx.commit()?;
    Ok(())
}
// finish+capture 的事务外准备（写锁纪律见 shadow_apply 头注释）。
// 返回 Ok(None) 表示本单应由事务内既有路径处理（非交回状态/幂等/迟到）——
// 此时没做任何写盘,不存在孤儿文件。返回 Ok(Some) 时原件已落 raw-shadow
// 隔离区且全部身份校验通过,事务内只剩一次毫秒级 UPDATE。
struct CaptureReady{
    job_id:i64,
    name:String,
    receipt:Value,
    cap_scope:String,
    cap_reason:String,
}
fn prepare_capture_finish(app:&App,c:&rusqlite::Connection,v:&Value,at:&str,now:&chrono::DateTime<chrono::Utc>)->ApiResult<Option<CaptureReady>>{
    let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
    let lease=v["lease"].as_str().unwrap_or("");
    let row:Option<(String,String,String,String,String,Option<String>)>=c.query_row("SELECT day,list_id,shift,state,package,visibility_wait
        FROM x_list_shadow_jobs WHERE id=?1 AND lease=?2",params![id,lease],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).optional().map_err(|e|anyhow::Error::from(e))?;
    let Some((day,list_id,shift,state,package,visibility_wait))=row else{return Ok(None)};
    if state!="claimed"&&state!="capturing"{return Ok(None)}
    let visibility_wait=visibility_wait.and_then(|value|serde_json::from_str::<Value>(&value).ok());
    let capture=&v["capture"];
    if capture.is_null()||capture["posts"].as_array().is_none(){
        return Err(no("原件格式不符"));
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
        return Err(no(&format!("捕获账与本单冻结身份不符，未落盘：{}",mismatches.join("；"))));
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
        return Err(no("名单材料目录不在已登记来源内"));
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
    let cap_reason=parsed["boundary"]["stop_reason"].as_str().unwrap_or("unknown").to_string();
    let cap_scope=stop_scope(&cap_reason,&parsed["boundary"]["network_stop_evidence"]).to_string();
    let receipt=json!({"file":name,"source_sha256":sha_full,
        "window_count":window_count,"boundary_reached":complete,
        "stop":parsed["boundary"]["stop_reason"].clone(),
        "stop_scope":cap_scope,"received_at":at,"visibility_wait":visibility_wait});
    Ok(Some(CaptureReady{job_id:id,name,receipt,cap_scope,cap_reason}))
}

pub(crate) async fn shadow_apply(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Json<Value>>{
    const EXTENSION_ACTIONS:[&str;5]=["next","claim","visibility","finish","reader_terminal"];
    let action_field=v["action"].as_str().unwrap_or("");
    if EXTENSION_ACTIONS.contains(&action_field){
        crate::extension_jobs::host_or_paired(&app,&h)?;
    }else{
        crate::same_host(&app,&h)?;
    }
    // Paired read-only terminal probe: answer before any settlement/write tx.
    if action_field=="reader_terminal"{
        let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
        let lease=v["lease"].as_str().filter(|s|s.len()==32).ok_or_else(||no("缺原单租约"))?;
        let c=crate::connection(&app.db)?;
        let row:Option<(String,Option<String>)>=c.query_row("SELECT state,receipt FROM x_list_shadow_jobs WHERE id=?1 AND lease=?2",params![id,lease],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(anyhow::Error::from)?;
        let Some((state,receipt))=row else{return Ok(Json(json!({"confirmed":false,"reason":"job_or_lease_mismatch"})));};
        let receipt=receipt.and_then(|s|serde_json::from_str::<Value>(&s).ok());
        let orphan=state=="undelivered"&&receipt.as_ref().and_then(|r|r["outcome"].as_str())==Some("interrupted")&&receipt.as_ref().and_then(|r|r["reason"].as_str())==Some("claim_orphaned_no_receipt");
        return Ok(Json(json!({"confirmed":orphan,"state":state,"reason":if orphan{"claim_orphaned_no_receipt"}else{"not_confirmed_orphan"}})));
    }
    let mut c=crate::connection(&app.db)?;
    let now=chrono::Utc::now();let at=now.to_rfc3339();
    // 写锁纪律（2026-12-12 写端死锁根治批第二回合）：BEGIN IMMEDIATE 从开启
    // 那一刻起独占 SQLite 写锁，届满结算与正式业务拆成独立短事务各自毫秒级
    // 提交。finish+capture 的校验/序列化/写盘/解析全部在事务外完成——12-12
    // 上午三次写端死亡的共同形状就是慢盘 IO 被夹进写事务（原件可达 16MiB）。
    {
        let stx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|e|anyhow::Error::from(e))?;
        let _sm=crate::tx_meter::TxMeter::enter("x_list_shadow.settle");
        settle_expired(&stx,&at)?;
        stx.commit().map_err(|e|anyhow::Error::from(e))?;
        _sm.committed();
    }
    let prep=if action_field=="finish"&&v["outcome"].as_str()==Some("capture"){
        prepare_capture_finish(&app,&c,&v,&at,&now)?
    }else{None};
    let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|e|anyhow::Error::from(e))?;
    let _m=crate::tx_meter::TxMeter::enter("x_list_shadow.apply");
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
            // 影子车道已停用（站长裁定）：不再签发新单。历史在途单的
            // visibility/finish/reader_terminal 不受影响；queued 残单由
            // 届满结算自然收场，不重授、不补派。
            json!({"job":null,"channel_enabled":false,"disabled":"shadow_lane_retired"})
        },
        "claim"=>{
            // 同上：领取入口同步关闭，旧扩展版本或手工调用都无法再启新扫。
            return Err(no("名单影子车道已停用，不再领取"));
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
            let Some((day,_list_id,_shift,state,_package,visibility_wait))=row else{return Err(no("采集单或租约不符"))};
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
                    // 校验/序列化/写盘/解析已在事务外由 prepare_capture_finish 完成,
                    // 写锁持窗内只剩一次 UPDATE 与可选的车道持有登记（毫秒级）。
                    // 竞态说明：若在准备完成后本单被并发撤销/结算,下方状态检查会让
                    // 流程按迟到/终结分支收场,已写盘的文件成为 raw-shadow 隔离区里
                    // 无引用的孤儿——它不进消费链,可人工清理,不构成污染。
                    let Some(ready)=prep else{return Err(no("捕获准备缺失"))};
                    if ready.job_id!=id{return Err(no("捕获准备与单不符"))}
                    tx.execute("UPDATE x_list_shadow_jobs SET state='received',receipt=?2,file_name=?3,finished_at=?4
                        WHERE id=?1",params![id,ready.receipt.to_string(),ready.name,at])
                        .map_err(|e|anyhow::Error::from(e))?;
                    if ready.cap_scope=="account"{
                        record_account_hold(&tx,&day,id,&ready.cap_reason,&at)?;
                    }
                    json!({"ok":true,"receipt":ready.receipt})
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
    #[test]
    fn grant_skipped_dedup_uses_business_day_triple(){
        // 12-12 事故回归：UTC 日期与北京时间业务日在 00:00-08:00 错位，
        // 去重键必须跟随三元组里的业务日而不是 at 的 UTC 日历日。
        let c=rusqlite::Connection::open_in_memory().unwrap();
        super::shadow_schema(&c).unwrap();
        let detail=serde_json::json!({"shift":"morning","day":"2026-12-12","reason":"business_window_closed_closeout_confirmed"});
        for _ in 0..5{
            super::event_once_daily(&c,"grant_skipped",&detail,"2026-12-12").unwrap();
        }
        let count:i64=c.query_row("SELECT COUNT(*) FROM x_list_shadow_events WHERE kind='grant_skipped'",[],|r|r.get(0)).unwrap();
        assert_eq!(count,1,"同一 (reason,shift,business_day) 三元组只落一行，重复 tick 不得刷行");
        // 状态翻转（原因变化）必须放行为新行
        let flipped=serde_json::json!({"shift":"morning","day":"2026-12-12","reason":"x-intake channel disabled"});
        super::event_once_daily(&c,"grant_skipped",&flipped,"2026-12-12").unwrap();
        let count:i64=c.query_row("SELECT COUNT(*) FROM x_list_shadow_events WHERE kind='grant_skipped'",[],|r|r.get(0)).unwrap();
        assert_eq!(count,2,"原因翻转必须允许新行");
        // 业务日迭代必须放行为新行（昨日的闸不能压住今天的）
        let next_day=serde_json::json!({"shift":"morning","day":"2026-12-13","reason":"business_window_closed_closeout_confirmed"});
        super::event_once_daily(&c,"grant_skipped",&next_day,"2026-12-13").unwrap();
        let count:i64=c.query_row("SELECT COUNT(*) FROM x_list_shadow_events WHERE kind='grant_skipped'",[],|r|r.get(0)).unwrap();
        assert_eq!(count,3,"业务日翻转必须允许新行");
    }
    #[test]
    fn reader_terminal_probe_is_read_only(){
        use std::fs;
        use rusqlite::{params,OptionalExtension};
        let dir=std::env::temp_dir().join(format!("ym-shadow-probe-{}",std::process::id()));
        let _=fs::create_dir_all(&dir);
        let db=dir.join("probe.sqlite3");
        {
            let c=rusqlite::Connection::open(&db).unwrap();
            super::shadow_schema(&c).unwrap();
            c.execute("INSERT INTO x_list_shadow_jobs(day,list_id,shift,actor,package,state,granted_at,due_at,deadline,claimed_at,lease,receipt,finished_at) VALUES('2026-12-15','target','morning','server-clock','{}','undelivered','2026-12-15T06:00:00+00:00','2026-12-15T06:00:00+00:00','2026-12-15T12:00:00+00:00','2026-12-15T06:10:00+00:00','0123456789abcdef0123456789abcdef',json('{\"outcome\":\"interrupted\",\"reason\":\"claim_orphaned_no_receipt\"}'),'2026-12-15T07:10:00+00:00')",[]).unwrap();
            c.execute("INSERT INTO x_list_shadow_jobs(day,list_id,shift,actor,package,state,granted_at,due_at,deadline,claimed_at,lease) VALUES('2026-12-15','expired','morning','server-clock','{}','claimed','2026-12-15T06:00:00+00:00','2026-12-15T06:00:00+00:00','2026-12-15T06:30:00+00:00','2026-12-15T06:10:00+00:00','fedcba9876543210fedcba9876543210')",[]).unwrap();
        }
        let before=fs::read(&db).unwrap();
        let c=rusqlite::Connection::open(&db).unwrap();
        let row:Option<(String,Option<String>)>=c.query_row("SELECT state,receipt FROM x_list_shadow_jobs WHERE id=?1 AND lease=?2",
            params![1,"0123456789abcdef0123456789abcdef"],|r|Ok((r.get(0)?,r.get(1)?))).optional().unwrap();
        let (state,receipt)=row.unwrap();
        let receipt:Option<serde_json::Value>=receipt.and_then(|s:String|serde_json::from_str::<serde_json::Value>(&s).ok());
        let confirmed=state=="undelivered"&&receipt.as_ref().and_then(|r|r["outcome"].as_str())==Some("interrupted")&&
            receipt.as_ref().and_then(|r|r["reason"].as_str())==Some("claim_orphaned_no_receipt");
        assert!(confirmed);
        let expired:String=c.query_row("SELECT state FROM x_list_shadow_jobs WHERE id=2",[],|r|r.get(0)).unwrap();
        assert_eq!(expired,"claimed","只读终态查询不得促成到期结算");
        let events:i64=c.query_row("SELECT COUNT(*) FROM x_list_shadow_events",[],|r|r.get(0)).unwrap();
        assert_eq!(events,0);
        assert_eq!(before,fs::read(&db).unwrap(),"只读查询前后数据库字节不变");
    }
    #[test]
    fn orphaned_claim_reclaimed_after_lease_ttl(){
        // job3 事故回归：领取死亡无善终的单必须在租约寿命到期后结算，
        // 不得等到 deadline 卡死串行闸数小时。
        let c=rusqlite::Connection::open_in_memory().unwrap();
        super::shadow_schema(&c).unwrap();
        c.execute("INSERT INTO x_list_shadow_jobs(day,list_id,shift,actor,package,state,granted_at,due_at,deadline,claimed_at,lease)
            VALUES('2026-12-12','l1','midday','server-clock','{}','claimed','2026-12-11T21:30:00+00:00','2026-12-11T21:30:00+00:00','2026-12-13T12:30:00+00:00','2026-12-11T22:42:09+00:00','abc')",[]).unwrap();
        // 领取后 30 分钟：仍在租约寿命内，不得结算
        let n=super::settle_expired(&c,"2026-12-11T23:12:00+00:00").unwrap();
        assert_eq!(n,0);
        let state:String=c.query_row("SELECT state FROM x_list_shadow_jobs WHERE id=1",[],|r|r.get(0)).unwrap();
        assert_eq!(state,"claimed");
        // 领取后 61 分钟：租约到期，结算为 undelivered+interrupted
        let n=super::settle_expired(&c,"2026-12-11T23:43:10+00:00").unwrap();
        assert_eq!(n,1);
        let (state,receipt):(String,String)=c.query_row("SELECT state,receipt FROM x_list_shadow_jobs WHERE id=1",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(state,"undelivered");
        assert!(receipt.contains("claim_orphaned_no_receipt"),"孤儿租约结案必须带中断原因: {receipt}");
        assert!(receipt.contains("interrupted"));
        let events:i64=c.query_row("SELECT COUNT(*) FROM x_list_shadow_events WHERE kind='lease_reclaimed'",[],|r|r.get(0)).unwrap();
        assert_eq!(events,1,"孤儿结算必须落事件");
        // 二次调用幂等：已结算不再重复
        let n=super::settle_expired(&c,"2026-12-11T23:44:00+00:00").unwrap();
        assert_eq!(n,0);
    }
    #[test]
    fn fresh_claim_not_reclaimed(){
        // 在办单（capturing 且领取未满 60 分钟）绝不可被租约回收误杀
        let c=rusqlite::Connection::open_in_memory().unwrap();
        super::shadow_schema(&c).unwrap();
        c.execute("INSERT INTO x_list_shadow_jobs(day,list_id,shift,actor,package,state,granted_at,due_at,deadline,claimed_at,lease)
            VALUES('2026-12-12','l1','midday','server-clock','{}','capturing','2026-12-11T21:30:00+00:00','2026-12-11T21:30:00+00:00','2026-12-13T12:30:00+00:00','2026-12-11T23:00:00+00:00','abc')",[]).unwrap();
        let n=super::settle_expired(&c,"2026-12-11T23:30:00+00:00").unwrap();
        assert_eq!(n,0,"在办单未满租约寿命不得结算");
        let state:String=c.query_row("SELECT state FROM x_list_shadow_jobs WHERE id=1",[],|r|r.get(0)).unwrap();
        assert_eq!(state,"capturing");
    }

    // ---- 影子车道停用（站长裁定）定向测试 ----
    // 专属临时库/文档目录：共享 test_app 路径会与其他用例互相污染。
    fn retire_app(tag:&str)->std::sync::Arc<crate::App>{
        let mut app=(*crate::finish_entry_tests::test_app()).clone();
        let dir=std::env::temp_dir().join(format!("ym-shadow-retire-{}-{}",std::process::id(),tag));
        let _=std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("docs/sources/x/raw-shadow")).unwrap();
        app.db=dir.join("ops.sqlite3");
        app.docs=dir.join("docs");
        std::sync::Arc::new(app)
    }
    fn retire_headers()->axum::http::HeaderMap{
        let mut h=axum::http::HeaderMap::new();
        h.insert(axum::http::header::HOST,axum::http::HeaderValue::from_static("127.0.0.1:8774"));
        h.insert(axum::http::header::ORIGIN,axum::http::HeaderValue::from_static("http://127.0.0.1:8774"));
        h.insert("x-ym-extension-pairing",axum::http::HeaderValue::from_static("test-pairing-token"));
        h
    }
    // 全开配置：影子 enabled=1、x-intake 派发=1、班次时刻取最近过去点——
    // 停用前这里本应授单；停用后 next/claim 必须拒绝、tick 不得再写 queued 单。
    fn retire_all_gates(c:&rusqlite::Connection){
        c.execute("INSERT INTO task_configs VALUES('x_list_intake',1,'07:30',NULL,1,'2026-01-01T00:00:00+08:00')
            ON CONFLICT(task) DO UPDATE SET enabled=1",[]).unwrap();
        c.execute("UPDATE x_list_shadow_config SET value='1' WHERE key='enabled'",[]).unwrap();
    }
    #[tokio::test]
    async fn shadow_next_and_claim_refuse_new_work(){
        let app=retire_app("gate");
        {
            let c=crate::connection(&app.db).unwrap();
            retire_all_gates(&c);
            // queued 单在场也不例外：停用是车道级拒绝，不是队列空才拒。
            c.execute("INSERT INTO x_list_shadow_jobs(day,list_id,shift,actor,package,state,granted_at,due_at,deadline)
                VALUES('2026-12-19','2082851520417255750','morning','server-clock','{}','queued',
                '2026-12-19T00:00:00+00:00','2026-12-19T00:00:00+00:00','2026-12-20T00:00:00+00:00')",[]).unwrap();
        }
        let out=super::shadow_apply(axum::extract::State(app.clone()),retire_headers(),
            axum::Json(serde_json::json!({"action":"next"}))).await.unwrap().0;
        assert_eq!(out["job"],serde_json::json!(null),"影子 next 不得再签发单: {out}");
        assert_eq!(out["disabled"],serde_json::json!("shadow_lane_retired"),"停用必须如实标记: {out}");
        let err=super::shadow_apply(axum::extract::State(app.clone()),retire_headers(),
            axum::Json(serde_json::json!({"action":"claim","id":1,"browser":{}}))).await;
        assert!(err.is_err(),"影子 claim 必须拒绝新领取");
        let c=crate::connection(&app.db).unwrap();
        let state:String=c.query_row("SELECT state FROM x_list_shadow_jobs WHERE id=1",[],|r|r.get(0)).unwrap();
        assert_eq!(state,"queued","被拒领取不得改动原单状态");
    }
    #[test]
    fn tick_never_grants_but_still_settles(){
        let app=retire_app("tick");
        {
            let c=crate::connection(&app.db).unwrap();
            retire_all_gates(&c);
            // 班次时刻取「最近的过去点」：业务日=今天取当前北京时-1h；
            // 业务日=昨天（北京 00:00-03:30 窗口）取 23:59，保证 shift_dt
            // 距今不足 24h、deadline 未过——停用前这里本应授单。
            let now=chrono::Utc::now();
            let bj=now.with_timezone(&super::beijing());
            let bd=crate::morning_round::x_lists::business_day(&now);
            let t=if bj.date_naive().to_string()==bd{
                (bj-chrono::Duration::hours(1)).format("%H:%M").to_string()
            }else{"23:59".to_string()};
            for key in ["shift_morning","shift_midday","shift_evening"]{
                c.execute("UPDATE x_list_shadow_config SET value=?2 WHERE key=?1",rusqlite::params![key,t]).unwrap();
            }
            // 届满 queued 残单：tick 的结算职责必须保留。
            c.execute("INSERT INTO x_list_shadow_jobs(day,list_id,shift,actor,package,state,granted_at,due_at,deadline)
                VALUES('2020-01-01','2082851520417255750','morning','server-clock','{}','queued',
                '2020-01-01T00:00:00+00:00','2020-01-01T00:00:00+00:00','2020-01-02T00:00:00+00:00')",[]).unwrap();
        }
        super::tick(&app).unwrap();
        let c=crate::connection(&app.db).unwrap();
        let granted:i64=c.query_row("SELECT COUNT(*) FROM x_list_shadow_jobs WHERE state='queued' AND day<> '2020-01-01'",[],|r|r.get(0)).unwrap();
        assert_eq!(granted,0,"影子自动授单已停用：tick 不得再产生 queued 单");
        let events:i64=c.query_row("SELECT COUNT(*) FROM x_list_shadow_events WHERE kind='granted'",[],|r|r.get(0)).unwrap();
        assert_eq!(events,0,"不得再落授单事件");
        let settled:String=c.query_row("SELECT state FROM x_list_shadow_jobs WHERE day='2020-01-01'",[],|r|r.get(0)).unwrap();
        assert_eq!(settled,"undelivered","tick 的届满结算职责必须保留");
    }
    #[test]
    fn summary_keeps_shadow_history_readable(){
        let app=retire_app("summary");
        {
            let c=crate::connection(&app.db).unwrap();
            retire_all_gates(&c);
            // 历史 received 单：回执与原件名必须原样可读。
            let receipt=serde_json::json!({"file":"2026-12-19-list-2082851520417255750-morning-120000-deadbeef.json",
                "source_sha256":"a".repeat(64),"stop":"boundary_reached"}).to_string();
            c.execute("INSERT INTO x_list_shadow_jobs(day,list_id,shift,actor,package,state,granted_at,due_at,deadline,
                claimed_at,lease,receipt,file_name,finished_at)
                VALUES('2026-12-19','2082851520417255750','morning','server-clock','{}','received',
                '2026-12-19T00:00:00+00:00','2026-12-19T00:00:00+00:00','2026-12-20T00:00:00+00:00',
                '2026-12-19T01:00:00+00:00','abc',?1,'2026-12-19-list-2082851520417255750-morning-120000-deadbeef.json',
                '2026-12-19T02:00:00+00:00')",rusqlite::params![receipt]).unwrap();
            // raw-shadow 目录里的历史原件文件原样保留，只读扫描不得报错。
            std::fs::write(app.docs.join("sources/x/raw-shadow/2026-12-19-list-2082851520417255750-morning-120000-deadbeef.json"),
                br#"{"morning":{"date":"2026-12-19"}}"#).unwrap();
        }
        let c=crate::connection(&app.db).unwrap();
        let out=super::shadow_summary(&app,&c,"2026-12-19").unwrap();
        let list=out["lists"].as_array().unwrap().iter()
            .find(|l|l["list_id"]=="2082851520417255750").expect("名单必须在只读总览中");
        let job=list["jobs"].as_array().unwrap().iter().find(|j|j["state"]=="received").expect("历史单必须可读");
        assert_eq!(job["file_name"],"2026-12-19-list-2082851520417255750-morning-120000-deadbeef.json");
        assert_eq!(job["receipt"]["file"],"2026-12-19-list-2082851520417255750-morning-120000-deadbeef.json");
    }
}
