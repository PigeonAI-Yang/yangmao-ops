// X 原帖只读指标：优先已知链接，缺链接时按冻结稿与本人主页找回。
use crate::{invalid, ApiResult, App};
use axum::{extract::State, http::{HeaderMap, StatusCode}, Json};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::sync::Arc;

fn no(m: &str) -> crate::ApiError { invalid(StatusCode::CONFLICT, m) }

pub(crate) fn schema(c: &Connection) -> anyhow::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS x_post_metrics_jobs(
          id INTEGER PRIMARY KEY,
          post_job INTEGER NOT NULL,
          permalink TEXT NOT NULL,
          status_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          packet TEXT NOT NULL,
          state TEXT NOT NULL,
          target_at TEXT NOT NULL,
          deadline TEXT NOT NULL,
          granted_at TEXT NOT NULL,
          claimed_at TEXT,
          lease TEXT,
          receipt TEXT,
          finished_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS x_post_metrics_unique
          ON x_post_metrics_jobs(post_job, target_at);
        CREATE INDEX IF NOT EXISTS x_post_metrics_active
          ON x_post_metrics_jobs(state, deadline);
        CREATE VIEW IF NOT EXISTS x_daily_access_holds AS
          SELECT m.id,m.post_job,j.task,j.intent_at,m.receipt
          FROM browser_extension_jobs j JOIN x_post_metrics_jobs m ON m.post_job=j.id
          WHERE j.state='unknown' AND j.purpose='publish' AND j.engine='chrome'
            AND json_extract(m.packet,'$.daily_reconcile.intent')=j.intent_at
            AND (json_extract(m.receipt,'$.outcome') IN ('access_stop','stop')
              OR json_extract(m.receipt,'$.readback.read_status')='access_restricted'
              OR json_extract(m.receipt,'$.readback.http_status') IN (401,403,429)
              OR EXISTS(SELECT 1 FROM json_each(m.receipt,'$.readback.narrow_stops') n
                  WHERE json_extract(n.value,'$.http_status') IN (401,403,429)))
            AND NOT EXISTS(SELECT 1 FROM firefox_effective_stops f
              WHERE f.account='@ymtuanlive' AND f.task=j.task AND f.cleared_at IS NOT NULL
                AND length(trim(f.review))>0 AND (f.scope='x-daily:'||m.id OR
                  (f.scope='x-short' AND json_extract(m.receipt,'$.outcome')='access_stop'
                   AND julianday(f.cleared_at)>=julianday(coalesce(m.finished_at,m.granted_at)))));",
    )?;
    Ok(())
}

// 已核链接直接读取；有提交意图的原单可用冻结标题或正文在本人主页定位。
// permalink 解析严格——只有 x.com/<account>/status/<id> 的完整形态
// 才算数,截断、变形、转交链接一律不进候选。
fn eligible_posts(c: &Connection) -> anyhow::Result<Vec<Value>> {
    let mut stmt = c.prepare(
        "SELECT id, task, receipt FROM browser_extension_jobs
         WHERE purpose='publish' AND state='confirmed' ORDER BY id",
    )?;
    let mut posts = Vec::new();
    for row in stmt.query_map([], |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<String>>(2)?))
    })? {
        let (id, task, receipt) = row?;
        let Some(receipt) = receipt else { continue };
        let Ok(rec) = serde_json::from_str::<Value>(&receipt) else { continue };
        let Some(permalink) = rec["permalink"].as_str() else { continue };
        let Some(caps) = parse_permalink(permalink, "@ymtuanlive") else { continue };
        posts.push(json!({
            "job": id, "task": task, "permalink": permalink,
            "status_id": caps, "published_at": rec["published_at"],
        }));
    }
    let mut shorts=c.prepare("SELECT id,task,intent_at,json_extract(package,'$.body'),deadline FROM browser_extension_jobs
        WHERE purpose='publish' AND state IN ('unknown','confirmed') AND intent_at IS NOT NULL
        AND json_type(package,'$.body')='text' AND NOT EXISTS (SELECT 1 FROM browser_extension_preparation_events e
        WHERE e.job=browser_extension_jobs.id AND e.kind='writeoff' AND json_extract(e.body,'$.prior_intent_at')=intent_at)")?;
    for row in shorts.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?)))? {
        let (id,task,intent,body,expires)=row?;if body.trim().is_empty()||posts.iter().any(|p|p["job"]==id){continue}
        let prior=c.query_row("SELECT permalink FROM x_post_metrics_jobs WHERE post_job=?1 AND state='received'
            AND json_extract(packet,'$.lookup.intent')=?2 AND json_extract(packet,'$.lookup.body')=?3 ORDER BY id DESC LIMIT 1",
            params![id,intent,body],|r|r.get::<_,String>(0)).optional()?;
        let status=prior.as_deref().and_then(|u|parse_permalink(u,"@ymtuanlive"));
        posts.push(json!({"job":id,"task":task,"source":"short_metrics_lookup","permalink":prior,"status_id":status,
            "lookup":{"body":body,"intent":intent,"expires_at":expires,"profile":"https://x.com/ymtuanlive"},"publication_confirmed":false}));
    }
    // Article tasks have their own key space; retain the real task ID in the projection.
    let mut articles=c.prepare("SELECT b.task,w.public_url,b.public FROM article_workbench_receipts b
        JOIN firefox_article_work w USING(task) WHERE w.public_url IS NOT NULL AND b.public IS NOT NULL")?;
    for row in articles.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)))? {
        let (task,url,raw)=row?; let Some(id)=parse_permalink(&url,"@ymtuanlive") else{continue};
        let Ok(rec)=serde_json::from_str::<Value>(&raw) else{continue};
        if task<=0 || rec["state"]!="public_text_verified" || rec["account"]!="@ymtuanlive" || rec["url"]!=url || rec["post_id"]!=id {continue}
        if posts.iter().any(|p|p["permalink"]==url){continue}
        posts.push(json!({"job":-task,"task":task,"source":"x_article","permalink":url,"status_id":id,"published_at":rec["published_at"]}));
    }
    // A metrics lookup can discover a published article without changing publication state.
    let mut pending=c.prepare("SELECT b.task,json_extract(b.expected,'$.material.title'),coalesce(d.intent,b.intent_at),json_extract(d.payload,'$.expires_at'),(SELECT url FROM article_public_readback_requests q WHERE q.task=b.task AND q.operation=b.operation)
        FROM article_workbench_receipts b JOIN firefox_article_work w USING(task) LEFT JOIN x_local_dispatch d
        ON d.task=b.task AND d.carrier='article_workbench' WHERE b.public IS NULL AND w.public_url IS NULL
        AND coalesce(d.intent,b.intent_at) IS NOT NULL")?;
    for row in pending.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?)))? {
        let (task,title,intent,expires,requested)=row?; if task<=0 || title.trim().is_empty(){continue}
        let lookup=json!({"title":title,"intent":intent,"expires_at":expires,"profile":"https://x.com/ymtuanlive"});
        let prior=c.query_row("SELECT permalink FROM x_post_metrics_jobs WHERE post_job=?1 AND state='received'
            AND json_extract(packet,'$.lookup.intent')=?2 AND json_extract(packet,'$.lookup.title')=?3 ORDER BY id DESC LIMIT 1",
            params![-task,intent,title],|r|r.get::<_,String>(0)).optional()?;
        let prior=prior.or_else(||requested.filter(|s|parse_permalink(s,"@ymtuanlive").is_some()));
        let id=prior.as_deref().and_then(|u|parse_permalink(u,"@ymtuanlive"));
        posts.push(json!({"job":-task,"task":task,"source":"article_metrics_lookup","title":title,"lookup":lookup,
            "permalink":prior,"status_id":id,"publication_confirmed":false}));
    }
    Ok(posts)
}

fn parse_permalink(url: &str, account: &str) -> Option<String> {
    let re = regex_lite(url);
    let handle = account.trim_start_matches('@');
    if re.0 != handle { return None }
    Some(re.1)
}

// 手写解析避免引 regex 依赖:https://x.com/<handle>/status/<15-20 位数字>
fn regex_lite(url: &str) -> (String, String) {
    let prefix = "https://x.com/";
    let Some(rest) = url.strip_prefix(prefix) else { return (String::new(), String::new()) };
    let Some(slash) = rest.find('/') else { return (String::new(), String::new()) };
    let handle = &rest[..slash];
    let tail = &rest[slash + 1..];
    let Some(id) = tail.strip_prefix("status/") else { return (String::new(), String::new()) };
    if id.len() < 15 || id.len() > 20 || !id.chars().all(|c| c.is_ascii_digit()) || id.starts_with('0') {
        return (String::new(), String::new());
    }
    (handle.to_string(), id.to_string())
}

