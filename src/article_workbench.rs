use super::{event, held_for, no, sql, task};
use crate::{
    article_delivery::{self, Pack},
    connection, invalid, ApiResult, App,
};
use axum::http::StatusCode;
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const LANE: &str = "x-article";
const ACCOUNT: &str = "@ymtuanlive";
const EDITOR: &str = "https://x.com/compose/articles/edit/";
const CONTRACT: &str = "article_workbench_v1";

#[path = "article_creation.rs"]
mod creation;

pub(crate) fn creation_transport_jobs(c:&Connection)->ApiResult<Vec<Value>>{
    creation::transport_jobs(c)
}

pub(super) fn schema(c: &Connection) -> anyhow::Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS article_workbench_receipts(
        task INTEGER PRIMARY KEY REFERENCES firefox_article_work(task),
        operation TEXT NOT NULL UNIQUE, expected TEXT NOT NULL, started_at TEXT NOT NULL,
        layout TEXT, preview TEXT, reopened TEXT, intent_at TEXT, public TEXT
    )",
    )?;
    Ok(())
}

fn platform_id(value: &str) -> bool {
    (15..=20).contains(&value.len()) && value.bytes().all(|v| v.is_ascii_digit())
}

pub(crate) fn bound_editor(c: &Connection, id: i64) -> ApiResult<Option<String>> {
    let pending: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM firefox_draft_creations WHERE task=?1 AND state='pending')",
        [id], |r| r.get(0)).map_err(sql)?;
    if pending {
        return Ok(None);
    }
    let mut stmt = c
        .prepare(
            "SELECT object FROM firefox_article_work WHERE task=?1
        UNION SELECT object FROM firefox_draft_creations WHERE task=?1 AND state='bound'
        UNION SELECT s.object FROM firefox_slots s JOIN firefox_profiles p USING(lane)
          WHERE s.task=?1 AND s.lane='x-article' AND p.account=?2",
        )
        .map_err(sql)?;
    let objects = stmt
        .query_map(params![id, ACCOUNT], |r| r.get::<_, Option<String>>(0))
        .map_err(sql)?;
    let mut bound = None;
    for candidate in objects {
        let Some(object) = candidate.map_err(sql)? else {
            continue;
        };
        if !object.strip_prefix(EDITOR).is_some_and(platform_id) {
            continue;
        }
        if bound.as_ref().is_some_and(|prior| prior != &object) {
            return Err(no("原单存在两个不同的草稿绑定，请先对账"));
        }
        bound = Some(object);
    }
    Ok(bound)
}

fn legacy_draft_evidence(c: &Connection, day: &str, id: i64) -> ApiResult<Option<Value>> {
    let historical = c.query_row(
        "SELECT w.object,w.rev,w.attempted_at,w.release_at,w.public_url
        FROM firefox_article_work w JOIN firefox_slots s ON s.task=w.task AND s.object=w.object
        JOIN firefox_profiles p ON p.lane=s.lane AND p.account=?3
        WHERE w.day=?1 AND w.task=?2 AND s.lane=?4 AND EXISTS(
          SELECT 1 FROM firefox_slot_events e WHERE e.task=w.task
          AND ((e.action='bind-draft' AND e.evidence=w.object)
            OR (e.action='verified-existing-draft' AND
              json_extract(CASE WHEN json_valid(e.evidence) THEN e.evidence ELSE '{}' END,'$.object')=w.object)))",
        params![day, id, ACCOUNT, LANE],
        |r| Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,Option<String>>(2)?,
                r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?)),
    ).optional().map_err(sql)?;
    Ok(historical.and_then(|(editor,revision,attempted,release,public)| {
        let draft_id=editor.strip_prefix(EDITOR).filter(|v|platform_id(v))?;
        Some(json!({"draft_id":draft_id,"revision":revision,"attempted_at":attempted,"release_at":release,
            "public_link_recorded":public.is_some(),"evidence":"legacy_slot_and_layout"}))
    }))
}

pub(super) fn owns_layout(c: &Connection, id: i64) -> ApiResult<bool> {
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM article_workbench_receipts WHERE task=?1)",
        [id],
        |r| r.get(0),
    )
    .map_err(sql)
}

pub(super) fn owns_creation(c: &Connection, id: i64) -> ApiResult<bool> {
    Ok(creation::view(c, id)?["carrier"] == "article_workbench")
}

fn read_receipts(c: &Connection, id: i64) -> ApiResult<Option<Value>> {
    let data = c
        .query_row(
            "SELECT b.operation,b.expected,b.started_at,b.layout,b.preview,b.reopened,coalesce(d.intent,b.intent_at),
            b.public,w.release_at,w.public_url,w.object FROM article_workbench_receipts b
            JOIN firefox_article_work w USING(task) LEFT JOIN x_local_dispatch d
              ON d.task=b.task AND d.carrier='article_workbench' WHERE b.task=?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<String>>(9)?,
                    r.get::<_, String>(10)?,
                ))
            },
        )
        .optional()
        .map_err(sql)?;
    let Some((
        operation,
        expected,
        started,
        layout,
        preview,
        reopened,
        intent,
        public,
        release,
        url,
        object,
    )) = data
    else {
        return Ok(None);
    };
    let parse = |value: Option<String>| -> ApiResult<Value> {
        value
            .map(|v| serde_json::from_str::<Value>(&v).map_err(anyhow::Error::from))
            .transpose()
            .map(Option::unwrap_or_default)
            .map_err(Into::into)
    };
    Ok(Some(
        json!({"operation":operation,"package":parse(Some(expected))?,"started_at":started,
        "layout":parse(layout)?,"preview":parse(preview)?,"reopened":parse(reopened)?,
        "intent_at":intent,"public":parse(public)?,"release_at":release,"public_url":url,"editor":object}),
    ))
}

