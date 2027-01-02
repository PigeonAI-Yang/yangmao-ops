use crate::{connection, invalid, review, same_host, valid_day, ApiResult, App};
use crate::layout::post_relation::{self,Relation};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, FixedOffset, TimeZone, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;

pub fn schema(db: &Connection) -> anyhow::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS manual_x_handoffs(
      day TEXT NOT NULL,fact TEXT NOT NULL,channel TEXT NOT NULL,rev INTEGER NOT NULL,
      digest TEXT NOT NULL,prepared_at TEXT NOT NULL,planned_at TEXT,post_id TEXT UNIQUE,
      url TEXT,reported_at TEXT,observed_at TEXT,published_at TEXT,readback_sha TEXT,receipt TEXT,
      PRIMARY KEY(day,fact,channel,rev));
      CREATE TABLE IF NOT EXISTS short_schedule_authorizations(
        day TEXT NOT NULL,fact TEXT NOT NULL,rev INTEGER NOT NULL,digest TEXT NOT NULL,role_task INTEGER NOT NULL,
        target_at TEXT NOT NULL,actor TEXT NOT NULL,authorized_at TEXT NOT NULL,authorization TEXT NOT NULL,
        state TEXT NOT NULL,platform_evidence TEXT,
        PRIMARY KEY(day,fact,rev),FOREIGN KEY(role_task) REFERENCES role_work(id));
      CREATE TABLE IF NOT EXISTS short_schedule_changes(
        id INTEGER PRIMARY KEY,day TEXT NOT NULL,fact TEXT NOT NULL,rev INTEGER NOT NULL,
        previous_gate TEXT NOT NULL,next_at TEXT NOT NULL,actor TEXT NOT NULL,evidence TEXT NOT NULL,at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS x_related_post_intents(
        day TEXT NOT NULL,fact TEXT NOT NULL,channel TEXT NOT NULL CHECK(channel='x'),rev INTEGER NOT NULL,
        actor TEXT NOT NULL,digest TEXT NOT NULL,relation TEXT NOT NULL,proof TEXT NOT NULL,started_at TEXT NOT NULL,
        PRIMARY KEY(day,fact,channel,rev),FOREIGN KEY(day,fact,channel,rev) REFERENCES draft_versions(day,fact,channel,rev));",
    )?;
    Ok(())
}

const SHORT: &str = "https://x.com/compose/post";
const ARTICLE: &str = "https://x.com/compose/articles";

// 配图硬拦的帖型默认下限（2026-12-24 CEO/站长亲批新闸）。集中成常量，
// 后续配置化只改这一处；不在各拦点散写 magic number。
const DEFAULT_MIN_IMAGES_X_SHORT: u64 = 1;
const DEFAULT_MIN_IMAGES_X_RELATION: u64 = 0;
const DEFAULT_MIN_IMAGES_X_ARTICLE: u64 = 0;
const DEFAULT_MIN_IMAGES_OTHER: u64 = 0;

// 应配图数=帖型服务端默认下限与写手登记下限取高。关系稿（引用/文章回复）
// 默认 0——引用转述与文章回复按现行约束本就合法纯文；普通 X 短帖默认 1,
// 装版期「该配图却没配」不再能被当纯文放行。x_article 封面必填由装版约束
// 承担,内联图不额外加码。
pub(crate) fn effective_min_images(
    channel: &str,
    relation: Option<&Relation>,
    layout: &crate::layout::Layout,
) -> u64 {
    let default = match (channel, relation.is_some()) {
        ("x", true) => DEFAULT_MIN_IMAGES_X_RELATION,
        ("x", false) => DEFAULT_MIN_IMAGES_X_SHORT,
        ("x_article", _) => DEFAULT_MIN_IMAGES_X_ARTICLE,
        _ => DEFAULT_MIN_IMAGES_OTHER,
    };
    default.max(layout.min_images().unwrap_or(0))
}

fn conflict_with(message: String) -> crate::ApiError {
    invalid(StatusCode::CONFLICT, &message)
}

// 实配图不足的 409 判定。入队前调用；返回 Err 时写事务回滚,
// 授权行不落账，补齐配图并重新送审后可原路办理。
pub(crate) fn ensure_min_images(
    channel: &str,
    relation: Option<&Relation>,
    layout: &crate::layout::Layout,
) -> ApiResult<()> {
    let effective = effective_min_images(channel, relation, layout);
    let actual = layout.media_ids().count() as u64;
    if actual < effective {
        return Err(conflict_with(format!(
            "本稿应配至少 {effective} 张图，实配 {actual} 张；请在原稿补足配图并重新送审"
        )));
    }
    Ok(())
}

fn err(e: rusqlite::Error) -> crate::ApiError {
    anyhow::Error::from(e).into()
}

// 授权只认「交付包对应当前授权 rev」的发布单:signed_assignment 取包本就要求
// p.rev=max(rev),旧 rev 发布单天然对不上当前版本,不再与新版单挤在同一份
// 返回里误挡授权。但旧 rev 单一旦在平台侧留下证据——扩展队列已有提交意图,
// 或人工台账已在其他 rev 排期/发出——仍计入返回,让唯一性检查继续硬挡。
// 排期授权目前只有 x 短帖通道(见 AuthorizeSchedule 的 key.2 校验),故按
// x/short 的交接关系核对。
fn claimed_publish_tasks(c: &Connection, day: &str, fact: &str, actor: &str, rev: i64) -> rusqlite::Result<Vec<i64>> {
    let mut q = c.prepare("SELECT id FROM role_work WHERE day=?1 AND fact=?2 AND kind='publish'
        AND assignee=?3 AND state='claimed' AND artifact IS NOT NULL ORDER BY id")?;
    let candidates = q
        .query_map(params![day, fact, actor], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut tasks = Vec::new();
    for task in candidates {
        let current = crate::article_delivery::signed_assignment(c, day, task, actor, "x", "short")?
            .is_some_and(|(_, _, _, revision)| revision == rev);
        let blocking = !current && {
            let intent: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM browser_extension_jobs WHERE task=?1 AND intent_at IS NOT NULL)",
                [task],
                |r| r.get(0),
            )?;
            let posted: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM manual_x_handoffs WHERE day=?1 AND fact=?2 AND channel='x'
                    AND rev<>?3 AND (planned_at IS NOT NULL OR post_id IS NOT NULL))",
                params![day, fact, rev],
                |r| r.get(0),
            )?;
            intent || posted
        };
        if current || blocking {
            tasks.push(task);
        }
    }
    Ok(tasks)
}

// A writeoff is evidence about this exact attempt. Keep its intent and receipt
// intact; only a returned authorization with matching job and audit evidence
// ceases to block another revision.
const RECORDED_SHORT_WRITEOFF: &str = "
    j.state='not_submitted' AND j.intent_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM short_schedule_authorizations a
      JOIN role_work w ON w.id=j.task AND w.day=j.day AND w.fact=a.fact AND w.kind='publish'
      JOIN browser_extension_preparation_events e ON e.job=j.id AND e.kind='writeoff'
      WHERE a.day=j.day AND a.rev=j.rev AND a.fact=json_extract(j.package,'$.fact')
        AND a.digest=json_extract(j.package,'$.fingerprint')
        AND a.role_task=json_extract(j.package,'$.source_task') AND a.actor=j.actor
        AND a.state='authorized' AND a.platform_evidence IS NULL
        AND json_extract(j.receipt,'$.reason')='writeoff_not_on_platform'
        AND json_extract(j.receipt,'$.actor')=j.actor
        AND json_extract(j.receipt,'$.confirmation')='已在平台核实未发出'
        AND json_extract(j.receipt,'$.prior_intent_at')=j.intent_at
        AND json_extract(j.receipt,'$.writeoff_at')=e.at
        AND json_extract(e.body,'$.actor')=j.actor
        AND json_extract(e.body,'$.confirmation')='已在平台核实未发出'
        AND json_extract(e.body,'$.prior_intent_at')=j.intent_at
        AND json_extract(j.receipt,'$.permalink') IS NULL
        AND json_extract(j.receipt,'$.platform_evidence') IS NULL
        AND json_extract(
          CASE WHEN json_valid(json_extract(e.body,'$.prior_receipt'))
            THEN json_extract(e.body,'$.prior_receipt') ELSE '{}' END,
          '$.permalink') IS NULL
    )";

fn other_short_authorization_blocks(c: &Connection, key: &review::Key, rev: i64) -> ApiResult<bool> {
    let statement = format!(
        "WITH other_jobs AS (
           SELECT j.*, (j.rev<?3 AND ({RECORDED_SHORT_WRITEOFF})) AS written_off
           FROM browser_extension_jobs j WHERE j.day=?1 AND j.rev<>?3
           AND j.purpose='publish' AND json_extract(j.package,'$.fact')=?2
         )
         SELECT EXISTS(
           SELECT 1 FROM other_jobs j
           WHERE (j.intent_at IS NOT NULL OR j.state IN ('queued','preparing','submitting','unknown','confirmed'))
             AND NOT j.written_off
           UNION ALL
           SELECT 1 FROM short_schedule_authorizations g
           WHERE g.day=?1 AND g.fact=?2 AND g.rev<>?3
             AND (g.state<>'withdrawn' OR g.platform_evidence IS NOT NULL)
             AND NOT (g.state='authorized' AND g.platform_evidence IS NULL)
         )"
    );
    c.query_row(&statement, params![key.0,key.1,rev], |r|r.get(0)).map_err(err)
}