fn freeze_packet(post: &Value, media_expectation: Option<u64>) -> Value {
    json!({
        "readonly": true,
        "account": "@ymtuanlive",
        "permalink": post["permalink"],
        "status_id": post["status_id"],
        "post_job": post["job"], "lookup":post["lookup"],
        "media_expectation":media_expectation,
    })
}

// 从发布包形状冻结回采阶段的媒体期望。这里只记录原稿已审的图片数，
// 不给执行端新增任何绕过核验的证据：服务端 capture 仍逐字核对作者、链接、
// 状态 ID、发布时间与媒体加载事实。
fn expected_media(c: &Connection, post: &Value) -> Option<u64> {
    let job = post["job"].as_i64()?;
    if job <= 0 { return None }
    let package: String = c.query_row(
        "SELECT package FROM browser_extension_jobs WHERE id=?1", [job],
        |r| r.get(0),
    ).optional().ok().flatten()?;
    let package: Value = serde_json::from_str(&package).ok()?;
    if package.get("media").is_some_and(|v| v.is_object()) {
        return Some(1)
    }
    if package["schema"].as_str() == Some(crate::article_delivery::SHORT_MEDIA_SCHEMA) {
        return package["images"].as_array().map(|items| items.len() as u64)
    }
    None
}

const ACCOUNT: &str = "@ymtuanlive";

fn valid_impressions(capture:&Value)->bool {
    let metrics = &capture["metrics"];
    let impressions = &metrics["impressions"];
    let detail = &metrics["author_analytics"]["impressions"];
    let backend = format!("{}/analytics",capture["permalink"].as_str().unwrap_or(""));
    let impressions_ok = impressions.as_u64().is_some()
        && metrics["impressions_source"]=="analytics_detail_page"
        && detail["source"]=="analytics_detail_page" && detail["count"]==*impressions
        && capture["evidence"]["backend_url"]==backend
        && metrics["impressions_unavailable"].is_null();
    let impressions_absent_ok = impressions.is_null() && metrics["impressions_source"].is_null() && detail.is_null()
        && metrics["impressions_unavailable"].as_str().map(|s| !s.is_empty()).unwrap_or(false);
    impressions_ok || impressions_absent_ok
}

// 指标 capture 的媒体闸门。expected 来自冻结的发布包形状，只读执行端
// 不能自报“有图/无图”改变期望；缺图、错图数、未加载一律拒绝落 received。
fn valid_capture_media(packet: &Value, capture: &Value) -> bool {
    let expected = packet["media_expectation"].as_u64().unwrap_or(0);
    let observed = capture["readback"]["image_count"].as_u64().unwrap_or(0);
    if observed != expected { return false }
    if expected == 0 { return true }
    capture["readback"]["image_loaded"] == true
}

fn daily_blocked(tx: &Connection) -> ApiResult<bool> {
    Ok(crate::browser_work::held_for(tx, ACCOUNT, "x-short")?.is_some()
        || crate::browser_work::held_for(tx, ACCOUNT, "x-metrics")?.is_some())
}

fn reader_ready(tx:&Connection,now:chrono::DateTime<chrono::Utc>,minimum_patch:u32) -> ApiResult<bool> {
    let driver:Option<(String,String)>=tx.query_row("SELECT version,last_seen_at FROM article_transport_driver WHERE id=1",
        [],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(anyhow::Error::from)?;
    Ok(driver.is_some_and(|(v,seen)|{
        let ver=v.split('.').map(str::parse::<u32>).collect::<Result<Vec<_>,_>>().ok();
        let recent=chrono::DateTime::parse_from_rfc3339(&seen).ok().is_some_and(|at|
            at>=now-chrono::Duration::seconds(90)&&at<=now+chrono::Duration::seconds(5));
        ver.as_deref().is_some_and(|n|n.len()==3&&n>=&[0,3,minimum_patch])&&recent
    }))
}

fn resume_daily_after_worker_failure(tx:&Connection,now:chrono::DateTime<chrono::Utc>,now_supports_mention:bool)->ApiResult<usize>{
    if daily_blocked(tx)?{return Err(no("访问停点仍有效，未续行"))}
    if !reader_ready(tx,now,if now_supports_mention{113}else{112})?{return Err(no("尚未见到符合本次修复要求的读取端，未续行"))}
    let zone=chrono::FixedOffset::east_opt(8*3600).unwrap();
    let day=now.with_timezone(&zone).date_naive().format("%Y-%m-%d").to_string();
    let target=now.with_timezone(&zone).to_rfc3339();
    let at=now.to_rfc3339();
    let deadline=(now+chrono::Duration::hours(2)).to_rfc3339();
    tx.execute("INSERT OR IGNORE INTO x_post_metrics_jobs
        (post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at)
        SELECT j.id,'','','每日回采续行',CASE WHEN ?5 THEN
            json_set(m.packet,'$.resume_of',m.id,'$.repair','inline_mention_markup')
            ELSE json_set(m.packet,'$.resume_of',m.id) END,'queued',?4,?2,?1
        FROM x_post_metrics_jobs m JOIN browser_extension_jobs j ON j.id=m.post_job
        WHERE date(m.target_at,'+8 hours')=?3 AND m.state='failed'
          AND ((NOT ?5 AND json_type(m.packet,'$.resume_of') IS NULL
            AND json_extract(m.receipt,'$.outcome')='failed' AND json_extract(m.receipt,'$.reason')='publicDocument is not defined')
          OR (?5 AND json_type(m.packet,'$.repair') IS NULL AND json_extract(m.receipt,'$.outcome')='unknown'
            AND json_extract(m.receipt,'$.readback.reason')='original_body_layout_unconfirmed'
            AND json_extract(m.receipt,'$.readback.body_difference') IS NULL
            AND json_type(m.receipt,'$.readback.reader_tab.document_id')='text'
            AND json_array_length(m.receipt,'$.readback.emoji_observation')>0
            AND NOT EXISTS(SELECT 1 FROM json_each(m.receipt,'$.readback.emoji_observation') e
              WHERE json_extract(e.value,'$.visible') IS NOT 1 OR json_extract(e.value,'$.loaded') IS NOT 1)))
          AND j.purpose='publish' AND j.engine='chrome' AND j.state='unknown'
          AND j.intent_at=json_extract(m.packet,'$.daily_reconcile.intent')
          AND NOT EXISTS(SELECT 1 FROM x_daily_access_holds h WHERE h.post_job=j.id)
          AND NOT EXISTS(SELECT 1 FROM x_post_metrics_jobs active WHERE active.post_job=j.id
            AND active.state IN ('queued','claimed','reading')
            AND json_extract(active.packet,'$.daily_reconcile.intent')=j.intent_at)
          AND NOT EXISTS(SELECT 1 FROM browser_extension_preparation_events e WHERE e.job=j.id
            AND e.kind='writeoff' AND json_extract(e.body,'$.prior_intent_at')=j.intent_at)
          AND NOT EXISTS(SELECT 1 FROM x_post_metrics_jobs other WHERE other.post_job=j.id
              AND date(other.target_at,'+8 hours')=?3 AND json_extract(other.packet,'$.daily_reconcile.intent')=j.intent_at
              AND (other.id>m.id OR (NOT ?5 AND (other.state<>'failed' OR json_extract(other.receipt,'$.outcome') IS NOT 'failed'
                   OR json_extract(other.receipt,'$.reason') IS NOT 'publicDocument is not defined'))))",
        params![at,deadline,day,target,now_supports_mention]).map_err(|e|anyhow::Error::from(e).into())
}

fn queue_daily_short_checks(tx: &Connection, now: chrono::DateTime<chrono::Utc>) -> ApiResult<()> {
    if daily_blocked(tx)? { return Ok(()) }
    let zone = chrono::FixedOffset::east_opt(8*3600).unwrap();
    let today = now.with_timezone(&zone).date_naive().format("%Y-%m-%d");
    let target = format!("{today}T00:00:00+08:00");
    let at = now.to_rfc3339();
    let deadline = (now + chrono::Duration::hours(2)).to_rfc3339();
    tx.execute("UPDATE x_post_metrics_jobs AS m SET state='failed',finished_at=?1,
        receipt=json_object('outcome','failed','reason','original_no_longer_pending','at',?1)
        WHERE m.state='queued' AND json_type(m.packet,'$.daily_reconcile')='object'
        AND NOT EXISTS(SELECT 1 FROM browser_extension_jobs j WHERE j.id=m.post_job AND j.state='unknown'
            AND j.intent_at=json_extract(m.packet,'$.daily_reconcile.intent'))",[&at]).map_err(anyhow::Error::from)?;
    // Old narrow stops have no number for the existing manual acknowledgement
    // command. Bind each to the specific read attempt, never to the whole account.
    let mut pending=tx.prepare("SELECT h.id,h.task,h.receipt FROM x_daily_access_holds h
        WHERE NOT EXISTS(SELECT 1 FROM firefox_account_stop_scopes s WHERE s.scope='x-daily:'||h.id)")
        .map_err(anyhow::Error::from)?;
    let holds=pending.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?)))
        .map_err(anyhow::Error::from)?.collect::<Result<Vec<_>,_>>().map_err(anyhow::Error::from)?;
    for (id,task,raw) in holds {
        let receipt:Value=serde_json::from_str(&raw).map_err(anyhow::Error::from)?;
        let read=&receipt["readback"];
        let event=read["narrow_stops"].as_array().and_then(|a|a.iter().find(|n|
            matches!(n["http_status"].as_u64(),Some(401|403|429)))).unwrap_or(read);
        let reason=match event["http_status"].as_u64(){
            Some(401)=>"login",Some(403)=>"forbidden",Some(429)=>"rate_limit",_=>"access_stop"
        };
        crate::browser_work::record_observed_stop(tx,ACCOUNT,task,reason,&format!("x-daily:{id}"),
            "daily_readback",&format!("每日对账 #{id}"),event)?;
    }
    // Never arm a job that is still finishing its original submission or was written off.
    tx.execute("INSERT OR IGNORE INTO x_post_metrics_jobs
        (post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at)
        SELECT j.id,'','','每日回采',json_object('post_job',j.id,'daily_reconcile',json_object('intent',j.intent_at)),
            'queued',CASE WHEN EXISTS(SELECT 1 FROM x_post_metrics_jobs m
                WHERE m.post_job=j.id AND m.target_at=?1) THEN ?2 ELSE ?1 END,?3,?2
        FROM browser_extension_jobs j
        WHERE j.purpose='publish' AND j.engine='chrome' AND j.state='unknown'
          AND julianday(j.intent_at)<=julianday(?2,'-60 seconds')
          AND (j.receipt IS NOT NULL OR julianday(j.deadline)<=julianday(?2))
          AND json_type(j.package,'$.body')='text'
          AND trim(json_extract(j.package,'$.body'))<>''
          AND NOT EXISTS (SELECT 1 FROM browser_extension_preparation_events e WHERE e.job=j.id
            AND e.kind='writeoff' AND json_extract(e.body,'$.prior_intent_at')=j.intent_at)
          AND NOT EXISTS (SELECT 1 FROM x_post_metrics_jobs m WHERE m.post_job=j.id
            AND json_extract(m.packet,'$.daily_reconcile.intent')=j.intent_at
            AND (date(m.target_at,'+8 hours')=date(?1,'+8 hours')
              OR date(m.claimed_at,'+8 hours')=date(?1,'+8 hours')
              OR (m.state IN ('queued','claimed','reading') AND julianday(m.deadline)>julianday(?2))))
          AND NOT EXISTS(SELECT 1 FROM x_daily_access_holds h WHERE h.post_job=j.id)",
        params![target,at,deadline])
        .map_err(anyhow::Error::from)?;
    Ok(())
}