pub(super) fn view(
    c: &Connection,
    day: &str,
    id: i64,
    actor: &str,
    normal: bool,
    task_clock: bool,
) -> ApiResult<Value> {
    let current = article_delivery::assignment(c, day, id, actor).map_err(sql)?;
    let mut receipts = read_receipts(c, id)?;
    let draft_creation = creation::view(c, id)?;
    if current.is_none() && receipts.is_none() && draft_creation.is_null() {
        return Ok(Value::Null);
    }
    let editor = bound_editor(c, id)?;
    let approval = current.as_ref().and_then(|(_, _, fact, rev)| {
        crate::review::approved_fingerprint(
            c,
            &(day.to_owned(), fact.clone(), "x_article".into()),
            *rev,
        )
        .ok()
    });
    let up_to_date = approval.as_deref().is_some_and(|hash| {
        receipts
            .as_ref()
            .is_none_or(|r| r["package"]["fingerprint"] == hash)
    });
    let stop = held_for(c, ACCOUNT, LANE)?;
    let schedule = crate::x_dispatch::dispatch_view(c, day, id, true)?;
    let phase = match receipts.as_mut() {
        Some(r) => {
            let phase = if r["public_url"].is_string() {
                "published"
            } else if r["intent_at"].is_string() {
                "awaiting_public_readback"
            } else if !up_to_date {
                "superseded"
            } else if let Some(state) = schedule["state"].as_str() {
                match state {
                    "queued" => "scheduled",
                    "ready_for_browser" => "ready_for_browser",
                    "blocked" => "schedule_blocked",
                    "missed" => "missed",
                    _ => "scheduled",
                }
            } else if r["release_at"].is_string() {
                "released"
            } else if r["reopened"].is_object() {
                "ready_for_release"
            } else if r["preview"].is_object() {
                "awaiting_reopen"
            } else if r["layout"].is_object() {
                "awaiting_private_preview"
            } else {
                "awaiting_layout_readback"
            };
            // The frozen complete packet is only issued through the guarded command.
            r["package"].as_object_mut().map(|p| p.remove("material"));
            phase
        }
        None if editor.is_none() && draft_creation["state"] == "awaiting_reconciliation" => {
            "draft_creation_pending"
        }
        None if editor.is_none() && draft_creation["state"] == "legacy_reconciliation_required" => {
            "legacy_reconciliation_required"
        }
        None if editor.is_none() && draft_creation["state"] == "planned" => "draft_creation_planned",
        None if editor.is_none() => "awaiting_original_draft",
        None if !up_to_date => "awaiting_review",
        None if c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM firefox_article_work WHERE task=?1
          AND (attempted_at IS NOT NULL OR release_at IS NOT NULL OR public_url IS NOT NULL))
          OR EXISTS(SELECT 1 FROM firefox_article_cover_attempt WHERE task=?1)
          OR EXISTS(SELECT 1 FROM firefox_article_inline_attempt WHERE task=?1)",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .map_err(sql)? =>
        {
            "legacy_reconciliation_required"
        }
        None => "ready_for_layout",
    };
    let historical = if phase=="legacy_reconciliation_required" {legacy_draft_evidence(c,day,id)?}else{None};
    let transport=if normal {
        Some(crate::article_transport::projection(c,id,receipts.as_ref().and_then(|r|r["operation"].as_str())
            .or_else(||draft_creation["operation"].as_str()))?)
    }else{None};
    Ok(
        json!({"contract":CONTRACT,"carrier":if normal {"browser_adapter_required"} else {"managed_firefox"},
        "actor":actor,"account":ACCOUNT,"editor":editor,"current_revision":current.map(|a|a.3),
        "current_fingerprint":approval,"approval_current":up_to_date,"phase":phase,"account_stop":stop,
        "run":receipts,"schedule":schedule,"clock_running":task_clock,"creation":draft_creation,
        "historical_draft":historical,"transport":transport}),
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ReadbackPhase {
    Layout,
    PrivatePreview,
    Reopened,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SeenMedia {
    id: String,
    loaded: bool,
    source_sha: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SeenInline {
    id: String,
    loaded: bool,
    source_sha: Option<String>,
    after: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Observation {
    url: String,
    draft_id: String,
    account: String,
    observed_at: String,
    #[serde(default)]
    title: String,
    blocks: Value,
    cover: Option<SeenMedia>,
    images: Vec<SeenInline>,
}

#[derive(Deserialize)]
#[serde(tag = "step", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Command {
    PlanCreate {
        revision: i64,
        fingerprint: String,
        confirmed: bool,
        after_baseline_change: Option<String>,
    },
    BeginCreate {
        operation: String,
        observed: creation::Baseline,
    },
    InspectCreate,
    BindCreated {
        operation: String,
        observed: creation::CreatedDraft,
    },
    PlanReadonlyRecheck { revision:i64, fingerprint:String, phase:String, operation:Option<String>, after_slot_repair_at:Option<String> },
    PlanEditorSlotRepair { operation:String, revision:i64, fingerprint:String, after_block:i64, confirmed:bool },
    ClaimEditorSlotInsert { operation:String, document_id:String, cover_id:String },
    PlanLayoutResume {
        operation: String, revision: i64, fingerprint: String, editor: String,
        expected_attempt: i64, confirmed: bool,
        #[serde(default)] allow_missing_once: bool,
        #[serde(default)] use_saved_only: bool,
    },
    PrepareLayout {
        revision: i64,
        fingerprint: String,
    },
    Inspect {
        operation: String,
    },
    Readback {
        operation: String,
        phase: ReadbackPhase,
        observed: Observation,
    },
    Release {
        operation: String,
        confirmed: bool,
    },
    Schedule {
        operation: String,
        confirmed: bool,
        window: crate::x_dispatch::PublishWindow,
    },
    ClaimScheduled {
        operation: String,
        observed: Observation,
    },
    BeginManualSubmit {
        operation: String,
        confirmed: bool,
        observed: Observation,
    },
    ReadPublic {
        operation: String,
        observed: PublicReadback,
    },
    RequestPublicReadback {
        operation: String,
        url: String,
    },
    RecordStop {
        operation: String,
        reason: String,
        http_status: Option<u16>,
        observed_at: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PublicReadback {
    url: String,
    account: String,
    published_at: String,
    title: String,
    blocks: Value,
    media: Option<PublicMedia>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct PublicMedia {
    cover_count: Option<u16>,
    cover_id: Option<String>,
    inline: Option<Vec<PublicInline>>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct PublicInline {
    id: Option<String>,
    after: Option<usize>,
}

fn timestamp(raw: &str) -> ApiResult<DateTime<chrono::FixedOffset>> {
    DateTime::parse_from_rfc3339(raw).map_err(|_| no("回执缺少带时区的时间"))
}

fn active(c: &Connection, id: i64, operation: &str) -> ApiResult<Value> {
    read_receipts(c, id)?
        .filter(|r| r["operation"] == operation)
        .ok_or_else(|| no("回执不属于原发布单的这次长文办理"))
}

fn require_version(pack: &Pack, current: &Value) -> ApiResult<()> {
    if current["package"]["revision"] != pack.revision
        || current["package"]["fingerprint"] != pack.fingerprint
    {
        return Err(no(
            "审定稿已改版，这次装版或放行不能沿用；已有提交意图只核原稿",
        ));
    }
    Ok(())
}

fn external_dispatch(c: &Connection, day: &str, fact: &str) -> ApiResult<()> {
    let blocked: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM x_local_dispatch
        WHERE day=?1 AND fact=?2 AND channel='x_article' AND
            (carrier='article_workbench' OR intent IS NOT NULL OR state='queued'))
        OR EXISTS(SELECT 1 FROM manual_x_handoffs WHERE day=?1 AND fact=?2 AND channel='x_article'
            AND (planned_at IS NOT NULL OR post_id IS NOT NULL))",
            params![day, fact],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if blocked {
        return Err(no("原稿已有放行队列、未决提交或原帖，只能沿原记录办理"));
    }
    Ok(())
}

fn authorize_release(
    c: &Connection,
    day: &str,
    id: i64,
    actor: &str,
    operation: &str,
    current: &Value,
    pack: &Pack,
    confirmed: bool,
) -> ApiResult<()> {
    if !confirmed || !current["reopened"].is_object() {
        return Err(no("先核同稿预览和重开，再明确放行当前版本"));
    }
    if current["release_at"].is_null() {
        let cmd = super::DraftAction::AllowSubmit {
            actor: actor.to_owned(),
            account_confirmed: true,
            cover_confirmed: true,
        };
        let stage = article_delivery::stage(
            c,
            day,
            id,
            current["editor"].as_str().unwrap_or_default(),
            pack,
            false,
            &cmd,
        )?;
        article_delivery::finish(
            c,
            day,
            id,
            actor,
            pack,
            &cmd,
            &stage,
            None,
            &mut json!({"layout":"page_matches"}),
        )?;
        event(
            c,
            id,
            "article-workbench-release",
            &json!({"operation":operation,"revision":pack.revision,
            "fingerprint":pack.fingerprint,"actor":actor})
            .to_string(),
        )?;
    }
    Ok(())
}

pub(crate) fn apply(
    app: &App,
    day: &str,
    id: i64,
    actor: &str,
    command: Command,
) -> ApiResult<Value> {
    apply_transport(app,day,id,actor,command,None)
}

pub(crate) fn apply_transport(
    app: &App,
    day: &str,
    id: i64,
    actor: &str,
    command: Command,
    offered: Option<(&str,&str,Option<i64>)>,
) -> ApiResult<Value> {
    let mut c = connection(&app.db)?;
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    let offer=offered.map(|(operation,action,attempt)|
        crate::article_transport::require_offer(&tx,day,id,actor,operation,action,attempt)
            .map(|n|(action,n))).transpose()?;
    let (owner, _, state, kind) = task(&tx, day, id)?;
    if kind != "publish"
        || actor != owner
        || (state != "claimed"
            && !(matches!(&command, Command::ReadPublic { .. } | Command::RequestPublicReadback { .. })
                && matches!(state.as_str(), "delivered" | "received")))
    {
        return Err(invalid(
            StatusCode::FORBIDDEN,
            "仅原发布单办理人可操作本单长文",
        ));
    }
    if !crate::browser_routing::normal_x(app, LANE)
        && !matches!(&command, Command::ReadPublic { .. })
    {
        return Err(no("本单为受管 Firefox 路线，请从原发布单用现有装版操作"));
    }
    if !matches!(
        &command,
        Command::RecordStop { .. } | Command::ClaimScheduled { .. }
    ) && held_for(&tx, ACCOUNT, LANE)?.is_some()
    {
        return Err(no("X 长文有访问停点，保持原稿及意图，不能继续在线办理"));
    }
    let mut packet = Value::Null;
    let mut submission = Value::Null;
    match command {
        Command::PlanCreate {
            revision,
            fingerprint,
            confirmed,
            after_baseline_change,
        } => {
            let pack = article_delivery::package(&tx, day, id, actor)?;
            if !confirmed || pack.revision != revision || pack.fingerprint != fingerprint {
                return Err(no("请在原单确认当前审定稿的建稿动作"));
            }
            packet = creation::plan(&tx, day, id, actor, &pack, after_baseline_change.as_deref())?;
        }
        Command::BeginCreate {
            operation,
            observed,
        } => {
            if !crate::task_admin::dispatch_enabled(&tx,"x_article")? {
                return Err(no("长文通道已暂停，未登记建稿意图"));
            }
            let pack = article_delivery::package(&tx, day, id, actor)?;
            packet = creation::begin(&tx, day, id, actor, &pack, &operation, observed)?;
        }
        Command::InspectCreate => {
            packet = creation::inspect(&tx, id, actor)?;
        }
        Command::BindCreated {
            operation,
            observed,
        } => {
            packet = creation::bind(&tx, id, actor, &operation, observed)?;
        }
        Command::PlanReadonlyRecheck { revision, fingerprint, phase, operation, after_slot_repair_at } => {
            if offer.is_some(){return Err(no("须由原办理人从原发布单发起只读续核"));}
            if after_slot_repair_at.is_some()&&phase!="editor_snapshot_ordered"{
                return Err(no("纠正后行盘点只能沿原有序只读核对"));
            }
            if phase=="observe_public" {
                let operation=operation.as_deref().ok_or_else(||no("请从已登记原帖链接的原操作发起只读续核"))?;
                let current=active(&tx,id,operation)?;
                if current["package"]["revision"]!=revision||current["package"]["fingerprint"]!=fingerprint{
                    return Err(no("请刷新本单该次提交的冻结稿版"));
                }
                if !current["intent_at"].is_string()||!current["public_url"].is_null()||!current["public"].is_null(){
                    return Err(no("只有已登记提交意图且原帖未核的长文可续核"));
                }
                crate::article_transport::plan_recheck(&tx,day,id,actor,operation,&phase)?;
            } else {
                let pack=article_delivery::package(&tx,day,id,actor)?;
                if revision!=pack.revision||fingerprint!=pack.fingerprint{return Err(no("请刷新本单审定稿版"));}
                let current=read_receipts(&tx,id)?.ok_or_else(||no("原单没有装版记录"))?;
                require_version(&pack,&current)?;
                let original=current["operation"].as_str().ok_or_else(||no("原单缺操作号"))?;
                if matches!(phase.as_str(),"editor_snapshot"|"editor_snapshot_ordered") {
                    let bound=bound_editor(&tx,id)?;
                    if operation.as_deref()!=Some(original)||current["editor"].as_str().is_none_or(|editor|
                        bound.as_deref()!=Some(editor)){
                        return Err(no("只读核对须绑定原稿的原操作号和编辑器"));
                    }
                    let editor=current["editor"].as_str().unwrap_or_default();
                    let available:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
                        WHERE task=?1 AND operation=?2 AND action='layout' AND finished_at IS NOT NULL)
                        AND NOT EXISTS(SELECT 1 FROM article_transport_runs WHERE task=?1 AND finished_at IS NULL)
                        AND NOT EXISTS(SELECT 1 FROM article_layout_resumes WHERE task=?1 AND finished_at IS NULL
                            AND julianday(expires_at)>julianday('now'))",params![id,original],|r|r.get(0)).map_err(sql)?;
                    if !available||!crate::article_transport::layout_resume_original(&tx,id,original,editor,revision,&fingerprint)?{
                        return Err(no("原稿暂无可独立核对的已结装版，或已有排期或在办"));
                    }
                } else {
                    if !current["layout"].is_object()||current["reopened"].is_object()||
                        current["release_at"].is_string()||current["intent_at"].is_string()||
                        current["public"].is_object()||current["public_url"].is_string(){
                        return Err(no("原单当前不能再发起私有预览或重开核对"));
                    }
                    let wanted=if current["preview"].is_object(){"reopen_draft"}else{"private_preview"};
                    if phase!=wanted{return Err(no("请从原单当前阶段发起只读续核"));}
                }
                if let Some(repair_at)=after_slot_repair_at.as_deref(){
                    crate::article_transport::plan_model_inventory(&tx,day,id,actor,original,repair_at)?;
                }else{
                    crate::article_transport::plan_recheck(&tx,day,id,actor,original,&phase)?;
                }
            }
        }
        Command::PlanEditorSlotRepair { operation,revision,fingerprint,after_block,confirmed } => {
            if offer.is_some()||!confirmed||after_block!=3{
                return Err(no("仅原岗可明确登记一次第 3 块之后的图位纠正"));
            }
            let current=active(&tx,id,&operation)?;
            let pack=article_delivery::package(&tx,day,id,actor)?;
            require_version(&pack,&current)?;
            if revision!=pack.revision||fingerprint!=pack.fingerprint{return Err(no("原稿审定版已变化"));}
            let editor=bound_editor(&tx,id)?.ok_or_else(||no("原稿草稿未绑定"))?;
            crate::article_transport::plan_slot_repair(&tx,day,id,actor,&operation,&editor,&pack)?;
        }
        Command::ClaimEditorSlotInsert { operation,document_id,cover_id } => {
            if offer!=Some(("editor_slot_repair",1)){
                return Err(invalid(StatusCode::FORBIDDEN,"仅限本单已派发的单次图位操作"));
            }
            crate::article_transport::claim_slot_insert(&tx,day,id,actor,&operation,&document_id,&cover_id)?;
            submission=json!({"slot_insert_granted":true});
        }
        Command::PlanLayoutResume { operation,revision,fingerprint,editor,expected_attempt,confirmed,allow_missing_once,use_saved_only } => {
            if !confirmed || (allow_missing_once||use_saved_only&&expected_attempt<1)&&expected_attempt<8 || allow_missing_once&&use_saved_only || !(matches!(expected_attempt,1..=4|7)||expected_attempt>=8||use_saved_only&&expected_attempt>=3){return Err(no("续办须明确确认同一草稿的对应装版回执"));}
            let current=active(&tx,id,&operation)?;
            let pack=article_delivery::package(&tx,day,id,actor)?;
            require_version(&pack,&current)?;
            if revision!=pack.revision || fingerprint!=pack.fingerprint || current["editor"]!=editor {
                return Err(no("原草稿或审定稿版变化，未登记装版续办"));
            }
            if expected_attempt==1{
                // 首棒死在中间某图位的粘贴读回（不是末段封面形状）时，本单草稿已含
                // 冻结前缀的一部分：普通续办要求从头装版会覆盖现场，检查点通道
                // 才是精确续接。按形状分流——只有恰好停在某个正文图位的粘贴相位
                // 才走检查点登记，其余形状维持原有续办语义。
                let paste_midstream=tx.query_row("SELECT json_extract(r.result,'$.phase') FROM article_transport_runs r
                    WHERE r.task=?1 AND r.operation=?2 AND r.action='layout' AND r.attempt=1 AND r.finished_at IS NOT NULL
                      AND json_extract(r.result,'$.status')='not_completed'
                      AND json_extract(r.result,'$.reason')='article_readback_unconfirmed'
                      AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=r.task AND
                        (o.finished_at IS NULL OR json_extract(o.result,'$.status')='access_stop'
                         OR (o.action='layout' AND o.operation=r.operation AND o.attempt>1)))",
                    params![id,operation],|r|r.get::<_,Option<String>>(0)).optional().map_err(sql)?.flatten()
                    .and_then(|phase:String|phase.strip_prefix("stream_paste:").and_then(|n:&str|n.parse::<usize>().ok()))
                    .filter(|n|*n<pack.blocks.len()&&pack.images.iter().any(|img|img.after==*n));
                if paste_midstream.is_some(){
                    crate::article_transport::plan_stream_checkpoint_resume(&tx,day,id,actor,&operation,&editor,&pack,1,false)?;
                }else{
                    crate::article_transport::plan_layout_resume(&tx,day,id,actor,&operation,&editor,&pack,use_saved_only)?;
                }
                        }else if expected_attempt==2&&use_saved_only
                && !tx.query_row("SELECT EXISTS(SELECT 1 FROM article_stream_persisted_side_resumes WHERE task=?1 AND operation=?2)",
                    params![id,operation],|r|r.get::<_,bool>(0)).map_err(sql)?{
                // 第二棒的存档媒体/封面核对专属 lane。已存在已存侧授权的续办形状不属于这里——
                // 它们的重领走下方按授权行路由的分支。
                crate::article_transport::plan_saved_media_or_cover(&tx,day,id,actor,&operation,&editor,&pack)?;
            }else if expected_attempt>=2&&use_saved_only
                && tx.query_row("SELECT EXISTS(SELECT 1 FROM article_stream_persisted_side_resumes WHERE task=?1 AND operation=?2 AND anchor<>-1)
                    AND EXISTS(SELECT 1 FROM article_transport_runs r WHERE r.task=?1 AND r.operation=?2 AND r.action='layout'
                      AND r.finished_at IS NOT NULL
                      AND json_extract(r.result,'$.phase')='cover'
                      AND json_extract(r.result,'$.reason')='article_cover_persistence_unconfirmed')",
                    params![id,operation],|r|r.get::<_,bool>(0)).map_err(sql)?{
                // 检查点续办已越过断点、停在封面持久化：正文与图超出断点形状，
                // 断点授权再发也走不通，唯一正确的续办是沿已存封面的只读核对。
                // finalize 车道内部负责安全替换已消费的断点授权。
                crate::article_transport::plan_saved_cover_finalize(&tx,day,id,actor,&operation,&editor,&pack)?;
            }else if expected_attempt==2&&use_saved_only
                && tx.query_row("SELECT EXISTS(SELECT 1 FROM article_stream_persisted_side_resumes WHERE task=?1 AND operation=?2 AND attempt=?3)",
                    params![id,operation,expected_attempt],|r|r.get::<_,bool>(0)).map_err(sql)?{
                crate::article_transport::renew_persisted_side_resume(&tx,day,id,actor,&operation,&editor,&pack,expected_attempt)?;
            }else if expected_attempt==2{
                crate::article_transport::plan_picker_resume(&tx,day,id,actor,&operation,&editor,&pack)?;
            }else if use_saved_only && expected_attempt>=3 && tx.query_row("SELECT EXISTS(SELECT 1 FROM article_saved_media_readbacks WHERE task=?1 AND operation=?2)",params![id,operation],|r|r.get::<_,bool>(0)).map_err(sql)?{
                crate::article_transport::renew_saved_media_readback(&tx,day,id,actor,&operation,&editor,&pack,expected_attempt)?;
            }else if use_saved_only && expected_attempt>=3 && tx.query_row("SELECT EXISTS(SELECT 1 FROM article_stream_persisted_side_resumes WHERE task=?1 AND operation=?2 AND attempt=?3)",params![id,operation,expected_attempt],|r|r.get::<_,bool>(0)).map_err(sql)?{
                crate::article_transport::renew_persisted_side_resume(&tx,day,id,actor,&operation,&editor,&pack,expected_attempt)?;
            }else if use_saved_only&&expected_attempt<8{
                return Err(no("没有已存媒体只读核对可续办"));
            }else if expected_attempt==3{
                crate::article_transport::plan_picker_binding_recheck(&tx,day,id,actor,&operation,&editor,&pack)?;
            }else if expected_attempt==4{
                crate::article_transport::plan_stream_persisted_resume(&tx,day,id,actor,&operation,&editor,&pack)?;
            }else if expected_attempt==7{
                crate::article_transport::plan_stream_visual_resume(&tx,day,id,actor,&operation,&editor,&pack)?;
            }else if use_saved_only{
                crate::article_transport::plan_persisted_side_resume(&tx,day,id,actor,&operation,&editor,&pack,expected_attempt)?;
            }else{
                crate::article_transport::plan_stream_checkpoint_resume(&tx,day,id,actor,&operation,&editor,&pack,expected_attempt,allow_missing_once)?;
            }
        }
        Command::PrepareLayout {
            revision,
            fingerprint,
        } => {
            let pack = article_delivery::package(&tx, day, id, actor)?;
            if revision != pack.revision || fingerprint != pack.fingerprint {
                return Err(no("请刷新本单审定稿版"));
            }
            external_dispatch(&tx, day, &pack.fact)?;
            let object = bound_editor(&tx, id)?
                .ok_or_else(|| no("先核对并绑定原单草稿；没有绑定时不打开或新建其它草稿"))?;
            if owns_layout(&tx, id)? {
                return Err(no("装版已领取，请核对同一草稿，不重复下发"));
            }
            let reused: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM firefox_article_work WHERE task<>?1 AND object=?2)
                OR EXISTS(SELECT 1 FROM firefox_draft_creations WHERE task<>?1 AND object=?2 AND state='bound')
                OR EXISTS(SELECT 1 FROM firefox_slots WHERE task<>?1 AND object=?2 AND lane='x-article')",
                params![id,object], |r|r.get(0)).map_err(sql)?;
            if reused {
                return Err(no("该平台草稿已绑定其它发布单，未下发装版"));
            }
            let old_cover: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM firefox_article_cover_attempt WHERE task=?1)",
                    [id],
                    |r| r.get(0),
                )
                .map_err(sql)?;
            let old_inline: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM firefox_article_inline_attempt WHERE task=?1)",
                    [id],
                    |r| r.get(0),
                )
                .map_err(sql)?;
            let old = tx.query_row("SELECT attempted_at,release_at,public_url FROM firefox_article_work WHERE task=?1",
                [id], |r|Ok((r.get::<_,Option<String>>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?)))
                .optional().map_err(sql)?;
            if old_cover
                || old_inline
                || old.is_some_and(|(a, r, u)| a.is_some() || r.is_some() || u.is_some())
            {
                return Err(no(
                    "已有旧装版或放行记录，请沿原执行器核对，不能换执行器重新装版",
                ));
            }
            let old_cmd = super::DraftAction::Layout {
                actor: actor.to_owned(),
                account_confirmed: false,
            };
            article_delivery::stage(&tx, day, id, &object, &pack, true, &old_cmd)?;
            let op: String = tx
                .query_row("SELECT lower(hex(randomblob(24)))", [], |r| r.get(0))
                .map_err(sql)?;
            let mut expected = pack.metadata();
            expected["material"] = pack.browser_packet(day);
            let at = Utc::now().to_rfc3339();
            tx.execute("INSERT INTO article_workbench_receipts(task,operation,expected,started_at) VALUES(?1,?2,?3,?4)",
                params![id,op,expected.to_string(),at]).map_err(sql)?;
            event(
                &tx,
                id,
                "article-workbench-layout-request",
                &json!({"operation":op,"object":object,
                "revision":pack.revision,"fingerprint":pack.fingerprint})
                .to_string(),
            )?;
            packet = json!({"operation":op,"account":ACCOUNT,"editor":object,"draft_id":object.strip_prefix(EDITOR),
                "material":expected["material"],"revision":pack.revision,"fingerprint":pack.fingerprint,
                "execution":"adapter_required"});
        }
        Command::Inspect { operation } => {
            let r = active(&tx, id, &operation)?;
            if offer.is_some_and(|(action,n)|action=="layout"&&n>1){
                let pack=article_delivery::package(&tx,day,id,actor)?;
                require_version(&pack,&r)?;
                if bound_editor(&tx,id)?.as_deref()!=r["editor"].as_str(){
                    return Err(no("原草稿绑定变化，未继续装版"));
                }
            }
            packet = json!({"operation":operation,"account":ACCOUNT,"editor":r["editor"],
                "draft_id":r["editor"].as_str().and_then(|url|url.strip_prefix(EDITOR)),
                "material":r["package"]["material"],"revision":r["package"]["revision"],
                "fingerprint":r["package"]["fingerprint"],"execution":"read_only"});
        }
        Command::Readback {
            operation,
            phase,
            observed,
        } => {
            let current = active(&tx, id, &operation)?;
            let pack = article_delivery::package(&tx, day, id, actor)?;
            require_version(&pack, &current)?;
            let readonly=match phase{
                ReadbackPhase::Layout=>None,
                ReadbackPhase::PrivatePreview=>Some("private_preview"),
                ReadbackPhase::Reopened=>Some("reopen_draft"),
            };
            if let Err(error)=record_readback(&tx,id,&current,phase,&observed){
                // Commit the rejected observation before returning 409, even if
                // the browser loses its own final report.
                if let Some(action)=readonly.filter(|_|error.0==StatusCode::CONFLICT){
                    let expected=&current["package"]["material"];
                    let mut evidence=json!({"phase":action,"operation":operation,
                        "attempt":offer.map(|(_,n)|n),"reason":error.1,
                        "observed_url":observed.url.split(['?','#']).next().filter(|s|s.starts_with(EDITOR)&&s.len()<180),
                        "correct_account":observed.account==ACCOUNT,
                        "title_matches":observed.title==expected["title"],
                        "observed_at":timestamp(&observed.observed_at).ok().map(|at|at.to_rfc3339()),
                        "expected_draft_id":current["editor"].as_str().and_then(|s|s.strip_prefix(EDITOR)),
                        "observed_draft_id":Some(observed.draft_id.as_str()).filter(|s|platform_id(s)),
                        "expected_block_count":expected["blocks"].as_array().map(Vec::len),
                        "observed_block_count":observed.blocks.as_array().map(Vec::len),
                        "expected_cover_id":current["layout"]["cover_id"],
                        "observed_cover_id":observed.cover.as_ref().filter(|m|media_id(&m.id)).map(|m|&m.id),
                        "cover_loaded":observed.cover.as_ref().map(|m|m.loaded),
                        "observed_inline_count":observed.images.len(),
                        "expected_inline_count":expected["images"].as_array().map(Vec::len)});
                    if let Err((kind,index))=article_text_match(&observed.blocks,&expected["blocks"],action=="private_preview"){
                        evidence["text_difference"]=json!({"kind":kind,"block_index":index});
                    }
                    event(&tx,id,"article-readonly-readback-rejected",&evidence.to_string())?;
                    if let Some((action,attempt))=offer{
                        crate::article_transport::reject_readback(&tx,id,&operation,action,attempt,&error.1,&evidence)?;
                    }
                    tx.commit().map_err(sql)?;
                }
                return Err(error);
            }
            if let Some((action,attempt))=offer{
                crate::article_transport::finish_recheck(&tx,id,&operation,action,attempt,&Utc::now().to_rfc3339())?;
            }
        }
        Command::Release {
            operation,
            confirmed,
        } => {
            let current = active(&tx, id, &operation)?;
            let pack = article_delivery::package(&tx, day, id, actor)?;
            require_version(&pack, &current)?;
            authorize_release(&tx, day, id, actor, &operation, &current, &pack, confirmed)?;
        }
        Command::Schedule {
            operation,
            confirmed,
            window,
        } => {
            let current = active(&tx, id, &operation)?;
            let pack = article_delivery::package(&tx, day, id, actor)?;
            require_version(&pack, &current)?;
            if current["intent_at"].is_string() || current["public_url"].is_string() {
                return Err(no("已有提交意图，只能查本单排期和原帖"));
            }
            authorize_release(&tx, day, id, actor, &operation, &current, &pack, confirmed)?;
            let editor = current["editor"].as_str().unwrap_or_default();
            crate::x_dispatch::grant_article_browser(&tx, day, id, actor, &pack, editor, window)?;
        }
        Command::ClaimScheduled {
            operation,
            observed,
        } => {
            let current = active(&tx, id, &operation)?;
            if current["intent_at"].is_string() {
                submission = json!({"state":"reconcile_only","intent_recorded":true,
                    "reason":"本单已有提交意图，只能对账"});
            } else {
                let result = (|| -> ApiResult<Value> {
                    if held_for(&tx, ACCOUNT, LANE)?.is_some() {
                        return Err(no("X 长文有访问停点，未登记此次提交意图"));
                    }
                    if crate::article_transport::short_readback_in_progress(&tx,Utc::now())? {
                        return Err(no("已提交的短帖正在回读，未登记长文提交意图"));
                    }
                    let pack = article_delivery::package(&tx, day, id, actor)?;
                    require_version(&pack, &current)?;
                    let editor = current["editor"].as_str().unwrap_or_default();
                    let proof = verify_editor(
                        &current,
                        &observed,
                        editor,
                        &current["reopened"]["observed_at"],
                        false,
                    )?;
                    crate::x_dispatch::claim_article_browser(
                        &tx,
                        day,
                        id,
                        actor,
                        &pack,
                        editor,
                        timestamp(&observed.observed_at)?,
                        &proof,
                    )
                })();
                match result {
                    Ok(value) => {
                        packet = value;
                        packet["operation"] = operation.into();
                        packet["execution"] = "scheduled_browser_submit".into();
                        submission = json!({"state":"intent_recorded","intent_recorded":true});
                    }
                    Err(error) if error.0.is_client_error() => {
                        // Domain rejections above precede the intent write. Keep
                        // transport/SQLite failures unclassified for readback.
                        submission = json!({"state":"not_submitted","intent_recorded":false,"reason":error.1});
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        Command::BeginManualSubmit {
            operation,
            confirmed,
            observed,
        } => {
            let current = active(&tx, id, &operation)?;
            let pack = article_delivery::package(&tx, day, id, actor)?;
            require_version(&pack, &current)?;
            external_dispatch(&tx, day, &pack.fact)?;
            if !confirmed
                || current["release_at"].is_null()
                || !current["reopened"].is_object()
                || current["intent_at"].is_string()
            {
                return Err(no("须由发布岗放行后确认一次；若已有提交意图只能核原帖"));
            }
            let checked = timestamp(&observed.observed_at)?;
            if checked < Utc::now() - Duration::minutes(2) {
                return Err(no("请先在原草稿核对当前正文及图片，再确认提交"));
            }
            let editor = current["editor"].as_str().unwrap_or_default();
            let fresh = verify_editor(
                &current,
                &observed,
                editor,
                &current["reopened"]["observed_at"],
                false,
            )?;
            if crate::x_dispatch::live_article_gate(&tx, ACCOUNT, id)?.is_some() {
                return Err(no("同账号仍有未决长文或上一小时已提交的长文；先按原单对账"));
            }
            let at = Utc::now().to_rfc3339();
            tx.execute(
                "UPDATE article_workbench_receipts SET intent_at=?2 WHERE task=?1",
                params![id, at],
            )
            .map_err(sql)?;
            event(
                &tx,
                id,
                "article-workbench-manual-submit-intent",
                &json!({"operation":operation,"actor":actor,"at":at,"before_submit":fresh})
                    .to_string(),
            )?;
            packet = json!({"operation":operation,"editor":current["editor"],"account":ACCOUNT,
                "revision":pack.revision,"fingerprint":pack.fingerprint,"execution":"manual_confirmation_only"});
        }
        Command::ReadPublic {
            operation,
            observed,
        } => {
            let current=active(&tx,id,&operation)?;
            if let Some((_,action,_))=offered {
                let designated=crate::article_transport::public_readback_url(&tx,id,&operation)?;
                let matches_offer=match action {
                    "observe_public"=>designated.as_deref()==Some(observed.url.as_str()),
                    "observe_profile"=>{
                        let intent=current["intent_at"].as_str().ok_or_else(||no("原发布单没有提交意图"))?;
                        let expires=crate::article_transport::profile_readback_deadline(&tx,id,intent)?;
                        let at=timestamp(&observed.published_at)?;
                        let within_window=match expires {Some(end)=>at<=timestamp(&end)?,None=>true};
                        within_window && designated.as_deref().is_none_or(|url|url==observed.url)
                    }
                    _=>false,
                };
                if !matches_offer{return Err(no("公开回执不是原单本次派发所指定的原帖"));}
            }
            read_public(&tx, day, id, &current, observed)?;
        }
        Command::RequestPublicReadback { operation, url } => {
            if offered.is_some() {
                return Err(no("请从原发布单登记只读对账"));
            }
            let current=active(&tx,id,&operation)?;
            if current["intent_at"].is_null() || !current["public_url"].is_null() || !current["public"].is_null() {
                return Err(no("只有已登记提交意图且原帖未核的长文可登记只读对账"));
            }
            if crate::article_transport::request_public_readback(&tx,id,&operation,actor,url.trim())? {
                event(&tx,id,"article-public-readback-requested",
                    &json!({"operation":operation,"actor":actor,"url":url.trim()}).to_string())?;
            }
        }
        Command::RecordStop {
            operation,
            reason,
            http_status,
            observed_at,
        } => {
            let started = match read_receipts(&tx, id)?.filter(|v| v["operation"] == operation) {
                Some(r) => r["started_at"].as_str().map(str::to_owned),
                None => creation::started(&tx, id, actor, &operation)?,
            }
            .ok_or_else(|| no("停点回执不属于本次办理"))?;
            let at = timestamp(&observed_at)?;
            if at < timestamp(&started)?
                || at > Utc::now() + Duration::seconds(30)
                || !matches!(
                    (reason.as_str(), http_status),
                    ("login_required", None | Some(401))
                        | ("challenge", None | Some(403))
                        | ("access_denied", None | Some(403))
                        | ("rate_limit", None | Some(429))
                )
            {
                return Err(no("该回执无法证明本次长文出现了登录、验证、拒绝或限流停点"));
            }
            if held_for(&tx, ACCOUNT, LANE)?.is_none() {
                super::record_observed_stop(
                    &tx,
                    ACCOUNT,
                    id,
                    &reason,
                    LANE,
                    "article",
                    "原单浏览器观察",
                    &json!({"http_status":http_status,"network":{"observed_at":at.to_rfc3339()}}),
                )?;
            }
        }
    }
    tx.commit().map_err(sql)?;
    Ok(
        json!({"article_workbench":view(&c,day,id,actor,crate::browser_routing::normal_x(app,LANE),app.task_clock)?,
            "packet":packet,"submission":submission}),
    )
}

fn media_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 100
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn record_readback(
    c: &Connection,
    id: i64,
    r: &Value,
    phase: ReadbackPhase,
    o: &Observation,
) -> ApiResult<()> {
    let editor = r["editor"].as_str().unwrap_or_default();
    let (field, predecessor, wanted_url) = match phase {
        ReadbackPhase::Layout => ("layout", &r["started_at"], editor.to_owned()),
        ReadbackPhase::PrivatePreview => (
            "preview",
            &r["layout"]["observed_at"],
            format!("{editor}/preview"),
        ),
        ReadbackPhase::Reopened => ("reopened", &r["preview"]["observed_at"], editor.to_owned()),
    };
    if r["release_at"].is_string() || r[field].is_object() {
        return Err(no("已登记该步骤或已放行，保留原回执"));
    }
    let proof = verify_editor_mode(r,o,&wanted_url,predecessor,field=="layout",field=="preview")?;
    c.execute(
        &format!("UPDATE article_workbench_receipts SET {field}=?2 WHERE task=?1"),
        params![id, proof.to_string()],
    )
    .map_err(sql)?;
    event(
        c,
        id,
        &format!("article-workbench-{field}-readback"),
        &proof.to_string(),
    )
}

fn normalized_visible(text:&str)->String{
    text.replace('\u{200b}',"").split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn literal_domain_link(label:&str,href:&str)->bool {
    let Some(domain)=href.strip_prefix("//") else{return false};
    if domain!=label || domain.len()>253 || !domain.contains('.') {return false}
    let valid_part=|s:&str|!s.is_empty() && s.len()<=63 &&
        s.as_bytes()[0].is_ascii_alphanumeric() && s.as_bytes()[s.len()-1].is_ascii_alphanumeric() &&
        s.bytes().all(|b|b.is_ascii_alphanumeric() || b==b'-');
    domain.split('.').all(valid_part) && domain.rsplit('.').next().is_some_and(|t|
        t.len()>=2 && t.bytes().all(|b|b.is_ascii_alphabetic()))
}

#[cfg(test)]
mod literal_domain_tests {
    use super::*;
    #[test] fn literal_autolink_preserves_destination() {
        assert!(literal_domain_link("draw.io","//draw.io"));
        for h in ["//draw.io/next","//draw.io?q=1","//draw.io#frag","//draw.io:81","//draw.io@other.com","//other.com","//t.co/abc"]{
            assert!(!literal_domain_link("draw.io",h));
        }
        assert!(!literal_domain_link("bad..io","//bad..io"));
        assert!(!literal_domain_link("127.0.0.1","//127.0.0.1"));
        let expected=json!([{"kind":"p","text":"try draw.io"}]);
        let seen=|href:&str|json!([{"kind":"p","text":"try draw.io","marks":[{"kind":"link","start":4,"end":11,"href":href}]}]);
        for preview in [false,true]{
            assert!(article_text_match(&seen("//draw.io"),&expected,preview).is_ok());
            assert!(article_text_match(&seen("//draw.io?hidden=1"),&expected,preview).is_err());
            assert!(article_text_match(&seen("//draw.io"),&seen("https://approved.example/"),preview).is_err());
        }
    }
}

// Both the frozen package and observations use UTF-16 offsets.
fn normalized_links(block:&Value)->Option<Vec<(usize,String,String)>>{
    let text:Vec<u16>=block["text"].as_str()?.encode_utf16().collect();
    let mut links=Vec::new();
    if block["marks"].is_null(){return Some(links);}
    for mark in block["marks"].as_array()?{
        if mark["kind"]!="link"{continue}
        let start=usize::try_from(mark["start"].as_u64()?).ok()?;
        let end=usize::try_from(mark["end"].as_u64()?).ok()?;
        if start>=end||end>text.len(){return None;}
        let before=String::from_utf16(&text[..start]).ok()?.replace('\u{200b}',"");
        let raw_label=String::from_utf16(&text[start..end]).ok()?.replace('\u{200b}',"");
        let label=normalized_visible(&raw_label);
        if label.is_empty(){return None;}
        let prefix=normalized_visible(&before);
        let sep=!prefix.is_empty()&&(before.ends_with(char::is_whitespace)||raw_label.starts_with(char::is_whitespace));
        let href=mark["href"].as_str()?;
        if !(href.starts_with("https://")||href.starts_with("http://")||literal_domain_link(&raw_label,href)){return None;}
        links.push((prefix.encode_utf16().count()+usize::from(sep),label,href.to_owned()));
    }
    links.sort();
    if links.windows(2).any(|w|w[0].0==w[1].0){return None;}
    Some(links)
}

type LinkEvidence=(usize,String,String);
type TextDifference=(&'static str,Option<usize>);

fn visible_text_and_links(blocks:&Value)->Result<(String,Vec<(LinkEvidence,usize)>),TextDifference>{
    let mut text=String::new();
    let mut offset=0;
    let mut links=Vec::new();
    for (index,block) in blocks.as_array().ok_or(("blocks_missing",None))?.iter()
        .filter(|b|b["kind"]!="image").enumerate(){
        let here=Some(index+1);
        let block_text=normalized_visible(block["text"].as_str().ok_or(("text_unreadable",here))?);
        let block_links=normalized_links(block).ok_or(("link_evidence_invalid",here))?;
        if block_text.is_empty(){continue}
        if !text.is_empty(){text.push(' '); offset+=1;}
        links.extend(block_links.into_iter().map(|(pos,label,href)|((offset+pos,label,href),index+1)));
        offset+=block_text.encode_utf16().count();
        text.push_str(&block_text);
    }
    Ok((text,links))
}

fn visible_blocks_match(actual:&Value,expected:&Value)->Result<(),TextDifference>{
    let (seen,found)=visible_text_and_links(actual)?;
    let (approved,wanted)=visible_text_and_links(expected)?;
    if seen.is_empty()||seen!=approved {return Err(("visible_text",None));}
    if let Some((_,i))=wanted.iter().find(|(link,_)|!found.iter().any(|(a,_)|a==link)){
        return Err(("approved_link_missing_or_redirected",Some(*i)));
    }
    if let Some((_,i))=found.iter().find(|(link,_)|!wanted.iter().any(|(a,_)|a==link)&&link.1!=link.2&&!literal_domain_link(&link.1,&link.2)){
        return Err(("added_link_redirects",Some(*i)));
    }
    Ok(())
}

// The retired editor/public checks compare ordered, nonempty visible text
// blocks. Presentation marks do not affect that result; links still do.
fn ordered_visible_blocks_match(actual:&Value,expected:&Value)->Result<(),TextDifference>{
    let read=|blocks:&Value|->Result<Vec<(usize,String,Vec<LinkEvidence>)>,TextDifference>{
        let mut text=Vec::new();
        for (idx,block) in blocks.as_array().ok_or(("blocks_missing",None))?.iter()
            .filter(|b|b["kind"]!="image").enumerate(){
            let here=Some(idx+1);
            let value=normalized_visible(block["text"].as_str().ok_or(("text_unreadable",here))?);
            let links=normalized_links(block).ok_or(("link_evidence_invalid",here))?;
            if !value.is_empty(){text.push((idx+1,value,links));}
        }
        Ok(text)
    };
    let a=read(actual)?;
    let w=read(expected)?;
    if a.is_empty()||a.len()!=w.len(){return Err(("visible_block_count",None));}
    for ((a_idx,actual,found),(w_idx,approved,wanted)) in a.iter().zip(w.iter()){
        if actual!=approved{return Err(("visible_block_text",Some(*a_idx)));}
        if wanted.iter().any(|link|!found.contains(link)){
            return Err(("approved_link_missing_or_redirected",Some(*w_idx)));
        }
        if found.iter().any(|link|!wanted.contains(link)&&link.1!=link.2&&!literal_domain_link(&link.1,&link.2)){
            return Err(("added_link_redirects",Some(*a_idx)));
        }
    }
    Ok(())
}

fn article_text_match(actual:&Value,expected:&Value,preview:bool)->Result<(),TextDifference>{
    if preview{visible_blocks_match(actual,expected)}else{ordered_visible_blocks_match(actual,expected)}
}

fn verify_editor(
    r:&Value,o:&Observation,wanted_url:&str,predecessor:&Value,first:bool,
)->ApiResult<Value>{
    verify_editor_mode(r,o,wanted_url,predecessor,first,false)
}

fn verify_editor_mode(
    r:&Value,o:&Observation,wanted_url:&str,predecessor:&Value,first:bool,preview:bool,
)->ApiResult<Value>{
    let editor=r["editor"].as_str().unwrap_or_default();
    let material=&r["package"]["material"];
    let at=timestamp(&o.observed_at)?;
    let min=timestamp(predecessor.as_str().ok_or_else(||no("先交上一步同稿回执"))?)?;
    if o.url!=wanted_url{return Err(no("所读页面地址不是本单预览或原编辑器"));}
    if o.account!=ACCOUNT{return Err(no("回执账号与本单不符"));}
    if editor.strip_prefix(EDITOR)!=Some(o.draft_id.as_str()){return Err(no("回执草稿号与原单不符"));}
    if at<=min||at>Utc::now()+Duration::seconds(30){return Err(no("回执时间不在本步骤范围"));}
    if !preview&&o.title!=material["title"]{
        return Err(no("回执标题与审定稿不符"));
    }
    if let Err((kind,_))=article_text_match(&o.blocks,&material["blocks"],preview){
        return Err(no(match kind{
            "approved_link_missing_or_redirected"=>"回执缺少审定链接或链接目标已改变",
            "added_link_redirects"=>"平台所见新增链接与可见裸链接目标不一致",
            "link_evidence_invalid"=>"回执的链接位置或目标无法核实",
            "visible_block_count"=>"回执可见正文块数与审定稿不符",
            "visible_block_text"=>"回执可见正文或块序与审定稿不符",
            _=>"回执可见正文或阅读顺序与审定稿不符",
        }));
    }
    let old = &r["layout"];
    let cover = match (&o.cover, material["cover"]["id"].as_str()) {
        (None, None) => Value::Null,
        (Some(actual), Some(wanted))
            if actual.loaded
                && media_id(&actual.id)
                && (if first {
                    actual.source_sha.as_deref() == Some(wanted)
                } else {
                    old["cover_id"] == actual.id
                }) =>
        {
            json!(actual.id)
        }
        _ => return Err(no("原稿封面缺失或身份未核齐")),
    };
    let wanted = material["images"]
        .as_array()
        .ok_or_else(|| no("原稿图位记录缺失"))?;
    let mut images = vec![];
    let mut identities = std::collections::HashSet::new();
    if let Some(id) = cover.as_str() {
        identities.insert(id);
    }
    if o.images.len() != wanted.len() {
        return Err(no("正文图数量与审定稿不同"));
    }
    for (i, (actual, saved)) in o.images.iter().zip(wanted).enumerate() {
        if !actual.loaded
            || !media_id(&actual.id)
            || !identities.insert(actual.id.as_str())
            || saved["after"] != actual.after
            || !(if first {
                actual.source_sha.as_deref() == saved["id"].as_str()
            } else {
                old["inline"][i]["id"] == actual.id
            })
        {
            return Err(no("正文图身份、位置或加载状态未核齐"));
        }
        images.push(json!({"id":actual.id,"after":actual.after}));
    }
    Ok(
        json!({"source":"browser_adapter_observation","observed_at":at.to_rfc3339(),"account":ACCOUNT,"url":o.url,
        "draft_id":o.draft_id,"matched_blocks":o.blocks.as_array().map(Vec::len),"cover_id":cover,"inline":images,
        "text_verification":if preview{"normalized_visible_with_exact_links"}else{"normalized_ordered_blocks_with_exact_links"}}),
    )
}

fn read_public(c: &Connection, day: &str, id: i64, r: &Value, o: PublicReadback) -> ApiResult<()> {
    let intent = timestamp(
        r["intent_at"]
            .as_str()
            .ok_or_else(|| no("原发布单没有提交意图"))?,
    )?;
    let at = timestamp(&o.published_at)?;
    let now = Utc::now();
    let post = o
        .url
        .strip_prefix("https://x.com/ymtuanlive/status/")
        .filter(|s| platform_id(s));
    let material = &r["package"]["material"];
    if post.is_none()
        || o.account != ACCOUNT
        || o.title != material["title"]
        || ordered_visible_blocks_match(&o.blocks,&material["blocks"]).is_err()
        || at < intent - Duration::seconds(2)
        || at > now
    {
        return Err(no("公开原帖的作者、审定正文或实发时间未核齐；仍只对账"));
    }
    if r["public_url"].as_str().is_some_and(|v| v != o.url) {
        return Err(no("原单已有另一条原帖，保留原回执"));
    }
    let mut expected = material.clone();
    expected["expected_cover_media_id"] = r["layout"]["cover_id"].clone();
    expected["expected_inline"] = r["layout"]["inline"].clone();
    let media = if o
        .media
        .as_ref()
        .and_then(|m| m.cover_count)
        .is_some_and(|n| n > 1)
    {
        json!({"status":"mismatch","cover":"unexpected_count"})
    } else {
        crate::x_dispatch::media_check(&json!({"public_media":o.media}), &expected)
    };
    let fact = r["package"]["fact"].as_str();
    let rev = r["package"]["revision"].as_i64();
    let fingerprint = r["package"]["fingerprint"].as_str();
    let proof = json!({"state":"public_text_verified","source":"browser_adapter","url":o.url,
        "account":ACCOUNT,"post_id":post,"published_at":at.to_rfc3339(),"observed_at":now.to_rfc3339(),
        "revision":rev,"fingerprint":fingerprint,"public_media":media});
    if r["public_url"].is_null() {
        let bytes = proof.to_string();
        let sha = format!("{:x}", Sha256::digest(bytes.as_bytes()));
        let updated=c.execute("UPDATE manual_x_handoffs SET post_id=?5,url=?6,reported_at=?7,observed_at=?7,
             published_at=?8,readback_sha=?9,receipt=?10 WHERE day=?1 AND fact=?2 AND channel='x_article'
             AND rev=?3 AND digest=?4 AND planned_at IS NULL AND post_id IS NULL",
            params![day,fact,rev,fingerprint,post,o.url,now.to_rfc3339(),at.to_rfc3339(),sha,bytes]).map_err(sql)?;
        if updated != 1 {
            return Err(no("已存在其它原稿回执，未覆盖"));
        }
        c.execute(
            "UPDATE firefox_article_work SET public_url=?2 WHERE task=?1",
            params![id, o.url],
        )
        .map_err(sql)?;
    }
    c.execute(
        "UPDATE article_workbench_receipts SET public=?2 WHERE task=?1",
        params![id, proof.to_string()],
    )
    .map_err(sql)?;
    crate::x_dispatch::finish_article_browser(c, id, post.unwrap_or_default(), &proof)?;
    event(
        c,
        id,
        "article-workbench-public-readback",
        &proof.to_string(),
    )
}