fn supersede_prior_no_intent_dispatches(c:&Connection,key:&review::Key,rev:i64,actor:&str,now:&DateTime<Utc>)->ApiResult<()>{
    let conflict=|s|invalid(StatusCode::CONFLICT,s);
    let mut q=c.prepare("SELECT id,rev,package,COALESCE(claimed_at,'') FROM browser_extension_jobs
        WHERE day=?1 AND rev<?3 AND purpose='publish' AND json_extract(package,'$.fact')=?2
          AND state IN ('queued','preparing') AND intent_at IS NULL AND receipt IS NULL ORDER BY id").map_err(err)?;
    let rows=q.query_map(params![key.0,key.1,rev],|r|Ok((
        r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?
    ))).map_err(err)?.collect::<rusqlite::Result<Vec<_>>>().map_err(err)?;
    drop(q);
    let at=now.to_rfc3339();
    for (job_id,job_rev,package,claimed_at) in rows{
        let p:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
        let notice=json!({"reason":"superseded_by_signed_revision","superseded_by_revision":rev,
            "prior_revision":job_rev,"actor":actor,"at":at});
        let changed=c.execute("UPDATE browser_extension_jobs SET state='not_submitted',receipt=?2
            WHERE id=?1 AND state IN ('queued','preparing') AND intent_at IS NULL AND receipt IS NULL",
            params![job_id,notice.to_string()]).map_err(err)?;
        if changed!=1{
            return Err(conflict("旧版排队单已变化，未替代；请刷新核对"));
        }
        c.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?1,'superseded_by_signed_revision',?2,?3,?4)",
            params![job_id,claimed_at,at,notice.to_string()]).map_err(err)?;
        c.execute("UPDATE short_schedule_authorizations SET state='authorized'
            WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='extension_dispatch' AND platform_evidence IS NULL",
            params![key.0,key.1,job_rev,p["fingerprint"].as_str().unwrap_or("")]).map_err(err)?;
    }
    Ok(())
}

pub(crate) fn short_publish_conflicts(c: &Connection, key: &review::Key, rev: i64) -> ApiResult<bool> {
    if other_short_authorization_blocks(c,key,rev)? { return Ok(true); }
    let statement = format!(
        "SELECT EXISTS(
          SELECT 1 FROM manual_x_handoffs WHERE day=?1 AND fact=?2 AND channel='x'
            AND (planned_at IS NOT NULL OR post_id IS NOT NULL)
          UNION ALL SELECT 1 FROM x_local_dispatch WHERE day=?1 AND fact=?2 AND channel='x'
            AND (state='queued' OR intent IS NOT NULL)
          UNION ALL SELECT 1 FROM browser_extension_jobs j WHERE j.day=?1 AND j.rev=?3
            AND json_extract(j.package,'$.fact')=?2 AND j.purpose='publish'
            AND (j.intent_at IS NOT NULL OR j.state IN ('queued','preparing','submitting','unknown','confirmed'))
            AND NOT ({RECORDED_SHORT_WRITEOFF})
          UNION ALL SELECT 1 FROM x_related_post_intents WHERE day=?1 AND fact=?2 AND channel='x'
        )"
    );
    c.query_row(&statement, params![key.0,key.1,rev], |r|r.get(0)).map_err(err)
}


fn state(c: &Connection, key: &review::Key, rev: i64) -> ApiResult<Value> {
    let layout=crate::layout::Layout::read(c,&key.0,&key.1,&key.2,rev)?;
    let media=layout.media_ids().count();
    let mut receipt=c.query_row("SELECT digest,prepared_at,planned_at,post_id,url,reported_at,observed_at,published_at,readback_sha
          FROM manual_x_handoffs WHERE day=?1 AND fact=?2 AND channel=?3 AND rev=?4",
          params![key.0,key.1,key.2,rev],|r| {
        let observed=r.get::<_,Option<String>>(6)?;
        let post=r.get::<_,Option<String>>(3)?;
        let plan=r.get::<_,Option<String>>(2)?;
        Ok(json!({"approved_fingerprint":r.get::<_,String>(0)?,"prepared_at":r.get::<_,String>(1)?,
            "planned_at":plan,"post_id":post,"url":r.get::<_,Option<String>>(4)?,"reported_at":r.get::<_,Option<String>>(5)?,
            "observed_at":observed,"published_at":r.get::<_,Option<String>>(7)?,"readback_sha":r.get::<_,Option<String>>(8)?,
            "text_verified":observed.is_some(),"media_check":if media==0{"not_required"}else{"pending"},
            "state":if observed.is_some() && media>0 {"text_verified_media_pending"}else if observed.is_some(){"verified"}
              else if post.is_some(){"reported"}else if plan.is_some(){"platform_schedule_reported"}else{"prepared"}}))
    }).optional().map_err(err)?;
    if key.2 == "x" {
        let gate = short_gate(c, key, rev)?;
        if let (Some(row), Some(gate)) = (receipt.as_mut(), gate) {
            if row["state"] == "prepared" {
                row["state"] =
                    if gate["state"] == "withdrawn" {
                        "schedule_withdrawn"
                    } else if gate["state"] == "submitting" || gate["state"] == "outcome_unknown" {
                        "schedule_reconciliation_required"
                    } else {
                        "schedule_authorized"
                    }
                    .into();
            }
            row["schedule_authorization"] = gate;
            let g=&row["schedule_authorization"];
            row["local_target_elapsed_without_platform_receipt"]=json!(g["state"]=="authorized"
                && stamp(&g["target_at"]).is_some_and(|t|t<=Utc::now())
                && row["planned_at"].is_null() && row["post_id"].is_null());
            // 原子放行后的队列读回:办理单号、到点、执行状态,全部来自冻结行。
            // 没有队列单就是明确未排——绝不从授权反推「已排」。
            let queue:Option<Value>=c.query_row("SELECT j.id,j.state,j.due_at,j.deadline,j.intent_at,j.task,j.receipt
                FROM browser_extension_jobs j WHERE j.day=?1 AND j.rev=?2 AND j.purpose='publish'
                AND EXISTS(SELECT 1 FROM role_work w WHERE w.id=j.task AND w.day=?1 AND w.fact=?3)
                ORDER BY j.id DESC LIMIT 1",
                params![key.0,rev,key.1],|r|{
                    let end=r.get::<_,Option<String>>(6)?.and_then(|s|serde_json::from_str::<Value>(&s).ok());
                    let withdrawal=end.as_ref().filter(|v|v["reason"]=="schedule_withdrawn");
                    Ok(json!({"job_id":r.get::<_,i64>(0)?,"state":r.get::<_,String>(1)?,
                    "target_at":r.get::<_,Option<String>>(2)?,"deadline":r.get::<_,String>(3)?,
                    "intent_at":r.get::<_,Option<String>>(4)?,"publish_task":r.get::<_,i64>(5)?,
                    "withdrawal":withdrawal}))
                }).optional().map_err(err)?;
            row["dispatch_queue"]=match queue{
                Some(q)=>q,
                None=>json!({"state":"not_enqueued"}),
            };
            let q=&row["dispatch_queue"];
            row["can_withdraw_schedule"]=json!(row["schedule_authorization"]["state"]=="extension_dispatch"
                && row["planned_at"].is_null() && row["post_id"].is_null()
                && matches!(q["state"].as_str(),Some("queued"|"preparing")) && q["intent_at"].is_null()
                && q["target_at"].is_string());
        }
    }
    let lane=if key.2=="x_article"{"x-article"}else{"x-short"};
    let hold=crate::browser_work::held_for(c,crate::relationship::ACCOUNT,lane)?;
    let mut view=json!({"channel":key.2,"revision":rev,"account":"@ymtuanlive",
        "editor":if key.2=="x_article"{ARTICLE}else{SHORT},"receipt":receipt,"online_hold":hold});
    if key.2 == "x" {
        let minimum = effective_min_images("x", layout.post_relation(), &layout);
        view["media_gap"] = minimum.saturating_sub(media as u64).into();
    }
    if let Some(rel)=layout.post_relation(){
        view["editor"]=Value::Null;
        view["post_relation"]=json!(rel);
        view["post_relation_verified"]=view["receipt"]["readback_sha"].is_string().into();
        view["related_intent"]=related_intent(c,key,rev)?.unwrap_or(Value::Null);
        view["browser_execution"]="explicit_relation_required".into();
        view["related_browser_readback"]=json!(view["related_intent"].is_object()&&
            view["receipt"]["url"].is_string()&&view["receipt"]["readback_sha"].is_null());
    }
    Ok(view)
}

fn related_intent(c:&Connection,key:&review::Key,rev:i64)->ApiResult<Option<Value>>{
    c.query_row("SELECT actor,digest,relation,proof,started_at FROM x_related_post_intents WHERE day=?1 AND fact=?2 AND channel=?3 AND rev=?4",
        params![key.0,key.1,key.2,rev],|r|{
            let relation=r.get::<_,String>(2)?;
            let proof=r.get::<_,String>(3)?;
            let parse=|i,v:&str|serde_json::from_str::<Value>(v).map_err(|e|rusqlite::Error::FromSqlConversionFailure(i,rusqlite::types::Type::Text,Box::new(e)));
            Ok(json!({"actor":r.get::<_,String>(0)?,"fingerprint":r.get::<_,String>(1)?,
                "post_relation":parse(2,&relation)?,"target_proof":parse(3,&proof)?,"started_at":r.get::<_,String>(4)?}))
        }).optional().map_err(err)
}

fn key(
    input: (String, String, String, i64),
    app: &App,
    h: &HeaderMap,
) -> ApiResult<(review::Key, i64)> {
    same_host(app, h)?;
    handoff_key(input)
}

fn handoff_key(input:(String,String,String,i64))->ApiResult<(review::Key,i64)> {
    let (day, fact, channel, rev) = input;
    valid_day(&day)?;
    if !matches!(channel.as_str(), "x" | "x_article") || rev < 1 {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            "请选择 X 短帖或 X 长文的已保存版本",
        ));
    }
    Ok(((day, fact, channel), rev))
}

pub async fn read(
    State(app): State<Arc<App>>,
    Path(input): Path<(String, String, String, i64)>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    let (key, rev) = key(input, &app, &h)?;
    Ok(Json(state(&*(connection(&app.db)?), &key, rev)?))
}