pub(crate) fn automatic_short_claim(tx: &Connection, short: i64, request: &Value,
    at: &str, expected_state: &str) -> ApiResult<(i64, String, String)> {
    let key = request["id"].as_i64().ok_or_else(||no("缺每日只读单编号"))?;
    let lease = request["lease"].as_str().ok_or_else(||no("缺每日只读租约"))?;
    if lease.is_empty() { return Err(no("缺每日只读租约")) }
    tx.query_row("SELECT j.id,json_extract(j.packet,'$.daily_reconcile.intent'),j.deadline
        FROM x_post_metrics_jobs j WHERE id=?1 AND lease=?2 AND post_job=?3 AND state=?4
          AND json_type(j.packet,'$.daily_reconcile.intent')='text' AND julianday(j.deadline)>julianday(?5)
          AND (?4='reading' OR NOT EXISTS(SELECT 1 FROM x_daily_access_holds h WHERE h.post_job=j.post_job))",
        params![key,lease,short,expected_state,at],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))
        .optional().map_err(anyhow::Error::from)?.ok_or_else(||no("每日只读单、状态或租约不符"))
}

pub(crate) fn settle_short_check(tx:&Connection, key:i64, short:i64, result:&str,
    readback:&Value, at:&str) -> ApiResult<()> {
    let confirmed=result=="confirmed";
    let mut receipt=json!({"outcome":if confirmed {"reconciled"}else{result},
        "captured_at":at,"post_job":short,"readback":readback});
    if !confirmed {
        // 同一意图已被 read_scan_verify 独立核实时,如实单独记录该来源;
        // 未命中/受限的结局原样保留,绝不虚构回读成功。链接时刻引自扫描
        // 确认存执本身,不是回读推断。
        let stored:Option<String>=tx.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=?1 AND state='confirmed'
            AND json_extract(receipt,'$.settled_by')='read_scan_verify'",[short],|r|r.get(0)).optional().map_err(anyhow::Error::from)?.flatten();
        if let Some(scan)=stored.and_then(|s|serde_json::from_str::<Value>(&s).ok()){
            receipt["independent_confirmation"]=json!({"source":"read_scan_verify",
                "permalink":scan["permalink"],"published_at":scan["published_at"],
                "note":"原发布单已由扫描确认路径独立落账 confirmed;每日回读未命中或受限,结局如实保留"});
        }
    }
    let url=readback["permalink"].as_str().filter(|_|confirmed).unwrap_or("");
    let status=parse_permalink(url,ACCOUNT).unwrap_or_default();
    tx.execute("UPDATE x_post_metrics_jobs SET state=?2,receipt=?3,finished_at=?4,lease=NULL,permalink=?5,status_id=?6
        WHERE id=?1",params![key,if confirmed{"received"}else{"failed"},receipt.to_string(),at,url,status])
        .map_err(anyhow::Error::from)?;
    if confirmed {
        // 指标回采授单幂等收窄到同一对账(reconcile key,站长 12-14 退回意见):
        // 终身去重撤销——历史失败或其他时段的单绝不压制新回采;
        // 只有本对账已武装且该单未失败/未交付中断时才不重复派单。
        // 武装包内 reconcile_of 记每日对账单号,是同一对账幂等的唯一判据。
        let already:i64=tx.query_row("SELECT count(*) FROM x_post_metrics_jobs
            WHERE post_job=?1 AND json_type(packet,'$.daily_reconcile') IS NULL
              AND json_extract(packet,'$.reconcile_of')=?2 AND state<>'failed' AND state<>'undelivered'",
            params![short,key],|r|r.get(0)).map_err(anyhow::Error::from)?;
        if already==0 {
            let deadline=(chrono::DateTime::parse_from_rfc3339(at).map_err(anyhow::Error::from)?
                + chrono::Duration::hours(2)).to_rfc3339();
            let mut packet=freeze_packet(&json!({"job":short,"permalink":url,"status_id":status}),None);
            packet["reconcile_of"]=json!(key);
            tx.execute("INSERT OR IGNORE INTO x_post_metrics_jobs(post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at)
                VALUES(?1,?2,?3,'每日回采',?4,'queued',?5,?6,?5)",params![short,url,status,packet.to_string(),at,deadline])
                .map_err(anyhow::Error::from)?;
        }
    }
    Ok(())
}

fn reader_cleanup_status(c: &Connection, request: &Value) -> ApiResult<Value> {
    let candidates=request["candidates"].as_array().filter(|a|a.len()<=12).ok_or_else(||no("标签核对批次不符"))?;
    let mut terminal=Vec::new();
    for item in candidates {
        let (Some(tab),Some(win),Some(key),Some(doc),Some(opened))=(item["tab_id"].as_i64(),item["window_id"].as_i64(),
            item["key"].as_i64(),item["document_id"].as_str(),item["opened_at"].as_str()) else{continue};
        if tab<1||win<1||key==0||doc.is_empty()||doc.len()>80||opened.len()>40 {continue}
        let lane=item["lane"].as_str().unwrap_or("");
        let row:Option<(i64,String)>=if let (Some(id),Some(claimed))=(item["attempt"]["id"].as_i64(),item["attempt"]["claimed_at"].as_str()) {
            c.query_row("SELECT id,state FROM x_post_metrics_jobs WHERE id=?1 AND post_job=?2 AND claimed_at=?3
                AND julianday(claimed_at)<=julianday(?4) AND lease IS NULL AND json_valid(receipt)=1
                AND ((?5='short' AND json_type(packet,'$.daily_reconcile')='object') OR
                     (?5='x-post-metrics' AND json_type(packet,'$.daily_reconcile') IS NOT 'object'))
                AND ((state='undelivered' AND json_extract(receipt,'$.outcome')='undelivered') OR
                     (finished_at IS NOT NULL AND julianday(?4)<=julianday(finished_at) AND
                      ((state='received' AND json_extract(receipt,'$.outcome') IN ('capture','reconciled')) OR
                       (state='failed' AND json_extract(receipt,'$.outcome') IN ('failed','unknown')))))
                AND json_extract(receipt,'$.detail.reason') IS NOT 'rate_limit'
                AND json_type(receipt,'$.evidence.backend_failure.stop') IS NOT 'object'",
                params![id,key,claimed,opened,lane],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(anyhow::Error::from)?
        }else if lane=="short" && key>0 && item["attempt"].is_null(){
            let url=item["url"].as_str().unwrap_or("");
            if parse_permalink(url,ACCOUNT).is_none(){continue}
            c.query_row("SELECT id,state FROM x_post_metrics_jobs WHERE post_job=?1 AND json_type(packet,'$.daily_reconcile')='object'
                AND state='received' AND finished_at IS NOT NULL AND lease IS NULL AND claimed_at IS NOT NULL
                AND julianday(claimed_at)<=julianday(?2) AND julianday(?2)<=julianday(finished_at)
                AND json_extract(receipt,'$.outcome')='reconciled' AND json_extract(receipt,'$.readback.permalink')=?3
                AND json_extract(receipt,'$.readback.reader_tab.tab_id')=?4
                AND json_extract(receipt,'$.readback.reader_tab.window_id')=?5
                AND json_extract(receipt,'$.readback.reader_tab.document_id')=?6 LIMIT 1",
                params![key,opened,url,tab,win,doc],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(anyhow::Error::from)?
        }else{None};
        if let Some((id,state))=row {terminal.push(json!({"tab_id":tab,"receipt_id":id,"state":state}));}
    }
    Ok(json!({"terminal":terminal}))
}

pub(crate) async fn apply(State(app): State<Arc<App>>, h: HeaderMap, Json(v): Json<Value>) -> ApiResult<Json<Value>> {
    // 与短帖/名单同构:授单/维护只在工作台页面,领取/交回/可见性允许已配对扩展。
    const EXTENSION_ACTIONS: [&str; 4] = ["next", "claim", "visibility", "finish"];
    let action_field = v["action"].as_str().unwrap_or("");
    if action_field=="reader_cleanup_status" {
        crate::extension_jobs::require_paired(&app,&h)?;
        return Ok(Json(reader_cleanup_status(&*(crate::connection(&app.db)?),&v)?));
    }
    if EXTENSION_ACTIONS.contains(&action_field) {
        crate::extension_jobs::host_or_paired(&app, &h)?;
    } else {
        crate::same_host(&app, &h)?;
    }
    let mut c = crate::connection(&app.db)?;
    let tx = c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|e| anyhow::Error::from(e))?;
    let now = chrono::Utc::now();
    let at = now.to_rfc3339();
    settle_expired(&tx, &at)?;
    let action = v["action"].as_str().unwrap_or("");
    let response = match action {
        "resume_daily_after_worker_failure" => {
            if !crate::task_admin::dispatch_enabled(&tx,"x-post-metrics")? {return Err(no("X 指标回采车道未开启"))}
            let mention=match v["repair"].as_str(){
                None=>false,Some("inline_mention_markup")=>true,_=>return Err(no("不支持的技术续行类型")),
            };
            json!({"readonly":true,"resumed":resume_daily_after_worker_failure(&tx,now,mention)?})
        },
        "scan" => {
            // 工作台可见的候选盘点:每篇已确认自有帖及其回采状态。
            let posts = eligible_posts(&tx)?;
            let mut rows = Vec::new();
            for post in &posts {
                let job_id = post["job"].as_i64().unwrap_or(0);
                let mut stmt = tx.prepare(
                    "SELECT id, state, target_at, deadline, receipt FROM x_post_metrics_jobs
                     WHERE post_job=?1 ORDER BY id DESC LIMIT 6",
                ).map_err(|e| anyhow::Error::from(e))?;
                let runs: Vec<Value> = stmt.query_map([job_id], |r| {
                    Ok(json!({
                        "id": r.get::<_, i64>(0)?, "state": r.get::<_, String>(1)?,
                        "target_at": r.get::<_, String>(2)?, "deadline": r.get::<_, String>(3)?,
                        "receipt": r.get::<_, Option<String>>(4)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
                    }))
                }).map_err(|e| anyhow::Error::from(e))?.filter_map(|x| x.ok()).collect();
                rows.push(json!({"post": post, "runs": runs}));
            }
            json!({"posts": rows, "channel_enabled": crate::task_admin::dispatch_enabled(&tx, "x-post-metrics").unwrap_or(false)})
        },
        "grant" => {
            // 授单:对已确认自有帖排一次只读回采。目标时间必须在未来,
            // 同一帖同一目标时刻幂等(唯一键),重复授单返回已有单不重复排。
            // 定时节奏没有文献出处,不编造固定间隔;回采时刻由授单指定。
            let post_job = v["post_job"].as_i64().ok_or_else(|| no("缺发布单编号"))?;
            let target = v["target_at"].as_str().unwrap_or("");
            let target_dt = chrono::DateTime::parse_from_rfc3339(target).map_err(|_| no("目标时刻需 RFC3339 带时区"))?.with_timezone(&chrono::Utc);
            if target_dt <= now { return Err(no("目标时刻必须在未来")) }
            let actor = v["actor"].as_str().unwrap_or("").trim();
            if actor.is_empty() || actor.chars().count() > 64 { return Err(no("授单需要办理人")) }
            if !crate::task_admin::dispatch_enabled(&tx, "x-post-metrics").map_err(|e| anyhow::Error::from(e))? {
                return Err(no("X 帖子指标回采车道未开启,未授单"));
            }
            let posts = eligible_posts(&tx)?;
            let Some(post) = posts.iter().find(|p| p["job"].as_i64() == Some(post_job)) else {
                return Err(no("该单缺少自有作品链接或带提交意图的冻结稿，不能回采"));
            };
            let existing: Option<(i64, String)> = tx.query_row(
                "SELECT id, state FROM x_post_metrics_jobs WHERE post_job=?1 AND target_at=?2",
                params![post_job, target_dt.to_rfc3339()], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional().map_err(|e| anyhow::Error::from(e))?;
            if let Some((id, state)) = existing {
                tx.commit().map_err(|e| anyhow::Error::from(e))?;
                return Ok(Json(json!({"ok": true, "idempotent": true, "job_id": id, "state": state,
                    "note": "同一帖同一目标时刻的回采单已存在,未重复排"})));
            }
            // 执行窗:目标时刻起 2 小时。窗口长度是实现选择(同短帖执行窗),
            // 过期结算不补采,与短帖同纪律。
            let deadline = (target_dt + chrono::Duration::hours(2)).to_rfc3339();
            let media_expectation = expected_media(&tx, post);
            let packet = freeze_packet(post, media_expectation);
            tx.execute(
                "INSERT INTO x_post_metrics_jobs(post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at)
                 VALUES(?1,?2,?3,?4,?5,'queued',?6,?7,?8)",
                params![post_job, post["permalink"].as_str().unwrap_or(""), post["status_id"].as_str().unwrap_or(""),
                    actor, packet.to_string(), target_dt.to_rfc3339(), deadline, at],
            ).map_err(|e| anyhow::Error::from(e))?;
            let id = tx.last_insert_rowid();
            json!({"ok": true, "job_id": id, "target_at": target_dt.to_rfc3339(), "deadline": deadline})
        },
        "next" => {
            if !crate::task_admin::dispatch_enabled(&tx, "x-post-metrics").map_err(|e| anyhow::Error::from(e))? {
                json!({"job": null, "channel_enabled": false})
            } else {
                let capable=v["daily_reconcile"]==true;
                let held=daily_blocked(&tx)?;
                let cleanup_ready=capable&&reader_ready(&tx,now,112)?;
                let mention_ready=capable&&v["inline_mention_readback"]==true&&reader_ready(&tx,now,113)?;
                if capable&&!held { queue_daily_short_checks(&tx,now)?; }
                if crate::browser_work::held_for(&tx,ACCOUNT,"x-metrics")?.is_some() {
                    tx.commit().map_err(anyhow::Error::from)?;
                    return Ok(Json(json!({"job":null,"access_stop":true})))
                }
                let busy: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM x_post_metrics_jobs WHERE state IN ('claimed','reading') AND julianday(deadline)>julianday(?1))",
                    [at.as_str()], |r| r.get(0),
                ).map_err(|e| anyhow::Error::from(e))?;
                let id: Option<i64> = if busy { None } else {
                    tx.query_row(
                        "SELECT id FROM x_post_metrics_jobs WHERE state='queued' AND julianday(target_at)<=julianday(?1) AND julianday(deadline)>julianday(?1)
                         AND (json_type(packet,'$.lookup') IS NOT 'object' OR ?2)
                         AND (json_type(packet,'$.daily_reconcile') IS NOT 'object' OR (?3
                            AND NOT EXISTS(SELECT 1 FROM x_daily_access_holds h WHERE h.post_job=x_post_metrics_jobs.post_job)
                            AND NOT EXISTS(
                            SELECT 1 FROM browser_extension_preparation_events e WHERE e.job=x_post_metrics_jobs.post_job
                            AND e.kind='manual_public_readback' AND julianday(e.at)>julianday(?1,'-2 minutes'))))
                         AND ((json_type(packet,'$.retry_of') IS NULL AND json_type(packet,'$.resume_of') IS NULL) OR ?4)
                         AND (json_extract(packet,'$.repair') IS NOT 'inline_mention_markup' OR ?5)
                         ORDER BY target_at,id LIMIT 1",
                        params![at.as_str(),v["profile_lookup"]==true,capable&&!held,cleanup_ready,mention_ready], |r| r.get(0),
                    ).optional().map_err(|e| anyhow::Error::from(e))?
                };
                match id {
                    Some(id) => json!({"job": {"id": id}}),
                    None => json!({"job": null}),
                }
            }
        },
        "claim" => {
            let id = v["id"].as_i64().ok_or_else(|| no("缺编号"))?;
            if !crate::task_admin::dispatch_enabled(&tx, "x-post-metrics").map_err(|e| anyhow::Error::from(e))? {
                return Err(no("X 帖子指标回采车道已暂停,不能领取"));
            }
            let busy: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM x_post_metrics_jobs WHERE state IN ('claimed','reading') AND id<>?1 AND julianday(deadline)>julianday(?2))",
                params![id, at], |r| r.get(0),
            ).map_err(|e| anyhow::Error::from(e))?;
            if busy { return Err(no("另一篇帖子正在回采,等它交回")) }
            let row: Option<(String, String, String,i64)> = tx.query_row(
                "SELECT packet, target_at, deadline, post_job FROM x_post_metrics_jobs WHERE id=?1 AND state='queued' AND julianday(target_at)<=julianday(?2) AND julianday(deadline)>julianday(?2)",
                params![id, at], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?,r.get(3)?)),
            ).optional().map_err(|e| anyhow::Error::from(e))?;
            let Some((packet, target_at, deadline,post_job)) = row else {
                return Err(no("这份回采单不在可领取状态(未到点、已过窗或已被领)"));
            };
            let frozen:Value=serde_json::from_str(&packet).map_err(anyhow::Error::from)?;
            if crate::browser_work::held_for(&tx,ACCOUNT,"x-metrics")?.is_some() {return Err(no("仍有指标回采访问停点"))}
            if frozen["daily_reconcile"].is_object() {
                if v["daily_reconcile"]!=true||daily_blocked(&tx)? {return Err(no("每日只读对账当前不可领"))}
                if (frozen["retry_of"].is_number()||frozen["resume_of"].is_number())&&!reader_ready(&tx,now,112)?{
                    return Err(no("安全收页读取端尚未就绪，不能续领"))
                }
                if frozen["repair"]=="inline_mention_markup"&&(v["inline_mention_readback"]!=true||!reader_ready(&tx,now,113)?){
                    return Err(no("读取端尚不能核验实页提及标签"))
                }
                let available:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_jobs j JOIN x_post_metrics_jobs m
                    ON m.post_job=j.id WHERE m.id=?1 AND j.state='unknown' AND j.purpose='publish'
                    AND j.intent_at=json_extract(m.packet,'$.daily_reconcile.intent')
                    AND NOT EXISTS(SELECT 1 FROM x_daily_access_holds h WHERE h.post_job=j.id)
                    AND NOT EXISTS(SELECT 1 FROM browser_extension_preparation_events e WHERE e.job=j.id
                        AND e.kind='manual_public_readback' AND julianday(e.at)>julianday(?2,'-2 minutes')))",
                    params![id,at],|r|r.get(0)).map_err(anyhow::Error::from)?;
                if !available {return Err(no("原单已不待核或正在人工对账"))}
            }
            if frozen["lookup"].is_object() && v["profile_lookup"]!=true {return Err(no("本单需支持主页查找的读取端"))}
            let lease: String = tx.query_row("SELECT lower(hex(randomblob(24)))", [], |r| r.get(0)).map_err(|e| anyhow::Error::from(e))?;
            tx.execute(
                "UPDATE x_post_metrics_jobs SET state='claimed', claimed_at=?1, lease=?2 WHERE id=?3",
                params![at, lease, id],
            ).map_err(|e| anyhow::Error::from(e))?;
            tx.commit().map_err(|e| anyhow::Error::from(e))?;
            let packet_json: Value = serde_json::from_str(&packet).map_err(anyhow::Error::from)?;
            return Ok(Json(json!({"job": {"id": id, "lease": lease, "claimed_at":at,"post_job":post_job,"packet": packet_json,
                "target_at": target_at, "deadline": deadline}})));
        },
        "visibility" => {
            // 可见性:本通道的下一单/在办状态,供扩展决定是否值得开工。
            // 访问停点不阻塞纯本地查询,只如实上报。
            let active: Option<Value> = tx.query_row(
                "SELECT id, state, deadline FROM x_post_metrics_jobs WHERE state IN ('claimed','reading') AND julianday(deadline)>julianday(?1) LIMIT 1",
                [at.as_str()], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "state": r.get::<_, String>(1)?, "deadline": r.get::<_, String>(2)?})),
            ).optional().map_err(|e| anyhow::Error::from(e))?;
            let next_due: Option<String> = tx.query_row(
                "SELECT target_at FROM x_post_metrics_jobs WHERE state='queued' AND julianday(deadline)>julianday(?1) ORDER BY target_at LIMIT 1",
                [at.as_str()], |r| r.get(0),
            ).optional().map_err(|e| anyhow::Error::from(e))?.flatten();
            json!({"channel_enabled": crate::task_admin::dispatch_enabled(&tx, "x-post-metrics").unwrap_or(false),
                "active": active, "next_due_at": next_due})
        },
        "finish" => {
            let id = v["id"].as_i64().ok_or_else(|| no("缺编号"))?;
            let lease = v["lease"].as_str().unwrap_or("");
            let row: Option<(String, String)> = tx.query_row(
                "SELECT state, packet FROM x_post_metrics_jobs WHERE id=?1 AND lease=?2",
                params![id, lease], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional().map_err(|e| anyhow::Error::from(e))?;
            let Some((state, packet)) = row else { return Err(no("回采单或租约不符")) };
            if state == "received" || state == "failed" {
                let receipt: Option<String> = tx.query_row("SELECT receipt FROM x_post_metrics_jobs WHERE id=?1", [id], |r| r.get(0))
                    .optional().map_err(|e| anyhow::Error::from(e))?.flatten();
                tx.commit().map_err(|e| anyhow::Error::from(e))?;
                return Ok(Json(json!({"ok": true, "idempotent": true,
                    "receipt": receipt.and_then(|s| serde_json::from_str::<Value>(&s).ok())})));
            }
            if state != "claimed" && state != "reading" { return Err(no("这份回采单不在交回状态")) }
            let outcome = v["outcome"].as_str().unwrap_or("");
            let packet_json: Value = serde_json::from_str(&packet).map_err(anyhow::Error::from)?;
            if packet_json["daily_reconcile"].is_object()&&outcome=="capture" {
                return Err(no("先按原发布单核实，再采指标"))
            }
            match outcome {
                "capture" => {
                    // 捕获账身份核验:permalink/status_id 必须与冻结包逐字一致,
                    // 绝不让错页的读数落到这篇帖的账上。
                    let capture = &v["capture"];
                    if capture.is_null() { return Err(no("缺捕获账")) }
                    let mut mismatches = Vec::new();
                    if packet_json["permalink"].is_null() && packet_json["lookup"].is_object() {
                        let found=&capture["evidence"]["profile_match"];
                        let id=capture["permalink"].as_str().and_then(|u|parse_permalink(u,"@ymtuanlive"));
                        let when=capture["published_at"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok());
                        let intent=packet_json["lookup"]["intent"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok());
                        let latest=packet_json["lookup"]["expires_at"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok()).map(|v|v.timestamp_millis()).unwrap_or_else(||now.timestamp_millis()).min(now.timestamp_millis());
                        let post_ms=id.as_deref().and_then(|s|s.parse::<u64>().ok()).map(|n|(n>>22) as i64+1288834974657);
                        if id.is_none() || id.as_deref()!=capture["status_id"].as_str() || found["url"]!=capture["permalink"] ||
                            found["body"]!=packet_json["lookup"]["body"] || found["title"]!=packet_json["lookup"]["title"] || found["account"]!="@ymtuanlive" ||
                            found["profile"]!=packet_json["lookup"]["profile"] || found["published_at"]!=capture["published_at"] ||
                            !when.zip(intent).is_some_and(|(t,i)|t>=i-chrono::Duration::minutes(1)&&t<=now && post_ms.is_some_and(|ms|ms>=i.timestamp_millis()-2000&&ms<=latest&&(ms-t.timestamp_millis()).abs()<60000)) {
                            return Err(no("主页找到的文章与原稿、账号或时间不符"))
                        }
                    }else{
                    if capture["permalink"].as_str() != packet_json["permalink"].as_str() {
                        mismatches.push("permalink 与冻结包不符");
                    }
                    if capture["status_id"].as_str() != packet_json["status_id"].as_str() {
                        mismatches.push("status_id 与冻结包不符");
                    }
                    }
                    if capture["author"].as_str() != Some("@ymtuanlive") {
                        mismatches.push("作者不符");
                    }
                    if !valid_capture_media(&packet_json, capture) {
                        mismatches.push("媒体数与已审原稿不符或未完整加载");
                    }
                    if !mismatches.is_empty() {
                        return Err(no(&format!("捕获账身份核验未过:{}", mismatches.join(";"))));
                    }
                    // 指标来源纪律:后台数据(impressions 及详情页指标)只在确实
                    // 读到作者可见入口时入账,并标明来源;读不到必须带原因,绝不
                    // 允许只给公开栏数字却标成后台。
                    let metrics = &capture["metrics"];
                    if !valid_impressions(capture) {
                        return Err(no("曝光指标必须要么带来源的后台读数,要么带缺失原因"));
                    }
                    let receipt = json!({
                        "captured_at": at, "outcome": "capture", "permalink":capture["permalink"],"status_id":capture["status_id"],
                        "public_status":if ["views","replies","reposts","likes","bookmarks"].iter().any(|k|metrics[*k]["count"].is_u64()){"read"}else{"not_observed"},"author_status":if metrics["impressions"].is_null(){"incomplete"}else{"read"},
                        "media_expectation": packet_json["media_expectation"],
                        "readback": capture["readback"],
                        "metrics": metrics, "evidence": capture["evidence"],
                    });
                    tx.execute(
                        "UPDATE x_post_metrics_jobs SET state='received', receipt=?1, finished_at=?2, lease=NULL,permalink=?4,status_id=?5 WHERE id=?3",
                        params![receipt.to_string(), at, id,capture["permalink"].as_str(),capture["status_id"].as_str()],
                    ).map_err(|e| anyhow::Error::from(e))?;
                    tx.commit().map_err(|e| anyhow::Error::from(e))?;
                    return Ok(Json(json!({"ok": true, "receipt": receipt})));
                },
                "stop" | "failed" => {
                    let reason = v["reason"].as_str().unwrap_or("unconfirmed");
                    let receipt = json!({"at": at, "outcome": outcome, "reason": reason,
                        "detail": v["detail"]});
                    tx.execute(
                        "UPDATE x_post_metrics_jobs SET state='failed', receipt=?1, finished_at=?2, lease=NULL WHERE id=?3",
                        params![receipt.to_string(), at, id],
                    ).map_err(|e| anyhow::Error::from(e))?;
                    tx.commit().map_err(|e| anyhow::Error::from(e))?;
                    return Ok(Json(json!({"ok": true, "receipt": receipt})));
                },
                _ => return Err(no("结局必须是 capture/stop/failed")),
            }
        },
        _ => return Err(no("未知动作")),
    };
    tx.commit().map_err(|e| anyhow::Error::from(e))?;
    Ok(Json(response))
}