pub(crate) fn events(c: &Connection) -> anyhow::Result<Vec<Value>> {
    let mut q=c.prepare("SELECT h.channel,h.url,h.published_at,v.title,h.day,h.fact,h.rev
        FROM manual_x_handoffs h JOIN draft_versions v USING(day,fact,channel,rev)
        WHERE h.observed_at IS NOT NULL AND h.published_at IS NOT NULL AND h.readback_sha IS NOT NULL ORDER BY h.published_at")?;
    let mut all = Vec::new();
    let mut rows = q.query([])?;
    while let Some(r) = rows.next()? {
        let channel = r.get::<_, String>(0)?;
        let key = (r.get::<_, String>(4)?, r.get::<_, String>(5)?);
        let layout = crate::layout::Layout::read(c, &key.0, &key.1, &channel, r.get(6)?)?;
        all.push(json!({"platform":"x","kind":if channel=="x_article"{"article"}else{"post"},
            "url":r.get::<_,String>(1)?,"published_at":r.get::<_,String>(2)?,"title":r.get::<_,String>(3)?,
            "media_check":if layout.empty(){"not_required"}else{"pending"},
            "excerpt":(!layout.empty()).then_some("正文和实发时刻已核；平台配图待核。")}));
    }
    Ok(all)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Prepare,
    AuthorizeSchedule {
        at: String,
        actor: String,
        evidence: String,
    },
    WithdrawSchedule {
        job_id: i64,
        previous_at: String,
        authorized_at: String,
        actor: String,
    },
    BeginSchedule,
    BeginRelated {actor:String,post_relation:Relation},
    ChangeUnusedSchedule {previous_at:String,at:String,actor:String,evidence:String,confirmed_not_submitted:bool},
    ScheduleUnknown {
        evidence: String,
    },
    Schedule {
        at: String,
        platform_evidence: Option<String>,
    },
    Report {
        url: String,
    },
    Readback {
        observation: Value,
    },
    InspectRelatedOriginal {engine:String},
    ReadRelatedOriginal {engine:String,permalink:String,fingerprint:String,observation:Value},
    StopReadingRelatedOriginal {engine:String,permalink:String,fingerprint:String,stop:Value},
}

fn short_gate(c: &Connection, key: &review::Key, rev: i64) -> ApiResult<Option<Value>> {
    c.query_row("SELECT digest,role_task,target_at,actor,authorized_at,authorization,state,platform_evidence
         FROM short_schedule_authorizations WHERE day=?1 AND fact=?2 AND rev=?3",
        params![key.0,key.1,rev],|r|Ok(json!({"digest":r.get::<_,String>(0)?,"role_task":r.get::<_,i64>(1)?,
        "target_at":r.get::<_,String>(2)?,"actor":r.get::<_,String>(3)?,"authorized_at":r.get::<_,String>(4)?,
        "authorization":r.get::<_,String>(5)?,"state":r.get::<_,String>(6)?,"platform_evidence":r.get::<_,Option<String>>(7)?})))
        .optional().map_err(err)
}
fn evidence_text(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= 2000
}

fn withdraw_schedule(c:&Connection,key:&review::Key,rev:i64,job_id:i64,previous_at:&str,authorized_at:&str,actor:&str,
    gate:Option<&Value>,receipt:&Value,now:DateTime<Utc>)->ApiResult<()> {
    let no=|s|invalid(StatusCode::CONFLICT,s);
    let previous=DateTime::parse_from_rfc3339(previous_at).map_err(|_|no("缺原排期时刻"))?;
    let g=gate.filter(|g|g["actor"]==actor && !actor.is_empty() && stamp(&g["target_at"])==Some(previous)
        && g["authorized_at"]==authorized_at
        && g["platform_evidence"].is_null())
        .ok_or_else(||no("请由原放行负责人撤销；排期已变更时请先刷新"))?;
    if key.2!="x" || !receipt["planned_at"].is_null() || !receipt["post_id"].is_null() {
        return Err(no("这不是尚未提交的工作台短帖排期"));
    }
    let q=&receipt["dispatch_queue"];
    if q["job_id"]!=job_id || !q["intent_at"].is_null() || stamp(&q["target_at"])!=Some(previous) {
        return Err(no("原单已变化或有提交意图；未撤销，须核对原单"));
    }
    if g["state"]=="withdrawn" && q["withdrawal"]["actor"]==actor { return Ok(()); }
    if g["state"]!="extension_dispatch" || !matches!(q["state"].as_str(),Some("queued"|"preparing")) {
        return Err(no("原排期已结算或有提交意图；未撤销"));
    }
    let at=now.to_rfc3339();
    let notice=json!({"reason":"schedule_withdrawn","actor":actor,"at":at,"target_at":previous.to_rfc3339()});
    let changed=c.execute("UPDATE browser_extension_jobs SET state='not_submitted',lease=NULL,receipt=?2
        WHERE id=?1 AND day=?3 AND rev=?4 AND actor=?5 AND purpose='publish'
        AND state IN ('queued','preparing') AND intent_at IS NULL AND receipt IS NULL
        AND json_extract(package,'$.fact')=?6 AND json_extract(package,'$.fingerprint')=?7
        AND json_extract(package,'$.source_task')=?8",params![job_id,notice.to_string(),key.0,rev,actor,
            key.1,g["digest"].as_str(),g["role_task"].as_i64()]).map_err(err)?;
    if changed!=1 { return Err(no("原单绑定不符或已取得提交意图；未撤销")); }
    let changed=c.execute("UPDATE short_schedule_authorizations SET state='withdrawn'
        WHERE day=?1 AND fact=?2 AND rev=?3 AND actor=?4 AND state='extension_dispatch'
        AND platform_evidence IS NULL",params![key.0,key.1,rev,actor]).map_err(err)?;
    if changed!=1 { return Err(no("原放行已变化；未撤销")); }
    let audit=json!({"withdrawal":notice,"previous_gate":g});
    c.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body)
        SELECT id,'schedule_withdrawn',coalesce(claimed_at,''),?2,?3 FROM browser_extension_jobs WHERE id=?1",
        params![job_id,at,audit.to_string()]).map_err(err)?;
    Ok(())
}

fn canonical_post(url: &str) -> Option<(&str, String)> {
    let id = url
        .trim()
        .strip_prefix("https://x.com/ymtuanlive/status/")?
        .split(['?', '#'])
        .next()?;
    ((15..=20).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()))
        .then(|| (id, format!("https://x.com/ymtuanlive/status/{id}")))
}

fn stamp(value: &Value) -> Option<DateTime<FixedOffset>> {
    DateTime::parse_from_rfc3339(value.as_str()?).ok()
}

fn normalized(body: &str) -> String {
    body.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn verify_observation(
    observation: &Value,
    url: &str,
    channel: &str,
    title: &str,
    body: &str,
    prepared: &str,
) -> Option<(DateTime<FixedOffset>, DateTime<FixedOffset>)> {
    let raw_url = observation["final_url"]
        .as_str()
        .and_then(canonical_post)?
        .1;
    let created = stamp(&observation["published_at_utc"])?;
    let observed = stamp(&observation["fetched_at"])?;
    let minimum = DateTime::parse_from_rfc3339(prepared).ok()? - chrono::Duration::minutes(2);
    let expected = normalized(body);
    let seen = normalized(observation["clean_text"].as_str()?);
    if observation["success"] != true
        || observation["schema_version"] != "pyaireader.read_result.v1"
        || observation["url"].as_str().and_then(canonical_post)?.1 != url
        || raw_url != url
        || !matches!(
            observation["author"].as_str(),
            Some("@ymtuanlive" | "ymtuanlive")
        )
        || created < minimum
        || created > observed
        || observed > Utc::now()
        || expected.is_empty()
        || (if channel == "x" {
            seen != expected
        } else {
            !seen.contains(&expected)
        })
        || (channel == "x_article" && (observation["title"] != title || title.is_empty()))
    {
        return None;
    }
    Some((created, observed))
}



// AuthorizeSchedule 的完整校验、授权写账与扩展入队核心。人工入口与签发闭环
// 自动排期共用这一份逻辑:任何前置不满足都报错,调用方所在事务整体回滚,
// 不允许出现只有授权没有队列单(或反向)的半截状态。
#[allow(clippy::too_many_arguments)]
fn authorize_schedule_tx(
    tx:&Connection,
    reader:Option<&std::path::Path>,
    key:&review::Key,
    rev:i64,
    at:&str,
    actor:&str,
    evidence:&str,
    now:DateTime<Utc>,
    prefetched_package:Option<(i64,ApiResult<Value>)>,
)->ApiResult<()>{
    let conflict = |s| invalid(StatusCode::CONFLICT, s);
    let due = DateTime::parse_from_rfc3339(at).map_err(|_| conflict("填写带时区的目标时刻"))?;
    let hash = review::approved_fingerprint(tx, key, rev)?;
    // 2026-12-14 文案级修复（CEO 记账缺陷）：目标时刻已过期的真实原因
    // 此前被统一的授权文案吞掉，重排操作者看到的是误导性提示。
    // 时刻校验前置并独立报错；其余授权形状保持原合并判定不变。
    if due <= now {
        return Err(conflict("目标时刻已过期：重排请选一个将来的时刻"));
    }
    let layout=crate::layout::Layout::read(tx,&key.0,&key.1,&key.2,rev)?;
    let relation=layout.post_relation();
    let mut receipt = state(tx, key, rev)?["receipt"].clone();
    let gate = if key.2 == "x" { short_gate(tx, key, rev)? } else { None };
    // 方案 B3(签发即排期的最小一步):AuthorizeSchedule 开头若无本版
    // manual_x_handoffs 行则自动 prepare。该行只承载 digest+prepared_at,
    // 不带 planned_at/post_id,不会在 short_publish_conflicts 里制造伪冲突;
    // INSERT OR IGNORE 保证重复放行/重排幂等。digest 用刚算出的审定指纹,
    // 与下方 receipt["approved_fingerprint"]==hash 复核一致——稿版/正文/配图/
    // 声明任何变化都会改变 hash,自动行随之对不上,授权在复核处被拒。
    // 仅限 x 短帖;长文/其他渠道的 prepare 仍走原人工入口。
    if key.2 == "x" {
        tx.execute("INSERT OR IGNORE INTO manual_x_handoffs(day,fact,channel,rev,digest,prepared_at) VALUES (?1,?2,?3,?4,?5,?6)",
            params![key.0,key.1,key.2,rev,hash,now.to_rfc3339()]).map_err(err)?;
        // 自动行落账后重读 receipt,使下方指纹复核看到本版已交接状态。
        if receipt["approved_fingerprint"].is_null() {
            receipt = state(tx, key, rev)?["receipt"].clone();
        }
    }
    if key.2 != "x"
        || receipt["approved_fingerprint"] != hash
        || receipt["planned_at"].is_string()
        || receipt["post_id"].is_string()
        || !evidence_text(evidence)
        || actor.trim().is_empty()
    {
        return Err(conflict("请由稿件接收负责人对当前已交接短帖登记具体排期授权"));
    }
    // 原子放行:原业务页点一次即同时登记排期授权与队列时刻,
    // 不再去 /browser-extension 二次确认。同一决定幂等——重复点击
    // 看到相同的授权与已在办理的队列单时,照常返回成功状态。
    let same_decision=if let Some(g)=gate.as_ref().filter(|g|
        g["digest"]==hash && g["actor"]==actor.trim() && stamp(&g["target_at"])==Some(due)) {
        // A fact can have older publishing tasks. Match the actual frozen
        // package, including its source delivery, not the first task id.
        let (count,active):(i64,i64)=tx.query_row(
            "SELECT count(*),count(*) FILTER (WHERE j.state IN ('queued','preparing')
                  AND j.intent_at IS NULL AND j.actor=?4
                  AND json_extract(j.package,'$.source_task')=?5
                  AND json_extract(j.package,'$.fingerprint')=?6)
             FROM browser_extension_jobs j JOIN role_work w ON w.id=j.task AND w.day=j.day
             WHERE j.day=?1 AND w.fact=?2 AND w.kind='publish' AND j.rev=?3
                 AND j.purpose='publish' AND json_extract(j.package,'$.fact')=?2",
            params![key.0,key.1,rev,actor.trim(),g["role_task"].as_i64(),hash],
            |r|Ok((r.get(0)?,r.get(1)?))).map_err(err)?;
        g["platform_evidence"].is_null() && if relation.is_some(){
            g["state"]=="authorized" && count==0
        }else{
            g["state"]=="extension_dispatch" && count==1 && active==1
        }
    }else{false};
    if same_decision{
        // 同一放行决定只回读，不改写原记录。
        return Ok(());
    }
    // 原授权退回重排:同版授权在无意图失败或过窗后由服务端结算退回
    // authorized(稿件从未投出),原负责人可以在原业务页更新目标时刻
    // 重新排期——更新的是同一条授权行,不新建第二份授权。授权行本身
    // 就是「同一决定被退回过」的证据;从未提交与平台证据为空是前提,
    // 已提交或结果未决(其余状态)在上面 gate.is_some 处已经被挡,
    // 只能对账。
    let re_release=gate.as_ref().is_some_and(|g|
        (g["state"]=="authorized" || (g["state"]=="withdrawn" && stamp(&g["target_at"])!=Some(due)))
        &&g["platform_evidence"].is_null()&&g["digest"]==hash&&g["actor"]==actor.trim());
    if gate.is_some()&&!re_release{
        if gate.as_ref().is_some_and(|g|g["state"]=="withdrawn" && stamp(&g["target_at"])==Some(due)){
            return Err(conflict("该时刻的放行已撤销；如需发布，请由原负责人登记新的目标时刻"));
        }
        return Err(conflict("排期已放行；结果未确认时只对账，不新建、不重排"));
    }
    if relation.is_none(){
        supersede_prior_no_intent_dispatches(tx,key,rev,actor.trim(),&now)?;
    }
    if short_publish_conflicts(tx, key, rev)? {
        return Err(conflict("该短帖已有排期或原帖，请先对账"));
    }
    let mut q=tx.prepare("SELECT p.task_id FROM role_work_packages p JOIN role_work w ON p.task_id=w.id
        WHERE w.day=?1 AND w.kind='short' AND w.state='received' AND p.day=?1 AND p.fact=?2
        AND w.request_key NOT LIKE 'writing:%:ceo-register' AND w.request_key NOT LIKE 'writing:%:signoff'
        AND p.channel='x' AND p.rev=?3 AND p.received_at IS NOT NULL AND p.received_by=?4 AND w.recipient=?4").map_err(err)?;
    let rows = q
        .query_map(params![key.0, key.1, rev, actor.trim()], |r| {
            r.get::<_, i64>(0)
        })
        .map_err(err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(err)?;
    drop(q);
    let [task] = rows.as_slice() else {
        return Err(conflict("找不到这位负责人已签收的唯一短帖交付单"));
    };
    if let Some(rel)=relation{
        let reader=reader.ok_or_else(||conflict("关系稿自动排期缺少原帖索引，未放行"))?;
        post_relation::article_targets(tx,reader,key,rev,rel)?;
    }
    if re_release{
        if let (Some(_),Some(previous))=(relation,gate.as_ref()){
            tx.execute("INSERT INTO short_schedule_changes(day,fact,rev,previous_gate,next_at,actor,evidence,at)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                params![key.0,key.1,rev,previous.to_string(),due.to_rfc3339(),actor.trim(),evidence.trim(),now.to_rfc3339()]).map_err(err)?;
        }
        // 退回重排更新同一条授权行:角色/指纹/办理人不变(前面已核),
        // 只换目标时刻与新证据,状态立即被下方消费为 extension_dispatch。
        // 旧的退回轨迹留在 browser_extension_regrants 与队列单回执里,
        // 授权行只承载当前有效决定。
        let changed=tx.execute("UPDATE short_schedule_authorizations SET target_at=?4,authorization=?5,authorized_at=?6,state='authorized'
            WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?9 AND role_task=?7 AND actor=?8
            AND state IN ('authorized','withdrawn') AND platform_evidence IS NULL",
            params![key.0,key.1,rev,due.to_rfc3339(),evidence.trim(),now.to_rfc3339(),task,actor.trim(),hash]).map_err(err)?;
        if changed!=1{return Err(conflict("原放行已变化，未重排;请刷新后核对"))}
    }else{
        tx.execute("INSERT INTO short_schedule_authorizations VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'authorized',NULL)",
            params![key.0,key.1,rev,hash,task,due.to_rfc3339(),actor.trim(),now.to_rfc3339(),evidence.trim()]).map_err(err)?;
    }
    // 两种发布路径均需原发布单和访问准入，失败时回滚放行。
    let publish_tasks:Vec<i64>={
        claimed_publish_tasks(tx, &key.0, &key.1, actor.trim(), rev).map_err(err)?
    };
    let &[publish_task]=publish_tasks.as_slice() else{
        return Err(conflict("找不到这位负责人已领取的唯一原发布单，未排期;请先按原接单关系领取发布单"));
    };
    if crate::browser_work::held_for(tx,crate::relationship::ACCOUNT,"x-short")?.is_some(){
        return Err(conflict("短帖有访问停点，未排期"));
    }
    let (_,package)=prefetched_package.filter(|(id,_)|*id==publish_task)
        .ok_or_else(||conflict("原发布单已变化，请核对签收关系，未排期"))?;
    let package=package?;
    crate::article_delivery::check_short_assignment(tx,&key.0,publish_task,actor.trim(),&package)?;
    if package["fingerprint"]!=hash || package["source_task"]!=*task
        || package["post_relation"]!=json!(relation) {
        return Err(conflict("稿图包与已签收的审定版本不一致，未排期"));
    }
    if relation.is_some(){
        // Related posts retain their separate, target-bound submission path.
        return Ok(());
    }
    let snap=crate::browser_routing::browser_snapshot(tx,"x-short").map_err(|_|conflict("选定的受管浏览器不可用；没有切换浏览器，未排期"))?;
    let engine=snap["engine"].as_str().unwrap_or_default().to_owned();
    if engine!="chrome" && engine!="edge"{
        return Err(conflict("当前扩展仅接 Chrome / Edge；没有切换浏览器，未排期"));
    }
    let consumed=tx.execute("UPDATE short_schedule_authorizations SET state='extension_dispatch'
        WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='authorized' AND platform_evidence IS NULL",
        params![key.0,key.1,rev,hash]).map_err(err)?;
    if consumed!=1{
        return Err(conflict("本版放行登记未能消费，未排期"));
    }
    let enqueued=crate::extension_jobs::enqueue_publish(tx,&key.0,publish_task,actor.trim(),&package,&engine,
        "publish",due.with_timezone(&Utc),due.with_timezone(&Utc)+chrono::Duration::hours(1),&now.to_rfc3339())?;
    tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?1,'atomic_release','',?2,?3)",
        params![enqueued["job_id"].as_i64().unwrap_or(0),now.to_rfc3339(),
            json!({"actor":actor.trim(),"writer_task":task,"publish_task":publish_task,
                "target_at":due.to_rfc3339()}).to_string()]).map_err(err)?;
    Ok(())
}

fn align_up(mut at:DateTime<Utc>,seconds:i64)->DateTime<Utc>{
    let rem=at.timestamp().rem_euclid(seconds);
    if rem!=0{at=at+chrono::Duration::seconds(seconds-rem)}
    at
}

fn auto_slot_valid(events:&[DateTime<Utc>],candidate:DateTime<Utc>,spacing_seconds:i64,limit_24h:usize,limit_1h:usize)->bool{
    if events.iter().any(|at|(*at-candidate).num_seconds().abs()<spacing_seconds){return false}
    let day_count=events.iter().filter(|at|**at<=candidate&&**at>candidate-chrono::Duration::hours(24)).count();
    let hour_count=events.iter().filter(|at|**at<=candidate&&**at>candidate-chrono::Duration::hours(1)).count();
    day_count+1<=limit_24h&&hour_count+1<=limit_1h
}

// 签发闭环自动排期选槽:只在签发所属北京业务日内,从触发时刻起至少提前
// 十分钟,落十分钟整分槽;多帖按已占槽位向后顺错。23:55 是当天最后一槽,
// 历史日与跨日一律不补排。预算使用现行滚动 24h/1h/最小间隔配置。占用按
// 逻辑帖去重:已出手的只算 intent,未出手的队列单只算 due,避免同一授权
// 行/队列单把一小时或一天额度重复计两次。签发后继版即将替代的同 fact
// 旧版无 intent 队列不算占用——它会在同一授权事务内作废,否则原槽会被空丢。
fn auto_schedule_target(tx:&Connection,day:&str,fact:&str,rev:i64,now:DateTime<Utc>)->ApiResult<DateTime<FixedOffset>>{
    let conflict=|s|invalid(StatusCode::CONFLICT,s);
    let beijing=FixedOffset::east_opt(8*3600).unwrap();
    let business_day=chrono::NaiveDate::parse_from_str(day,"%Y-%m-%d").map_err(|_|conflict("业务日无效，未自动排期"))?;
    if now.with_timezone(&beijing).date_naive()!=business_day{
        return Err(conflict("签发闭环自动排期只处理当天签发，不补排历史或跨日"));
    }
    let (limit_24h,limit_1h,min_interval)=crate::task_parameters::short_post_budget::configured_limits(tx)?;
    let timings=crate::task_parameters::short_post_budget::ordinary_post_timings(tx)?;
    let mut events=Vec::new();
    let mut planned=Vec::new();
    let mut job_keys=std::collections::HashSet::new();
    for row in timings{
        if row.day==day && row.fact==fact && row.rev<rev && row.intent_at.is_none()
            && matches!(row.state.as_str(),"queued"|"preparing"){
            continue;
        }
        job_keys.insert((row.day.clone(),row.fact.clone(),row.rev));
        if let Some(at)=row.intent_at{
            events.push(at);
        }else if matches!(row.state.as_str(),"queued"|"preparing"){
            if let Some(due)=row.due_at{
                events.push(due);
                planned.push(due);
            }
        }
    }
    let mut q=tx.prepare("SELECT a.fact,a.rev,a.target_at FROM short_schedule_authorizations a
        WHERE a.day=?1 AND a.state='authorized'
          AND NOT EXISTS(SELECT 1 FROM draft_layouts l WHERE l.day=a.day AND l.fact=a.fact AND l.rev=a.rev
              AND l.channel='x' AND coalesce(json_type(l.body,'$.post_relation'),'null')<>'null')").map_err(err)?;
    let rows=q.query_map([day],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?)))
        .map_err(err)?.collect::<rusqlite::Result<Vec<_>>>().map_err(err)?;
    drop(q);
    for (row_fact,row_rev,raw) in rows{
        if row_fact==fact && row_rev<rev {continue}
        if job_keys.contains(&(day.to_owned(),row_fact,row_rev)){continue}
        let at=DateTime::parse_from_rfc3339(&raw)
            .map_err(|_|conflict("已有排期授权时刻损坏，未自动排期"))?
            .with_timezone(&Utc);
        if at>now{
            events.push(at);
            planned.push(at);
        }
    }
    events.sort_unstable();
    events.dedup();
    planned.sort_unstable();
    planned.dedup();
    let last_local=business_day.and_hms_opt(23,55,0).unwrap();
    let last=beijing.from_local_datetime(&last_local).single().unwrap().with_timezone(&Utc);
    let first=align_up(now+chrono::Duration::minutes(10),600);
    let spacings={
        let normal=min_interval.max(600);
        let compressed=min_interval.max(300);
        if normal==compressed{vec![normal]}else{vec![normal,compressed]}
    };
    for spacing in spacings{
        let mut lower=align_up(first,spacing);
        if let Some(max_planned)=planned.iter().filter(|at|at.with_timezone(&beijing).date_naive()==business_day).max(){
            let after=align_up(*max_planned+chrono::Duration::seconds(spacing),spacing);
            if after>lower{lower=after}
        }
        let mut candidate=lower;
        while candidate<=last{
            if auto_slot_valid(&events,candidate,spacing,limit_24h,limit_1h){
                return Ok(candidate.with_timezone(&beijing));
            }
            candidate=candidate+chrono::Duration::seconds(spacing);
        }
    }
    Err(conflict("今日剩余槽位或短帖预算不足，无法自动排期"))
}