// 届满死单结算:领了没交回且过窗的单转为 undelivered,释放串行位。
// 不补采,与短帖同纪律。
fn settle_expired(tx: &Connection, at: &str) -> ApiResult<()> {
    tx.execute(
        "UPDATE x_post_metrics_jobs SET state='undelivered',
          receipt=json_object('at',?1,'outcome','undelivered','reason','lease_expired_without_delivery'),
          lease=NULL
         WHERE (state IN ('claimed','reading') OR (state='queued' AND json_type(packet,'$.daily_reconcile')='object'))
           AND receipt IS NULL AND julianday(deadline)<=julianday(?1)",
        [at],
    ).map_err(|e| anyhow::Error::from(e))?;
    // claimed 掉线回收(站长 12-14 裁定,item 269 实证):claimed 表示执行端
    // 刚领走还没开始读,正常秒级推进到 reading;超 15 分钟仍停在 claimed
    // 即执行端已死,转 undelivered 释放单飞串行位——269 死单占坑两小时
    // 阻塞 270 的教训。reading 与其它状态一个字不动:reading 是执行端
    // 明确在推进,慢读保护窗仍由 deadline 单独守。
    tx.execute(
        "UPDATE x_post_metrics_jobs SET state='undelivered',
          receipt=json_object('at',?1,'outcome','undelivered','reason','claimed_dropout_reclaimed'),
          lease=NULL
         WHERE state='claimed' AND receipt IS NULL AND claimed_at IS NOT NULL
           AND julianday(claimed_at)<=julianday(?1,'-15 minutes')",
        [at],
    ).map_err(|e| anyhow::Error::from(e))?;
    Ok(())
}