fn record_auto_schedule_pending(tx:&Connection,day:&str,fact:&str,rev:i64,handoff:&str,reason:&str)->ApiResult<()>{
    crate::workbench_webhooks::emit_tx_keyed(
        tx,"ops.incident",day,handoff,fact,"x","CEO",
        json!({"kind":"x_short_schedule_pending","fact":fact,"revision":rev,"handoff_id":handoff,
            "reason":reason,"action_required":"核对该签发闭环的交付/领取/停点/槽位后人工办理或修复后等待重试"}),
        Some(&format!("x-short-schedule-pending:{day}:{fact}:r{rev}:{handoff}")),
    ).map_err(crate::ApiError::from)?;
    Ok(())
}

fn attempt_auto_schedule_tx(tx:&Connection,key:&review::Key,rev:i64,handoff:&str,now:DateTime<Utc>,prefetched_package:Option<(i64,ApiResult<Value>)>)->ApiResult<()>{
    let conflict=|s|invalid(StatusCode::CONFLICT,s);
    crate::creative_plan::require_binding(tx,&key.0,&key.1,&key.2)?;
    let handoff_row=tx.query_row("SELECT state,final_revision,review_revision,source_task FROM writing_handoffs
        WHERE handoff_id=?1 AND day=?2 AND fact=?3 AND channel='x'",
        params![handoff,key.0,key.1],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<i64>>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?)))
        .optional().map_err(err)?
        .ok_or_else(||conflict("签发交接单已变化，未自动排期"))?;
    let (handoff_state,final_revision,review_revision,source_task)=handoff_row;
    let latest:Option<i64>=tx.query_row("SELECT MAX(rev) FROM draft_versions WHERE day=?1 AND fact=?2 AND channel='x'",
        params![key.0,key.1],|r|r.get(0)).map_err(err)?;
    let formal:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM writing_handoff_chains
        WHERE source_task=?1 AND day=?2 AND fact=?3 AND channel='x' AND revision=?4 AND state='formal_handoff')",
        params![source_task,key.0,key.1,review_revision],|r|r.get(0)).map_err(err)?;
    if handoff_state!="registered" || final_revision!=Some(rev) || latest!=Some(rev) || !formal{
        return Err(conflict("签发闭环或当前稿版已变化，未自动排期"));
    }
    let layout=crate::layout::Layout::read(tx,&key.0,&key.1,&key.2,rev)?;
    if layout.post_relation().is_some(){
        return Err(invalid(StatusCode::CONFLICT,"关系稿沿用目标绑定的人工放行路径，不进入普通短帖自动排期"));
    }
    if short_gate(tx,key,rev)?.is_some(){
        return Ok(());
    }
    let target=auto_schedule_target(tx,&key.0,&key.1,rev,now)?;
    let evidence=format!("签发闭环自动排期：交接单 {handoff} 完成 formal_handoff 后，服务端按当日可用槽位自动入队");
    authorize_schedule_tx(tx,None,key,rev,&target.to_rfc3339(),"CEO",&evidence,now,prefetched_package)
}

fn auto_schedule_candidates(reader:&Connection,day:&str)->rusqlite::Result<Vec<(String,String,i64)>>{
    let mut q=reader.prepare("SELECT h.handoff_id,h.fact,h.final_revision
        FROM writing_handoffs h
        WHERE h.day=?1 AND h.channel='x' AND h.state='registered' AND h.final_revision IS NOT NULL
          AND h.final_revision=(SELECT MAX(v.rev) FROM draft_versions v
              WHERE v.day=h.day AND v.fact=h.fact AND v.channel='x')
          AND NOT EXISTS(SELECT 1 FROM short_schedule_authorizations a
              WHERE a.day=h.day AND a.fact=h.fact AND a.rev=h.final_revision)
          AND NOT EXISTS(SELECT 1 FROM manual_x_handoffs m
              WHERE m.day=h.day AND m.fact=h.fact AND m.channel='x'
                AND (m.post_id IS NOT NULL OR (m.rev=h.final_revision AND m.planned_at IS NOT NULL)))
          AND NOT EXISTS(SELECT 1 FROM draft_layouts l
              WHERE l.day=h.day AND l.fact=h.fact AND l.channel='x' AND l.rev=h.final_revision
                AND coalesce(json_type(l.body,'$.post_relation'),'null')<>'null')
          AND EXISTS(SELECT 1 FROM writing_handoff_chains ch
              WHERE ch.source_task=h.source_task AND ch.day=h.day AND ch.fact=h.fact
                AND ch.channel='x' AND ch.revision=h.review_revision AND ch.state='formal_handoff')
        ORDER BY COALESCE((SELECT e.at FROM writing_handoff_events e
              WHERE e.handoff_id=h.handoff_id AND e.action='sign_off'),h.created_at),h.handoff_id")?;
    let rows=q.query_map([day],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?.collect();
    rows
}

pub(crate) fn auto_schedule_tick_at(app:&App,now:DateTime<Utc>)->anyhow::Result<()>{
    if !app.daily{return Ok(())}
    let beijing=FixedOffset::east_opt(8*3600).unwrap();
    let day=now.with_timezone(&beijing).date_naive().format("%Y-%m-%d").to_string();
    let reader=crate::connection_read(&app.db)?;
    let candidates=auto_schedule_candidates(&reader,&day)?;
    if candidates.is_empty(){return Ok(())}
    for (handoff,fact,rev) in candidates{
        let key=(day.clone(),fact.clone(),"x".to_owned());
        let prefetched={
            let tasks=claimed_publish_tasks(&reader,&day,&fact,"CEO",rev)?;
            if let [task]=tasks.as_slice(){
                Some((*task,crate::article_delivery::scheduled_short_package(&reader,&day,*task,"CEO")))
            }else{None}
        };
        let mut writer=connection(&app.db)?;
        let tx=writer.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
        tx.execute_batch("SAVEPOINT x_short_auto_schedule").map_err(err)?;
        let result=attempt_auto_schedule_tx(&tx,&key,rev,&handoff,now,prefetched);
        match result{
            Ok(())=>{tx.execute_batch("RELEASE x_short_auto_schedule").map_err(err)?;}
            Err(error)=>{
                tx.execute_batch("ROLLBACK TO x_short_auto_schedule; RELEASE x_short_auto_schedule").map_err(err)?;
                record_auto_schedule_pending(&tx,&day,&fact,rev,&handoff,&error.1)?;
            }
        }
        tx.commit().map_err(err)?;
    }
    Ok(())
}

pub async fn apply(
    State(app): State<Arc<App>>,
    Path(input): Path<(String, String, String, i64)>,
    h: HeaderMap,
    Json(action): Json<Action>,
) -> ApiResult<Json<Value>> {
    let paired_read=matches!(&action,Action::InspectRelatedOriginal{..}|
        Action::ReadRelatedOriginal{..}|Action::StopReadingRelatedOriginal{..});
    let (key,rev)=if paired_read{
        crate::extension_jobs::require_paired(&app,&h)?;
        if !app.daily{return Err(invalid(StatusCode::FORBIDDEN,"原帖回读须使用正式工作台"));}
        handoff_key(input)?
    }else{key(input,&app,&h)?};
    // Read and verify image bytes before taking the sole writer. Defer any
    // package error until the original decision's idempotent readback is done.
    let prefetched_package = if let Action::AuthorizeSchedule { actor, .. } = &action {
        let reader=crate::connection_read(&app.db)?;
        let tasks=claimed_publish_tasks(&reader,&key.0,&key.1,actor.trim(),rev).map_err(err)?;
        if let [task]=tasks.as_slice() {
            Some((*task,crate::article_delivery::scheduled_short_package(&reader,&key.0,*task,actor.trim())))
        }else{None}
    }else{None};
    let mut c = connection(&app.db)?;
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let receipt = state(&tx, &key, rev)?["receipt"].clone();
    let layout=crate::layout::Layout::read(&tx,&key.0,&key.1,&key.2,rev)?;
    let relation=layout.post_relation();
    let gate = if key.2 == "x" {
        short_gate(&tx, &key, rev)?
    } else {
        None
    };
    let now = Utc::now();
    let conflict = |s| invalid(StatusCode::CONFLICT, s);
    let action=if paired_read{
        let engine=match &action{
            Action::InspectRelatedOriginal{engine}|Action::ReadRelatedOriginal{engine,..}|
            Action::StopReadingRelatedOriginal{engine,..}=>engine,
            _=>unreachable!(),
        };
        if !matches!(engine.as_str(),"chrome"|"edge")||crate::browser_routing::effective_desktop(&tx,"x-short")?.0!=*engine{
            return Err(conflict("当前浏览器与原短帖通道配置不一致，未访问平台"));
        }
        let rel=relation.ok_or_else(||conflict("本单不是引用或文章回复"))?;
        let intent=related_intent(&tx,&key,rev)?.filter(|i|i["post_relation"]==json!(rel)&&
            i["fingerprint"]==receipt["approved_fingerprint"])
            .ok_or_else(||conflict("没有同稿同目标的原提交意图"))?;
        let permalink=receipt["url"].as_str().filter(|u|canonical_post(u).is_some()&&rel.result_differs_from_targets(u))
            .ok_or_else(||conflict("请先在本单登记发出的原帖链接"))?;
        if !receipt["readback_sha"].is_null(){return Ok(Json(state(&tx,&key,rev)?));}
        let owner=gate.as_ref().filter(|g|g["digest"]==intent["fingerprint"]&&g["actor"]==intent["actor"]&&
            matches!(g["state"].as_str(),Some("submitting"|"outcome_unknown")))
            .ok_or_else(||conflict("本单已不在待核状态"))?;
        let held=crate::browser_work::held_for(&tx,crate::relationship::ACCOUNT,"x-short")?;
        match action{
            Action::InspectRelatedOriginal{..}=>{
                if held.is_some(){return Err(conflict("本渠道有访问停点，未访问平台"));}
                let (_,body,_)=review::draft_version(&tx,&key,rev)?;
                return Ok(Json(json!({"readback":{"permalink":permalink,"body":body.trim(),
                    "fingerprint":intent["fingerprint"],"intent_at":intent["started_at"],
                    "post_relation":rel,"image_count":layout.media_ids().count()}})));
            }
            Action::ReadRelatedOriginal{permalink:seen,fingerprint,observation,..}=>{
                if held.is_some()||seen!=permalink||intent["fingerprint"]!=fingerprint{
                    return Err(conflict("原帖、稿版或渠道状态已变化，未登记回执"));
                }
                let evidence=observation["relation_evidence"].as_str();
                if !match rel{
                    Relation::Quote{..}=>evidence==Some("quoted_status_card"),
                    Relation::ArticleReply{..}=>matches!(evidence,Some("visible_reply_link"|"visible_thread_connector")),
                } || observation["image_count"].as_u64()!=Some(layout.media_ids().count() as u64) {
                    return Err(conflict("回读未证实本单的引用或回复关系及配图张数"));
                }
                Action::Readback{observation}
            }
            Action::StopReadingRelatedOriginal{permalink:seen,fingerprint,stop,..}=>{
                if seen!=permalink||intent["fingerprint"]!=fingerprint{return Err(conflict("停点不属于本次原帖回读"));}
                let reason=stop["reason"].as_str().filter(|r|matches!(*r,"login"|"challenge"|"rate_limit"|"forbidden"))
                    .ok_or_else(||conflict("原帖回读没有可登记的访问停点"))?;
                // A failed subrequest ends this readback, without holding other short posts.
                let narrow=stop["http_status"]==429&&stop["network"]["request_type"]=="page_api";
                if held.is_none()&&!narrow{
                    let task=tx.query_row("SELECT id FROM role_work WHERE day=?1 AND fact=?2 AND kind='publish'
                        AND assignee=?3 AND state IN ('claimed','received') ORDER BY id LIMIT 1",
                        params![key.0,key.1,owner["actor"].as_str()],|r|r.get(0)).optional().map_err(err)?;
                    if let Some(task)=task{
                        crate::browser_work::record_observed_stop(&tx,crate::relationship::ACCOUNT,task,reason,
                            "x-short","related_public_readback","浏览器扩展",&stop)?;
                    }
                }
                tx.commit().map_err(err)?;
                return Ok(Json(json!({"state":"access_stop","reason":reason})));
            }
            _=>unreachable!(),
        }
    }else{action};
    if key.2=="x_article" && matches!(&action,Action::Schedule{..}|Action::Report{..}|Action::Readback{..}) {
        let scheduled:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_local_dispatch
            WHERE day=?1 AND fact=?2 AND channel='x_article' AND carrier='article_workbench')",
            params![key.0,key.1],|r|r.get(0)).map_err(err)?;
        if scheduled { return Err(conflict("该长文已有原发布单的本机排期，请在原单核对公开回执")); }
    }
    // 排期/准备/放行这类前进动作按 CTO 方案必须有每日清单绑定；
    // 撤销、对账、回执登记是事实记录或退出通道，不受绑定闸门限制。
    if matches!(&action, Action::Prepare | Action::AuthorizeSchedule{..} | Action::BeginSchedule
        | Action::BeginRelated{..} | Action::Schedule{..}) {
        crate::creative_plan::require_binding(&tx, &key.0, &key.1, &key.2)?;
    }
    match action {
        Action::Prepare => {
            let hash = review::approved_fingerprint(&tx, &key, rev)?;
            let active:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM manual_x_handoffs
                WHERE day=?1 AND fact=?2 AND channel=?3 AND rev<>?4 AND (planned_at IS NOT NULL OR post_id IS NOT NULL))",
                params![key.0,key.1,key.2,rev],|r|r.get(0)).map_err(err)?;
            if active {
                return Err(conflict(
                    "该选题已有其他版本在 X 排期或发出，请先查看原记录",
                ));
            }
            if key.2 == "x" && other_short_authorization_blocks(&tx, &key, rev)? {
                return Err(conflict("其他版本已有排期放行或待对账记录，沿原版办理"));
            }
            tx.execute("INSERT OR IGNORE INTO manual_x_handoffs(day,fact,channel,rev,digest,prepared_at) VALUES (?1,?2,?3,?4,?5,?6)",
                params![key.0,key.1,key.2,rev,hash,now.to_rfc3339()]).map_err(err)?;
        }
        Action::AuthorizeSchedule{at,actor,evidence} => {
            authorize_schedule_tx(&tx,Some(app.reader.as_path()),&key,rev,&at,&actor,&evidence,now,prefetched_package)?;
        }
        Action::WithdrawSchedule{job_id,previous_at,authorized_at,actor} => {
            withdraw_schedule(&tx,&key,rev,job_id,&previous_at,&authorized_at,actor.trim(),gate.as_ref(),&receipt,now)?;
        }
        Action::ChangeUnusedSchedule{previous_at,at,actor,evidence,confirmed_not_submitted} => {
            if relation.is_some(){return Err(conflict("请在原交接用本版关系稿放行入口办理改期"));}
            let Some(g)=gate.as_ref() else{return Err(conflict("原稿没有排期放行"));};
            let due=DateTime::parse_from_rfc3339(&at).map_err(|_|conflict("新时刻缺少时区"))?;
            let previous=DateTime::parse_from_rfc3339(&previous_at).map_err(|_|conflict("缺原放行时刻"))?;
            let fingerprint=review::approved_fingerprint(&tx,&key,rev)?;
            if key.2!="x" || g["state"]!="authorized" || g["actor"]!=actor.trim()
                || stamp(&g["target_at"])!=Some(previous) || due<=now || due==previous
                || !confirmed_not_submitted || !evidence_text(&evidence) || g["digest"]!=fingerprint
                || receipt["approved_fingerprint"]!=fingerprint || receipt["planned_at"].is_string()
                || receipt["post_id"].is_string() || !g["platform_evidence"].is_null() {
                return Err(conflict("仅原负责人核实尚未提交、未预约时可修改同版放行；结果不明只对账"));
            }
            let busy:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_local_dispatch WHERE day=?1 AND fact=?2
                AND channel='x' AND (state='queued' OR intent IS NOT NULL))",params![key.0,key.1],|r|r.get(0)).map_err(err)?;
            if busy{return Err(conflict("有本机投递或待核意图，不可改期"));}
            tx.execute("INSERT INTO short_schedule_changes(day,fact,rev,previous_gate,next_at,actor,evidence,at)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",params![key.0,key.1,rev,g.to_string(),due.to_rfc3339(),actor.trim(),evidence.trim(),now.to_rfc3339()]).map_err(err)?;
            tx.execute("UPDATE short_schedule_authorizations SET target_at=?4,authorization=?5,authorized_at=?6
                WHERE day=?1 AND fact=?2 AND rev=?3",params![key.0,key.1,rev,due.to_rfc3339(),evidence.trim(),now.to_rfc3339()]).map_err(err)?;
        }
        Action::BeginSchedule => {
            if relation.is_some(){return Err(conflict("引用和文章回复必须显式核对目标，不能走普通短帖提交"));}
            let hash = review::approved_fingerprint(&tx, &key, rev)?;
            let Some(gate) = gate.as_ref().filter(|g| g["state"] == "authorized") else {
                return Err(conflict("没有可提交的排期放行；如果已经开始，只核对原结果"));
            };
            if gate["digest"] != hash
                || receipt["approved_fingerprint"] != hash
                || stamp(&gate["target_at"]).is_none_or(|at| at <= now)
                || receipt["post_id"].is_string()
                || receipt["planned_at"].is_string()
            {
                return Err(conflict("稿版或时刻已不适用，请核对原放行记录"));
            }
            if short_publish_conflicts(&tx,&key,rev)? {
                return Err(conflict("该短帖已有排期或原帖，请先对账"));
            }
            tx.execute(
                "UPDATE short_schedule_authorizations SET state='submitting'
                WHERE day=?1 AND fact=?2 AND rev=?3 AND state='authorized'",
                params![key.0, key.1, rev],
            )
            .map_err(err)?;
        }
        Action::BeginRelated {actor,mut post_relation}=>{
            post_relation.normalize()?;
            let rel=relation.filter(|rel|*rel==&post_relation).ok_or_else(||conflict("页面目标与此稿版的引用或回复关系不一致"))?;
            let hash=review::approved_fingerprint(&tx,&key,rev)?;
            let g=gate.as_ref().filter(|g|g["state"]=="authorized"&&g["actor"]==actor.trim())
                .ok_or_else(||conflict("没有此发布岗可用的原放行；开始过的动作只对账"))?;
            if !app.daily||g["digest"]!=hash||receipt["approved_fingerprint"]!=hash||
                stamp(&g["target_at"]).is_none_or(|t|t>now)||receipt["planned_at"].is_string()||receipt["post_id"].is_string(){
                return Err(conflict("引用或回复必须在已放行目标时刻之后，按原审核版本办理"));
            }
            if crate::browser_work::held_for(&tx,crate::relationship::ACCOUNT,"x-short")?.is_some(){
                return Err(conflict("X 账号暂停；没有登记提交意图"));
            }
            if short_publish_conflicts(&tx,&key,rev)? {
                return Err(conflict("该短帖已有排期或原帖，请先对账"));
            }
            let proof=post_relation::article_targets(&tx,&app.reader,&key,rev,rel)?.unwrap_or(Value::Null);
            let rel_json=json!(rel).to_string();
            tx.execute("INSERT INTO x_related_post_intents(day,fact,channel,rev,actor,digest,relation,proof,started_at)
                VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",params![key.0,key.1,key.2,rev,actor.trim(),hash,rel_json,proof.to_string(),now.to_rfc3339()]).map_err(err)?;
            tx.execute("UPDATE short_schedule_authorizations SET state='submitting' WHERE day=?1 AND fact=?2 AND rev=?3 AND state='authorized'",
                params![key.0,key.1,rev]).map_err(err)?;
        }
        Action::ScheduleUnknown { evidence } => {
            let Some(gate) = gate
                .as_ref()
                .filter(|g| g["state"] == "submitting" || g["state"] == "outcome_unknown")
            else {
                return Err(conflict("没有待核的原短帖排期放行"));
            };
            if !evidence_text(&evidence)
                || receipt["post_id"].is_string()
                || receipt["planned_at"].is_string()
            {
                return Err(conflict("请提供本次排期结果未知的事实依据"));
            }
            if gate["state"] == "outcome_unknown" && gate["platform_evidence"] != evidence.trim() {
                return Err(conflict("已有未知回执，请对账原排期"));
            }
            tx.execute("UPDATE short_schedule_authorizations SET state='outcome_unknown',platform_evidence=?4
                WHERE day=?1 AND fact=?2 AND rev=?3 AND state='submitting'",
                params![key.0,key.1,rev,evidence.trim()]).map_err(err)?;
        }
        Action::Schedule {
            at,
            platform_evidence,
        } => {
            if relation.is_some(){return Err(conflict("这个引用或回复接口不登记平台原生预约，请按原放行办理或核对原帖"));}
            let due = DateTime::parse_from_rfc3339(&at)
                .map_err(|_| invalid(StatusCode::BAD_REQUEST, "请填写 X 原生排期时间和时区"))?;
            if receipt.is_null() || receipt["post_id"].is_string() {
                return Err(conflict("请在平台排期后登记一个未发布的已审核版本"));
            }
            if key.2 == "x" {
                let gate = gate
                    .as_ref()
                    .ok_or_else(|| conflict("文稿审批不等于实排放行"))?;
                let evidence = platform_evidence
                    .as_deref()
                    .filter(|s| evidence_text(s))
                    .ok_or_else(|| conflict("请注明 X 原生排期列表已显示本帖的证据"))?;
                if !matches!(
                    gate["state"].as_str(),
                    Some("submitting" | "outcome_unknown" | "confirmed")
                ) || gate["digest"] != receipt["approved_fingerprint"]
                    || gate["target_at"]
                        .as_str()
                        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                        != Some(due)
                {
                    return Err(conflict("平台排期不匹配原放行稿版和目标时刻"));
                }
                if gate["state"] == "confirmed" {
                    if gate["platform_evidence"] != evidence.trim() {
                        return Err(conflict("该排期回执已锁定"));
                    }
                } else {
                    tx.execute("UPDATE short_schedule_authorizations SET state='confirmed',platform_evidence=?4
                        WHERE day=?1 AND fact=?2 AND rev=?3",params![key.0,key.1,rev,evidence.trim()]).map_err(err)?;
                }
                // 人工授权确认短帖的实时收口：platform_evidence 是有效 canonical
                // X 永久链接时，同一事务内把同 (day, fact) 的 claimed publish 单
                // 闭环为 received；证据为排期自由文本或未终局长文/串帖渠道在办时
                // 由收口函数自身守住边界，这里不重复判定。已 confirmed 的幂等
                // 重登记同样过一遍——老库存量靠它即时补上。
                crate::publish_closeout::close_confirmed_short_authorization(
                    &tx,&key.0,&key.1,evidence.trim(),&now.to_rfc3339()).map_err(err)?;
            } else if due <= now {
                // 2026-12-14 文案级修复：时刻过期与指纹不匹配拆开，
                // 不再让重排者把过期误读成授权缺失
                return Err(conflict("目标时刻已过期：重排请选一个将来的时刻"));
            } else if receipt["approved_fingerprint"] != review::approved_fingerprint(&tx, &key, rev)? {
                return Err(conflict("请登记已审核版本尚未执行的排期"));
            }
            tx.execute("UPDATE manual_x_handoffs SET planned_at=?5 WHERE day=?1 AND fact=?2 AND channel=?3 AND rev=?4",
                params![key.0,key.1,key.2,rev,due.to_rfc3339()]).map_err(err)?;
        }
        Action::Report { url } => {
            let (post_id, canonical) = canonical_post(&url).ok_or_else(|| {
                invalid(StatusCode::BAD_REQUEST, "请填写 @ymtuanlive 的公开原帖链接")
            })?;
            if let Some(rel)=relation {
                if related_intent(&tx,&key,rev)?.is_none()||!rel.result_differs_from_targets(&canonical){
                    return Err(conflict("缺本关系稿的提交意图，或填入的是原目标而不是发出的新帖"));
                }
            }
            if receipt.is_null()
                || (receipt["post_id"].is_string() && receipt["post_id"] != post_id)
                || (key.2 == "x"
                    && !receipt["planned_at"].is_string()
                    && !gate.as_ref().is_some_and(|g| {
                        matches!(g["state"].as_str(), Some("submitting" | "outcome_unknown"))
                    }))
            {
                return Err(conflict("没有本版本交接，或它已经绑定另一个原帖"));
            }
            let other: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM manual_x_handoffs WHERE post_id=?1
              AND NOT (day=?2 AND fact=?3 AND channel=?4 AND rev=?5))",
                    params![post_id, key.0, key.1, key.2, rev],
                    |r| r.get(0),
                )
                .map_err(err)?;
            if other {
                return Err(conflict("这个平台帖号已登记到另一稿版"));
            }
            tx.execute("UPDATE manual_x_handoffs SET post_id=?5,url=?6,reported_at=coalesce(reported_at,?7)
              WHERE day=?1 AND fact=?2 AND channel=?3 AND rev=?4",params![key.0,key.1,key.2,rev,post_id,canonical,now.to_rfc3339()])
              .map_err(err)?;
        }
        Action::Readback { observation } => {
            let url = receipt["url"]
                .as_str()
                .ok_or_else(|| conflict("请先登记原帖"))?;
            if receipt["readback_sha"].is_null() {
                let (title, body, _) = review::draft_version(&tx, &key, rev)?;
                let prepared = receipt["prepared_at"].as_str().unwrap_or_default();
                let (published, captured) =
                    verify_observation(&observation, url, &key.2, &title, &body, prepared)
                        .ok_or_else(|| {
                            conflict("原件未同时证实同一链接、账号、正文和实发时间，继续保留待核")
                        })?;
                if let Some(rel)=relation {
                    let intent=related_intent(&tx,&key,rev)?.ok_or_else(||conflict("缺本关系稿的提交意图"))?;
                    if intent["post_relation"]!=json!(rel)||intent["fingerprint"]!=receipt["approved_fingerprint"]||
                        stamp(&intent["started_at"]).is_none_or(|at|published.timestamp()<at.timestamp())||
                        !rel.matches_readback(&observation,url,&body) {
                        return Err(conflict("原件未证同一引用目标，或同一直接父帖及链接文章；保留本次待核"));
                    }
                }
                if key.2 == "x"
                    && gate
                        .as_ref()
                        .and_then(|g| g["target_at"].as_str())
                        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                        .or_else(|| stamp(&receipt["planned_at"]))
                        .is_some_and(|due| published.timestamp() < due.timestamp())
                {
                    return Err(conflict("原帖实发早于本次排期，不归为本轮结果"));
                }
                let data = observation.to_string();
                if data.len() > 256 * 1024 {
                    return Err(invalid(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "回读原件超过 256 KiB",
                    ));
                }
                let hash = format!("{:x}", Sha256::digest(data.as_bytes()));
                tx.execute("UPDATE manual_x_handoffs SET published_at=?5,observed_at=?6,readback_sha=?7,receipt=?8
                     WHERE day=?1 AND fact=?2 AND channel=?3 AND rev=?4",
                    params![key.0,key.1,key.2,rev,published.to_rfc3339(),captured.to_rfc3339(),hash,data]).map_err(err)?;
            }
        }
        Action::InspectRelatedOriginal{..}|Action::ReadRelatedOriginal{..}|Action::StopReadingRelatedOriginal{..}=>unreachable!(),
    }
    let outcome = state(&tx, &key, rev)?;
    tx.commit().map_err(err)?;
    Ok(Json(outcome))
}