pub(crate) async fn read(State(app): State<Arc<App>>) -> ApiResult<Json<Value>> {
    let c = crate::connection(&app.db)?;
    let posts = eligible_posts(&c)?;
    let mut rows = Vec::new();
    for post in &posts {
        let job_id = post["job"].as_i64().unwrap_or(0);
        let mut stmt = c.prepare(
            "SELECT id, state, target_at, receipt, finished_at FROM x_post_metrics_jobs WHERE post_job=?1 ORDER BY id DESC LIMIT 4",
        ).map_err(|e| anyhow::Error::from(e))?;
        let runs: Vec<Value> = stmt.query_map([job_id], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "state": r.get::<_, String>(1)?, "target_at": r.get::<_, String>(2)?,
                "receipt": r.get::<_, Option<String>>(3)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
                "finished_at": r.get::<_, Option<String>>(4)?}))
        }).map_err(|e| anyhow::Error::from(e))?.filter_map(|x| x.ok()).collect();
        rows.push(json!({"post": post, "runs": runs}));
    }
    Ok(Json(json!({"posts": rows})))
}

#[cfg(test)]
mod capture_entry_tests {
    use super::*;
    use axum::extract::State;
    use axum::http::header::{HeaderValue, HOST};
    use std::path::PathBuf;
    use std::sync::Mutex;