#[cfg(test)]
mod tests {
    use super::{claimed_publish_tasks, effective_min_images, ensure_min_images};
    use crate::layout::Layout;
    use rusqlite::Connection;

    fn layout_from(value: serde_json::Value) -> Layout {
        serde_json::from_value(value).unwrap()
    }

    fn quote_relation() -> crate::layout::post_relation::Relation {
        serde_json::from_value(serde_json::json!({
            "kind":"quote","target_url":"https://x.com/someone/status/1234567890123456789"
        }))
        .unwrap()
    }

    // 硬拦主路径:普通 X 短帖默认应配 1 张,实配 0 必须在入队判定处 409,
    // 错误文案须同时带应配与实配数字,操作者能直接看出缺几张。
    #[test]
    fn min_images_gate_blocks_plain_short_without_media() {
        let layout = layout_from(serde_json::json!({"cover":null,"images":[]}));
        assert_eq!(effective_min_images("x", None, &layout), 1);
        let error = ensure_min_images("x", None, &layout).unwrap_err();
        let message = format!("{error:?}");
        assert!(message.contains("应配至少 1 张"), "{message}");
        assert!(message.contains("实配 0 张"), "{message}");
    }

    // 合法纯文:引用/文章回复关系稿默认下限 0,实配 0 放行。
    #[test]
    fn min_images_gate_allows_relation_pure_text() {
        let layout = layout_from(serde_json::json!({"cover":null,"images":[]}));
        let relation = quote_relation();
        assert_eq!(effective_min_images("x", Some(&relation), &layout), 0);
        ensure_min_images("x", Some(&relation), &layout).unwrap();
    }

    // 写手调高下限后,关系稿也被同一判定覆盖:声明 3 实配 2 拦,实配 3 放行。
    // cover 计入实配数(media_ids 含封面),与装版包内 images 口径一致。
    #[test]
    fn min_images_gate_honors_writer_declared_raise() {
        let shortage = layout_from(serde_json::json!({
            "cover":"img-1",
            "images":[{"media":"img-2","after":0,"alt":""}],
            "min_images":3
        }));
        let relation = quote_relation();
        assert_eq!(effective_min_images("x", Some(&relation), &shortage), 3);
        let error = ensure_min_images("x", Some(&relation), &shortage).unwrap_err();
        assert!(format!("{error:?}").contains("实配 2 张"), "{error:?}");
        let enough = layout_from(serde_json::json!({
            "cover":"img-1",
            "images":[
                {"media":"img-2","after":0,"alt":""},
                {"media":"img-3","after":0,"alt":""}
            ],
            "min_images":3
        }));
        ensure_min_images("x", Some(&relation), &enough).unwrap();
    }

    // 旧库行 JSON 没有 min_images 字段:deny_unknown_fields 下带 default 的
    // 可选字段必须能正常反序列化为 None,回退/旧数据不留残渣。
    #[test]
    fn layout_without_min_images_deserializes_as_none() {
        let layout = layout_from(serde_json::json!({"cover":null,"images":[]}));
        assert_eq!(layout.min_images(), None);
        assert!(!layout.has_revision_content());
        let declared = layout_from(serde_json::json!({"cover":null,"images":[],"min_images":0}));
        assert_eq!(declared.min_images(), Some(0));
        assert!(declared.has_revision_content(), "即使声明 0 也是审定内容,须进指纹");
    }

    // signed_assignment 的发布单核对链:publish 单 request_key 形如
    // writing:<handoff>:publish、artifact=<handoff>;短帖交付单 request_key 为
    // writing:<handoff>:delivery,其 role_work_packages 行按 rev 交接并被签收。
    // fixture 按这个真实形状造数,rev 过滤的回归才有意义。
    fn chain_db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE role_work(
                id INTEGER PRIMARY KEY, day TEXT, fact TEXT, kind TEXT,
                assignee TEXT, state TEXT, artifact TEXT, request_key TEXT, recipient TEXT
            );
            CREATE TABLE role_work_packages(
                task_id INTEGER, seq INTEGER, day TEXT, fact TEXT, channel TEXT,
                rev INTEGER, received_by TEXT, received_at TEXT
            );
            CREATE TABLE draft_versions(day TEXT, fact TEXT, channel TEXT, rev INTEGER);
            CREATE TABLE browser_extension_jobs(task INTEGER, intent_at TEXT);
            CREATE TABLE manual_x_handoffs(
                day TEXT, fact TEXT, channel TEXT, rev INTEGER,
                planned_at TEXT, post_id TEXT
            );",
        )
        .unwrap();
        c
    }

    // 造一条完整交接链:handoff 标识的 short 交付单 + 已签收 rev 包。
    fn deliver_chain(c: &Connection, day: &str, fact: &str, handoff: &str, delivery_id: i64, rev: i64) {
        c.execute(
            "INSERT INTO role_work VALUES (?1,?2,?3,'short','采集','received',NULL,?4,'CEO')",
            rusqlite::params![
                delivery_id,
                day,
                fact,
                format!("writing:{handoff}:delivery")
            ],
        )
        .unwrap();
        c.execute(
            "INSERT INTO role_work_packages VALUES (?1,1,?2,?3,'x',?4,'CEO','2026-12-23T01:00:00Z')",
            rusqlite::params![delivery_id, day, fact, rev],
        )
        .unwrap();
        c.execute(
            "INSERT INTO draft_versions VALUES (?1,?2,'x',?3)",
            rusqlite::params![day, fact, rev],
        )
        .unwrap();
    }

    fn publish_task(c: &Connection, day: &str, fact: &str, handoff: &str, id: i64) {
        c.execute(
            "INSERT INTO role_work VALUES (?1,?2,?3,'publish','CEO','claimed',?4,?5,'采集')",
            rusqlite::params![
                id,
                day,
                fact,
                handoff,
                format!("writing:{handoff}:publish")
            ],
        )
        .unwrap();
    }

    #[test]
    fn authorize_ignores_claimed_manual_publish_duplicates_without_artifact() {
        let c = chain_db();
        let (day, fact) = ("2026-12-19", "D-20261219-0002");
        deliver_chain(&c, day, fact, "WH-20261219-0002", 7900, 3);
        publish_task(&c, day, fact, "WH-20261219-0002", 7934);
        // artifact 为空的重复领取单不算正式链发布单,不计入唯一性核对。
        c.execute(
            "INSERT INTO role_work VALUES (7972,?1,?2,'publish','CEO','claimed',NULL,NULL,'采集')",
            rusqlite::params![day, fact],
        )
        .unwrap();
        assert_eq!(
            claimed_publish_tasks(&c, day, fact, "CEO", 3).unwrap(),
            vec![7934]
        );
    }

    #[test]
    fn authorize_still_requires_a_claimed_publish_with_artifact() {
        let c = chain_db();
        let (day, fact) = ("2026-12-19", "D-20261219-0002");
        deliver_chain(&c, day, fact, "WH-20261219-0002", 7900, 3);
        c.execute(
            "INSERT INTO role_work VALUES (7972,?1,?2,'publish','CEO','claimed',NULL,NULL,'采集')",
            rusqlite::params![day, fact],
        )
        .unwrap();
        assert!(claimed_publish_tasks(&c, day, fact, "CEO", 3)
            .unwrap()
            .is_empty());
    }

    // D-20261223-0030 rev5 重排被误挡的回归:rev4 与 rev5 两条交接链各有
    // claimed 发布单,对 rev5 授权时只有 rev5 的发布单对得上当前交付包,
    // rev4 单不得再挤进返回把唯一性检查撞成 409。
    #[test]
    fn authorize_returns_only_the_publish_task_of_the_authorized_revision() {
        let c = chain_db();
        let (day, fact) = ("2026-12-23", "D-20261223-0030");
        deliver_chain(&c, day, fact, "WH-20261223-0030-r4", 9500, 4);
        deliver_chain(&c, day, fact, "WH-20261223-0030-r5", 9600, 5);
        publish_task(&c, day, fact, "WH-20261223-0030-r4", 9576);
        publish_task(&c, day, fact, "WH-20261223-0030-r5", 9654);
        assert_eq!(
            claimed_publish_tasks(&c, day, fact, "CEO", 5).unwrap(),
            vec![9654]
        );
    }

    // 旧 rev 单一旦在平台侧留下证据——扩展队列已有提交意图,或人工台账
    // 已在其他 rev 排期/发出——仍计入返回,唯一性检查继续硬挡授权。
    #[test]
    fn authorize_still_blocks_when_the_old_revision_has_platform_evidence() {
        let (day, fact) = ("2026-12-23", "D-20261223-0030");
        for (label, evidence) in [
            (
                "intent_at",
                "INSERT INTO browser_extension_jobs VALUES (9576,'2026-12-23T02:00:00Z')",
            ),
            (
                "handoff post_id",
                "INSERT INTO manual_x_handoffs VALUES ('2026-12-23','D-20261223-0030','x',4,NULL,'post-1')",
            ),
            (
                "handoff planned_at",
                "INSERT INTO manual_x_handoffs VALUES ('2026-12-23','D-20261223-0030','x',4,'2026-12-23T03:00:00Z',NULL)",
            ),
        ] {
            let c = chain_db();
            deliver_chain(&c, day, fact, "WH-20261223-0030-r4", 9500, 4);
            deliver_chain(&c, day, fact, "WH-20261223-0030-r5", 9600, 5);
            publish_task(&c, day, fact, "WH-20261223-0030-r4", 9576);
            publish_task(&c, day, fact, "WH-20261223-0030-r5", 9654);
            c.execute(evidence, []).unwrap();
            assert_eq!(
                claimed_publish_tasks(&c, day, fact, "CEO", 5).unwrap(),
                vec![9576, 9654],
                "{label} 证据下旧 rev 单仍须挡住授权"
            );
        }
    }
}