    static DB_LOCK: Mutex<()> = Mutex::new(());

    fn test_app() -> Arc<App> {
        let db = std::env::temp_dir().join(format!("ym-ops-capture-{}.sqlite3", std::process::id()));
        let _ = std::fs::remove_file(&db);
        Arc::new(App {
            db, assets: PathBuf::new(), docs: PathBuf::new(), reader: PathBuf::new(),
            port: 8774, daily: true, host_control: None, task_clock: true, video_clock: false,
            video_bili_chrome: false, video_x_live: false, video_creator_live: false,
            growth_observer: false, relationship_legacy_baseline: false,
            x_dispatch_fixture: true, x_short_live: false,
            w1: crate::morning_w1::Execution::Disabled,
            w1_busy: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            forum_w2_native: false,
            round_source_busy: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            firefox_observer: None,
            observed_firefox: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shared_metrics: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            observation_clock: None,
        })
    }

    fn headers() -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(HOST, HeaderValue::from_static("127.0.0.1:8774"));
        h
    }

    fn seed_claimed(app: &Arc<App>, id: i64, status: &str, package: Value) -> String {
        let c = crate::connection(&app.db).unwrap();
        crate::browser_work::schema(&c).unwrap();
        crate::task_admin::schema(&c).unwrap();
        crate::video_metrics::schema(&c).unwrap();
        schema(&c).unwrap();
        c.execute("INSERT OR REPLACE INTO task_configs(task,enabled,at,weekday,version,effective_at)
            VALUES('x_post_metrics',1,'00:00',NULL,1,'2020-01-01T00:00:00+08:00')", []).unwrap();
        let now = chrono::Utc::now();
        let day = now.with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap()).date_naive().to_string();
        let deadline = (now + chrono::Duration::hours(2)).to_rfc3339();
        let permalink = format!("https://x.com/ymtuanlive/status/{status}");
        c.execute("INSERT OR REPLACE INTO browser_extension_jobs
            (id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,claimed_at,intent_at,receipt)
            VALUES(?1,?2,?3,'writer',1,'publish','chrome',?4,'confirmed',?5,?6,?5,?5,?7)",
            rusqlite::params![id, day, id, package.to_string(), deadline.clone(), deadline,
                json!({"permalink":permalink,"published_at":"2026-12-16T08:35:30Z"}).to_string()]).unwrap();
        let post = json!({"job":id,"permalink":permalink,"status_id":status});
        let packet = freeze_packet(&post, expected_media(&c, &post));
        let lease = format!("capture-lease-{id}");
        c.execute("INSERT INTO x_post_metrics_jobs
            (id,post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at,claimed_at,lease)
            VALUES(?1,?2,?3,?4,'测试',?5,'claimed',?6,?7,?6,?6,?8)",
            rusqlite::params![id,id,permalink,status,packet.to_string(),
                (now-chrono::Duration::seconds(10)).to_rfc3339(),deadline,lease]).unwrap();
        lease
    }

    fn capture(status: &str, images: u64, loaded: bool) -> Value {
        json!({
            "permalink": format!("https://x.com/ymtuanlive/status/{status}"),
            "status_id": status,
            "author": "@ymtuanlive",
            "readback": {"image_count": images, "image_loaded": loaded},
            "metrics": {"views":{"count":100},"impressions":null,
                "impressions_unavailable":"author_analytics_not_observed"},
            "evidence": {"backend_url":format!("https://x.com/ymtuanlive/status/{status}/analytics"),
                "profile_match":{"account":"@ymtuanlive"}}
        })
    }

    async fn apply(app: &Arc<App>, body: Value) -> ApiResult<Json<Value>> {
        super::apply(State(app.clone()), headers(), Json(body)).await
    }

    #[tokio::test]
    async fn capture_writes_and_readback_returns_correct_sample() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = test_app();
        let status = "2133118811200979417";
        let lease = seed_claimed(&app, 7801, status,
            json!({"media":{"id":"abc","mime":"image/png","href":"/media/abc"},"body":"正文"}));
        let out = apply(&app, json!({"action":"finish","id":7801,"lease":lease,"outcome":"capture","capture":capture(status,1,true)})).await.unwrap().0;
        assert_eq!(out["receipt"]["outcome"], json!("capture"));
        let read = super::read(State(app.clone())).await.unwrap().0;
        let run = read["posts"][0]["runs"][0].clone();
        assert_eq!(run["state"], json!("received"));
        assert_eq!(run["receipt"]["permalink"], format!("https://x.com/ymtuanlive/status/{status}"));
        assert_eq!(run["receipt"]["readback"]["image_count"], json!(1));
    }

    #[tokio::test]
    async fn wrong_post_missing_image_and_duplicate_finish_are_rejected() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = test_app();
        let status = "2133118811200979417";
        let lease = seed_claimed(&app, 7802, status,
            json!({"media":{"id":"abc","mime":"image/png","href":"/media/abc"},"body":"正文"}));
        assert!(apply(&app, json!({"action":"finish","id":7802,"lease":lease,"outcome":"capture","capture":capture("2139999999999999999",1,true)})).await.is_err());
        assert!(apply(&app, json!({"action":"finish","id":7802,"lease":lease,"outcome":"capture","capture":capture(status,0,false)})).await.is_err());
        let out = apply(&app, json!({"action":"finish","id":7802,"lease":lease,"outcome":"capture","capture":capture(status,1,true)})).await.unwrap().0;
        assert_eq!(out["receipt"]["outcome"], json!("capture"));
        let c = crate::connection(&app.db).unwrap();
        let (stored_state, stored_receipt): (String, String) = c.query_row(
            "SELECT state,receipt FROM x_post_metrics_jobs WHERE id=?1", [7802], |r| Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(stored_state, "received");
        let stored: Value = serde_json::from_str(&stored_receipt).unwrap();
        assert_eq!(stored["outcome"], json!("capture"));
    }

    #[tokio::test]
    async fn late_stop_and_rate_limit_are_recorded_without_fabricating_metrics() {
        let _guard = DB_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let app = test_app();
        let status = "2133118811200979417";
        let lease = seed_claimed(&app, 7803, status, json!({"body":"正文"}));
        let out = apply(&app, json!({"action":"finish","id":7803,"lease":lease,"outcome":"failed","reason":"rate_limit","detail":{"http_status":429}})).await.unwrap().0;
        assert_eq!(out["receipt"]["outcome"], json!("failed"));
        assert_eq!(out["receipt"]["reason"], json!("rate_limit"));
        let c = crate::connection(&app.db).unwrap();
        let reason: String = c.query_row("SELECT json_extract(receipt,'$.reason') FROM x_post_metrics_jobs WHERE id=?1", [7803], |r| r.get(0)).unwrap();
        assert_eq!(reason, "rate_limit");
    }
}

#[cfg(test)]
#[test]
fn daily_once_per_publish_intent_and_beijing_day() {
    let c=Connection::open_in_memory().unwrap();
    crate::browser_work::schema(&c).unwrap();
    c.execute_batch("CREATE TABLE IF NOT EXISTS role_work(id INTEGER,day TEXT);
        CREATE TABLE browser_extension_preparation_events(job INTEGER,kind TEXT,body TEXT);
        CREATE TABLE article_transport_driver(id INTEGER,version TEXT,last_seen_at TEXT);
        CREATE TABLE browser_extension_jobs(id INTEGER,purpose TEXT,engine TEXT,state TEXT,
            intent_at TEXT,deadline TEXT,receipt TEXT,package TEXT,task INTEGER);
        INSERT INTO browser_extension_jobs VALUES(209,'publish','chrome','unknown',
          '2026-12-12T08:57:04Z','2026-12-12T09:00:00Z','{}',json_object('body','原稿'),41);").unwrap();
    schema(&c).unwrap();
    let start="2026-12-12T13:00:00Z".parse::<chrono::DateTime<chrono::Utc>>().unwrap();
    let count=||c.query_row("SELECT count(*) FROM x_post_metrics_jobs",[],|r|r.get::<_,i64>(0)).unwrap();
    let offer=|hours,expected|{
        let now=start+chrono::Duration::hours(hours);
        settle_expired(&c,&now.to_rfc3339()).unwrap_or_else(|e|panic!("{}",e.1));
        queue_daily_short_checks(&c,now).unwrap_or_else(|e|panic!("{}",e.1));
        assert_eq!(count(),expected,"hour {hours}");
    };
    offer(0,1);
    offer(2,1); // expired without delivery, still the same day
    offer(3,2); // 00:00 Beijing
    settle_short_check(&c,2,209,"unknown",&json!({"read_status":"incomplete"}),
        "2026-12-12T16:01:00Z").unwrap_or_else(|e|panic!("{}",e.1));
    offer(4,2);
    offer(26,2);
    offer(27,3);
    settle_short_check(&c,3,209,"unknown",&json!({"reason":"profile_post_not_verified",
        "narrow_stops":[{"http_status":429,"reason":"rate_limit"}]}),
        "2026-12-13T16:01:00Z").unwrap_or_else(|e|panic!("{}",e.1));
    offer(51,3);
    offer(75,3);
    let stop=c.query_row("SELECT number FROM firefox_account_stop_scopes WHERE scope='x-daily:3'",[],
        |r|r.get::<_,i64>(0)).unwrap();
    crate::browser_work::acknowledge(&c,stop,"人工核查已恢复").unwrap();
    offer(75,4);
    settle_short_check(&c,4,209,"access_stop",&json!({"reason":"rate_limit","http_status":429}),
        "2026-12-15T16:01:00Z").unwrap_or_else(|e|panic!("{}",e.1));
    offer(99,4);
    c.execute("UPDATE browser_extension_jobs SET intent_at='2026-12-16T15:00:00Z'",[]).unwrap();
    offer(99,5);
    settle_short_check(&c,5,209,"unknown",&json!({}),"2026-12-16T16:02:00Z")
        .unwrap_or_else(|e|panic!("{}",e.1));
    c.execute("UPDATE browser_extension_jobs SET intent_at='2026-12-16T16:03:00Z'",[]).unwrap();
    offer(122,6);
    offer(123,6); // prior day's offer still active
    offer(124,7);
    let repair_time=start+chrono::Duration::hours(125);
    c.execute("INSERT INTO article_transport_driver VALUES(1,'0.3.142',?1)",[repair_time.to_rfc3339()]).unwrap();
    c.execute("UPDATE x_post_metrics_jobs SET state='failed',
        receipt=json_object('outcome','failed','reason','publicDocument is not defined') WHERE id=7",[]).unwrap();
    offer(125,7);
    let resume=||resume_daily_after_worker_failure(&c,repair_time,false).unwrap_or_else(|e|panic!("{}",e.1));
    assert_eq!(resume(),1);
    assert_eq!(resume(),0);
    offer(125,8);
    assert_eq!(c.query_row("SELECT state||receipt FROM browser_extension_jobs",[],|r|r.get::<_,String>(0)).unwrap(),"unknown{}");
}

#[cfg(test)]
#[test]
fn daily_settlement_after_scan_preconfirmation() {
    // item 297 实证 266-268:read_scan_verify 先把原单落 confirmed 之后,
    // 每日 finish 交回 confirmed 读数——结算只吃回读证据、结 received,
    // 原发布回执一行不动(settle_short_check 本来就不写 browser_extension_jobs,
    // 覆写豁免在 extension_jobs finish 处理器内由 scan_preconfirmed 守)。
    // 同一 confirmed 的指标授单 INSERT OR IGNORE 幂等,不重复派采集。
    let c=Connection::open_in_memory().unwrap();
    crate::browser_work::schema(&c).unwrap();
    c.execute_batch("CREATE TABLE browser_extension_jobs(id INTEGER,purpose TEXT,engine TEXT,state TEXT,
        intent_at TEXT,deadline TEXT,receipt TEXT,package TEXT,task INTEGER);
        INSERT INTO browser_extension_jobs VALUES(258,'publish','chrome','confirmed',
          '2026-12-13T23:30:31Z','2026-12-14T00:30:00Z',
          json_object('state','confirmed','settled_by','read_scan_verify','permalink','https://x.com/ymtuanlive/status/2132256902713315577'),
          json_object('body','x'),41);").unwrap();
    schema(&c).unwrap();
    c.execute("INSERT INTO x_post_metrics_jobs(id,post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at)
        VALUES(266,258,'','','每日回采',json_object('post_job',258,'daily_reconcile',json_object('intent','2026-12-13T23:30:31Z')),
          'reading','2026-12-14T00:00:00+08:00','2026-12-14T01:31:00Z','2026-12-13T23:31:39Z')",[]).unwrap();
    let readback=json!({"permalink":"https://x.com/ymtuanlive/status/2132256902713315577",
        "read_status":"confirmed","published_at":"2026-12-13T23:30:35Z"});
    settle_short_check(&c,266,258,"confirmed",&readback,"2026-12-13T23:31:54Z").unwrap_or_else(|e|panic!("{}",e.1));
    let (state,receipt):(String,String)=c.query_row("SELECT state,receipt FROM x_post_metrics_jobs WHERE id=266",[],
        |r|Ok((r.get(0)?,r.get(1)?))).unwrap();
    assert_eq!(state,"received");
    let v:Value=serde_json::from_str(&receipt).unwrap();
    assert_eq!(v["outcome"],json!("reconciled"));
    assert_eq!(v["readback"]["permalink"],json!("https://x.com/ymtuanlive/status/2132256902713315577"));
    // 原发布回执保持扫描确认的原样,一个字未动
    let stored:String=c.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=258",[],|r|r.get(0)).unwrap();
    let sv:Value=serde_json::from_str(&stored).unwrap();
    assert_eq!(sv["settled_by"],json!("read_scan_verify"));
    assert!(sv.get("readback").is_none(),"回读证据不得覆写进原发布回执");
    // 指标授单幂等:同一 post_job+target_at 唯一键,重复结算不重复派单
    let first:i64=c.query_row("SELECT count(*) FROM x_post_metrics_jobs WHERE post_job=258
        AND json_type(packet,'$.daily_reconcile') IS NULL",[],|r|r.get(0)).unwrap();
    assert_eq!(first,1);
    settle_short_check(&c,266,258,"confirmed",&readback,"2026-12-13T23:31:55Z").unwrap_or_else(|e|panic!("{}",e.1));
    let second:i64=c.query_row("SELECT count(*) FROM x_post_metrics_jobs WHERE post_job=258
        AND json_type(packet,'$.daily_reconcile') IS NULL",[],|r|r.get(0)).unwrap();
    assert_eq!(second,1,"重复结算不得重复派指标采集");
    // 受限/未命中结局如实落 failed 且不派单
    settle_short_check(&c,266,258,"unknown",&json!({"read_status":"incomplete"}),"2026-12-13T23:32:00Z")
        .unwrap_or_else(|e|panic!("{}",e.1));
    let state2:String=c.query_row("SELECT state FROM x_post_metrics_jobs WHERE id=266",[],|r|r.get(0)).unwrap();
    assert_eq!(state2,"failed");
    let third:i64=c.query_row("SELECT count(*) FROM x_post_metrics_jobs WHERE post_job=258
        AND json_type(packet,'$.daily_reconcile') IS NULL",[],|r|r.get(0)).unwrap();
    assert_eq!(third,1);
}

#[cfg(test)]
#[test]
fn impressions_require_matching_backend_evidence() {
    let mut capture=json!({"permalink":"https://x.com/ymtuanlive/status/2132131114697298129",
        "evidence":{"backend_url":"https://x.com/ymtuanlive/status/2132131114697298129/analytics"},
        "metrics":{"views":{"count":139},"impressions":null,"impressions_unavailable":"impressions_not_observed"}});
    assert!(valid_impressions(&capture));
    capture["metrics"]["impressions_unavailable"]=Value::Null;
    assert!(!valid_impressions(&capture));
    capture["metrics"]["impressions"]=json!(139);
    capture["metrics"]["impressions_source"]=json!("analytics_detail_page");
    assert!(!valid_impressions(&capture));
    capture["metrics"]["author_analytics"]=json!({"impressions":{"count":0,"source":"analytics_detail_page"}});
    assert!(!valid_impressions(&capture));
    capture["metrics"]["impressions"]=json!(0);
    assert!(valid_impressions(&capture));
    capture["evidence"]["backend_url"]=Value::Null;
    assert!(!valid_impressions(&capture));
}


// claimed 掉线回收定向测试(站长 12-14 裁定同批实施):
// 死 claimed 超 15 分钟即回收、不再以单飞闸阻塞下一单领取;
// 年轻 claimed 不误回收;reading 状态绝不被这条新规触碰。
#[cfg(test)]
#[test]
fn claimed_dropout_reclaim_releases_single_flight_but_spares_young_claims() {
    let c = Connection::open_in_memory().unwrap();
    schema(&c).unwrap();
    let now = "2026-12-14T12:00:00Z";
    // 死 claimed:18 分钟前领走,无任何推进
    c.execute(
        "INSERT INTO x_post_metrics_jobs(id,post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at,claimed_at,lease)
         VALUES(1,900,'','','每日回采','{}','claimed',?1,?2,?1,?3,'lease-dead')",
        rusqlite::params!["2026-12-14T11:00:00Z","2026-12-14T13:00:00Z","2026-12-14T11:42:00Z"]
    ).unwrap();
    // 年轻 claimed:5 分钟前领走,正在正常推进
    c.execute(
        "INSERT INTO x_post_metrics_jobs(id,post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at,claimed_at,lease)
         VALUES(2,901,'','','每日回采','{}','claimed',?1,?2,?1,?3,'lease-young')",
        rusqlite::params!["2026-12-14T11:00:00Z","2026-12-14T13:00:00Z","2026-12-14T11:55:00Z"]
    ).unwrap();
    // reading 中的老单:claimed_at 同样 18 分钟前,但状态是 reading,绝不可误回收
    c.execute(
        "INSERT INTO x_post_metrics_jobs(id,post_job,permalink,status_id,actor,packet,state,target_at,deadline,granted_at,claimed_at,lease)
         VALUES(3,902,'','','每日回采','{}','reading',?1,?2,?1,?3,'lease-reading')",
        rusqlite::params!["2026-12-14T11:00:00Z","2026-12-14T13:00:00Z","2026-12-14T11:42:00Z"]
    ).unwrap();
    settle_expired(&c, now).unwrap_or_else(|e| panic!("{}", e.1));
    let state = |id: i64| c.query_row("SELECT state FROM x_post_metrics_jobs WHERE id=?1", [id], |r| r.get::<_, String>(0)).unwrap();
    assert_eq!(state(1), "undelivered", "死 claimed 必须回收释放串行位");
    assert_eq!(state(2), "claimed", "年轻 claimed 不得误回收");
    assert_eq!(state(3), "reading", "reading 一个字不动");
    let reason: String = c.query_row("SELECT json_extract(receipt,'$.reason') FROM x_post_metrics_jobs WHERE id=1", [], |r| r.get(0)).unwrap();
    assert_eq!(reason, "claimed_dropout_reclaimed");
    // 单飞闸实证:年轻 claimed 仍在窗内,闸照常工作——回收只针对掉线死单。
    let busy: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM x_post_metrics_jobs WHERE state IN ('claimed','reading') AND julianday(deadline)>julianday(?1) AND state='claimed')",
        [now], |r| r.get(0)).unwrap();
    assert!(busy, "年轻 claimed 仍在窗内,单飞闸照常工作——回收只针对掉线死单");
}
