use crate::{
    article_delivery, browser_work, connection, invalid, review, same_host, valid_day, ApiError,
    ApiResult, App,
};
use anyhow::Result;
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Duration, FixedOffset, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, sync::Arc};

pub(crate) const CHANNEL: &str = "x_thread";
pub(crate) const ACCOUNT: &str = "@ymtuanlive";
const MAX_SEGMENT_CHARS: usize = 4_000;

fn bad(s: &str) -> ApiError {
    invalid(StatusCode::BAD_REQUEST, s)
}
fn no(s: &str) -> ApiError {
    invalid(StatusCode::CONFLICT, s)
}
fn sql(e: rusqlite::Error) -> ApiError {
    anyhow::Error::from(e).into()
}

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS x_thread_releases (
        id INTEGER PRIMARY KEY, day TEXT NOT NULL, fact TEXT NOT NULL, channel TEXT NOT NULL CHECK(channel='x_thread'),
        rev INTEGER NOT NULL, task INTEGER NOT NULL, source_task INTEGER NOT NULL, source_seq INTEGER NOT NULL,
        publisher TEXT NOT NULL, released_by TEXT NOT NULL, approved_sha TEXT NOT NULL, note TEXT NOT NULL,
        opened TEXT NOT NULL, closes TEXT NOT NULL, released_at TEXT NOT NULL, superseded_at TEXT,
        UNIQUE(day,fact,channel,rev), FOREIGN KEY(task) REFERENCES role_work(id),
        FOREIGN KEY(source_task,source_seq) REFERENCES role_work_packages(task_id,seq),
        FOREIGN KEY(day,fact,channel,rev) REFERENCES draft_versions(day,fact,channel,rev));
      CREATE TABLE IF NOT EXISTS x_thread_segments (
        release_id INTEGER NOT NULL, segment INTEGER NOT NULL CHECK(segment>=1), attempt TEXT NOT NULL UNIQUE,
        body_sha TEXT NOT NULL, parent_url TEXT, media TEXT NOT NULL, intent_at TEXT NOT NULL,
        permalink TEXT UNIQUE, published_at TEXT, observed_at TEXT, receipt TEXT,
        PRIMARY KEY(release_id,segment),FOREIGN KEY(release_id) REFERENCES x_thread_releases(id));
      CREATE TABLE IF NOT EXISTS x_thread_release_extensions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, release_id INTEGER NOT NULL, day TEXT NOT NULL, fact TEXT NOT NULL,
        task INTEGER NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, old_opens TEXT NOT NULL, old_closes TEXT NOT NULL,
        new_opens TEXT NOT NULL, new_closes TEXT NOT NULL, note TEXT NOT NULL,
        FOREIGN KEY(release_id) REFERENCES x_thread_releases(id));
      CREATE TABLE IF NOT EXISTS x_thread_segment_voids (
        id INTEGER PRIMARY KEY AUTOINCREMENT, release_id INTEGER NOT NULL, segment INTEGER NOT NULL,
        attempt TEXT NOT NULL, body_sha TEXT NOT NULL, parent_url TEXT, media TEXT NOT NULL, intent_at TEXT NOT NULL,
        actor TEXT NOT NULL, voided_at TEXT NOT NULL, note TEXT NOT NULL, evidence TEXT NOT NULL,
        FOREIGN KEY(release_id) REFERENCES x_thread_releases(id));")?;
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Segment {
    body: String,
    #[serde(default)]
    media_ids: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Content {
    segments: Vec<Segment>,
}

fn present(s: &str, cap: usize) -> bool {
    !s.trim().is_empty() && s.chars().count() <= cap
}
fn valid_id(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
}
fn parse_content(body: &str) -> Result<Content> {
    Ok(serde_json::from_str(body)?)
}
pub(crate) fn draft_segments(body: &str) -> Result<Value> {
    Ok(json!(parse_content(body)?.segments))
}

pub(crate) fn draft_body(req: &Value) -> ApiResult<String> {
    if req.get("layout").is_some() || req.get("body").is_some() {
        return Err(bad("串帖只接受有顺序的分段正文和配图 ID"));
    }
    let segments: Vec<Segment> =
        serde_json::from_value(req["segments"].clone()).map_err(|_| bad("请提供串帖分段列表"))?;
    if !(2..=25).contains(&segments.len())
        || segments.iter().any(|s| {
            !present(&s.body, MAX_SEGMENT_CHARS)
                || s.body.trim() != s.body
                || s.body.contains(['\r', '\0'])
                || s.media_ids.len() > 4
                || s.media_ids.iter().any(|id| !valid_id(id))
                || s.media_ids.iter().collect::<BTreeSet<_>>().len() != s.media_ids.len()
        })
    {
        return Err(bad(
            "串帖需 2–25 段，每段有正文、最多 4 张不同的本题配图；正文首尾不得空白",
        ));
    }
    serde_json::to_string(&Content { segments }).map_err(|e| anyhow::Error::from(e).into())
}

pub(crate) fn media(c: &Connection, day: &str, fact: &str, ids: &[String]) -> ApiResult<Vec<Value>> {
    ids.iter()
        .map(|id| {
            let (mime, bytes): (String, Vec<u8>) = c
                .query_row(
                    "SELECT mime,bytes FROM local_media WHERE day=?1 AND fact=?2 AND id=?3",
                    params![day, fact, id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(sql)?
                .ok_or_else(|| no("分段配图不属于这个业务日和选题"))?;
            if !matches!(mime.as_str(), "image/webp" | "image/jpeg" | "image/png")
                || bytes.is_empty()
                || bytes.len() > crate::layout::MAX_BYTES
                || format!("{:x}", Sha256::digest(&bytes)) != *id
            {
                return Err(no("串帖配图与已登记字节不符"));
            }
            Ok(json!({"id":id,"mime":mime,"href":format!("/api/days/{day}/media/{fact}/{id}")}))
        })
        .collect()
}

pub(crate) fn check_draft_media(
    c: &Connection,
    day: &str,
    fact: &str,
    body: &str,
) -> ApiResult<()> {
    let content = parse_content(body)?;
    let ids = content
        .segments
        .into_iter()
        .flat_map(|s| s.media_ids)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    media(c, day, fact, &ids)?;
    Ok(())
}

pub(crate) fn version_media_ids(
    c: &Connection,
    day: &str,
    fact: &str,
    rev: i64,
) -> Result<Vec<String>> {
    let body: String = c.query_row(
        "SELECT body FROM draft_versions WHERE day=?1 AND fact=?2 AND channel=?3 AND rev=?4",
        params![day, fact, CHANNEL, rev],
        |r| r.get(0),
    )?;
    Ok(parse_content(&body)?
        .segments
        .into_iter()
        .flat_map(|s| s.media_ids)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect())
}

pub(crate) struct Role {
    pub(crate) fact: String,
    pub(crate) publisher: String,
    pub(crate) dispatcher: String,
    pub(crate) state: String,
}
pub(crate) fn role(c: &Connection, day: &str, task: i64) -> ApiResult<Role> {
    c.query_row("SELECT fact,assignee,dispatcher,state FROM role_work WHERE day=?1 AND id=?2 AND kind='publish' AND fact IS NOT NULL",
        params![day,task],|r|Ok(Role{fact:r.get(0)?,publisher:r.get(1)?,dispatcher:r.get(2)?,state:r.get(3)?}))
        .optional().map_err(sql)?.ok_or_else(||invalid(StatusCode::NOT_FOUND,"找不到本业务日已绑定选题的发布任务"))
}

pub(crate) struct Release {
    pub(crate) id: i64,
    pub(crate) fact: String,
    pub(crate) rev: i64,
    pub(crate) source_task: i64,
    pub(crate) source_seq: i64,
    pub(crate) publisher: String,
    pub(crate) approved: String,
    pub(crate) opens: String,
    pub(crate) closes: String,
    pub(crate) superseded: bool,
}
pub(crate) fn release(c: &Connection, day: &str, task: i64, id: i64) -> ApiResult<Release> {
    c.query_row("SELECT id,rev,source_task,source_seq,publisher,approved_sha,opened,closes,superseded_at IS NOT NULL,fact
        FROM x_thread_releases WHERE day=?1 AND task=?2 AND id=?3",params![day,task,id],
        |r|Ok(Release{id:r.get(0)?,rev:r.get(1)?,source_task:r.get(2)?,source_seq:r.get(3)?,publisher:r.get(4)?,
            approved:r.get(5)?,opens:r.get(6)?,closes:r.get(7)?,superseded:r.get(8)?,fact:r.get(9)?}))
        .optional().map_err(sql)?.ok_or_else(||no("没有本任务同一版本的串帖放行"))
}

fn key(day: &str, fact: &str) -> review::Key {
    (day.into(), fact.into(), CHANNEL.into())
}
fn signed(
    c: &Connection,
    day: &str,
    task: i64,
    role: &Role,
    rev: i64,
) -> ApiResult<(i64, i64, String)> {
    let (origin, seq, fact, version) =
        article_delivery::signed_assignment(c, day, task, &role.publisher, CHANNEL, "thread")
            .map_err(sql)?
            .ok_or_else(|| no("发布岗须先签收唯一一份当前串帖稿件"))?;
    if fact != role.fact || version != rev {
        return Err(no("签收稿件和放行版本不一致"));
    }
    let digest = review::approved_fingerprint(c, &key(day, &fact), rev)?;
    Ok((origin, seq, digest))
}

pub(crate) fn time(value: &str) -> ApiResult<DateTime<FixedOffset>> {
    DateTime::parse_from_rfc3339(value).map_err(|_| bad("时间须带时区"))
}
fn permalink(url: &str) -> bool {
    url.strip_prefix("https://x.com/ymtuanlive/status/")
        .is_some_and(|id| {
            (15..=20).contains(&id.len())
                && !id.starts_with('0')
                && id.bytes().all(|b| b.is_ascii_digit())
        })
}

fn read_view(c: &Connection, day: &str, task: i64) -> ApiResult<Value> {
    let role = role(c, day, task)?;
    let hold = browser_work::held_for(c, ACCOUNT, "x-short")?;
    let mut releases = Vec::new();
    let mut q=c.prepare("SELECT id,rev,source_task,source_seq,publisher,released_by,note,opened,closes,released_at,superseded_at
        FROM x_thread_releases WHERE day=?1 AND task=?2 ORDER BY id DESC").map_err(sql)?;
    let mut rows = q.query(params![day, task]).map_err(sql)?;
    while let Some(r) = rows.next().map_err(sql)? {
        let id = r.get::<_, i64>(0).map_err(sql)?;
        let rev = r.get::<_, i64>(1).map_err(sql)?;
        let (title, body, current) = review::draft_version(c, &key(day, &role.fact), rev)?;
        let content = parse_content(&body)?;
        let mut steps=c.prepare("SELECT segment,attempt,parent_url,intent_at,permalink,published_at,observed_at,receipt
            FROM x_thread_segments WHERE release_id=?1 ORDER BY segment").map_err(sql)?;
        let saved=steps.query_map([id],|r|{
            let url=r.get::<_,Option<String>>(4)?;
            Ok(json!({"index":r.get::<_,usize>(0)?,"state":if url.is_some(){"confirmed"}else{"unknown"},
               "attempt_id":r.get::<_,String>(1)?,"parent_url":r.get::<_,Option<String>>(2)?,"intent_at":r.get::<_,String>(3)?,
               "permalink":url,"published_at":r.get::<_,Option<String>>(5)?,"observed_at":r.get::<_,Option<String>>(6)?,
               "receipt":r.get::<_,Option<String>>(7)?.and_then(|s|serde_json::from_str::<Value>(&s).ok())}))
        }).map_err(sql)?.collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
        let unknown = saved
            .iter()
            .find(|v| v["state"] == "unknown")
            .and_then(|v| v["index"].as_u64());
        let closed = r.get::<_, String>(8).map_err(sql)?;
        let opens = r.get::<_, String>(7).map_err(sql)?;
        let superseded = r.get::<_, Option<String>>(10).map_err(sql)?;
        let state = if unknown.is_some() {
            "reconcile_only"
        } else if saved.len() == content.segments.len() {
            "confirmed"
        } else if superseded.is_some() {
            "superseded"
        } else if !current {
            "stale_revision"
        } else if role.state != "claimed" {
            "publisher_not_active"
        } else if time(&closed)? <= Utc::now() {
            "window_closed"
        } else if time(&opens)? > Utc::now() {
            "waiting_window"
        } else if hold.is_some() {
            "access_hold"
        } else {
            "ready_for_next_segment"
        };
        let next = (state == "ready_for_next_segment").then_some(saved.len() + 1);
        let segments = content
            .segments
            .iter()
            .enumerate()
            .map(|(idx, p)| {
                json!({"index":idx+1,"body":p.body,"media_ids":p.media_ids,
            "progress":saved.get(idx)})
            })
            .collect::<Vec<_>>();
        let mut vq=c.prepare("SELECT segment,attempt,intent_at,actor,voided_at,note,evidence
            FROM x_thread_segment_voids WHERE release_id=?1 ORDER BY id").map_err(sql)?;
        let voids=vq.query_map([id],|r|{
            Ok(json!({"index":r.get::<_,usize>(0)?,"attempt_id":r.get::<_,String>(1)?,
               "intent_at":r.get::<_,String>(2)?,"actor":r.get::<_,String>(3)?,
               "voided_at":r.get::<_,String>(4)?,"note":r.get::<_,String>(5)?,
               "evidence":serde_json::from_str::<Value>(&r.get::<_,String>(6)?).unwrap_or(Value::Null)}))
        }).map_err(sql)?.collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
        releases.push(json!({"id":id,"revision":rev,"title":title,"current_revision":current,
            "source_task":r.get::<_,i64>(2).map_err(sql)?,"source_sequence":r.get::<_,i64>(3).map_err(sql)?,
            "publisher":r.get::<_,String>(4).map_err(sql)?,"released_by":r.get::<_,String>(5).map_err(sql)?,
            "note":r.get::<_,String>(6).map_err(sql)?,"opens_at":opens,"expires_at":closed,
            "released_at":r.get::<_,String>(9).map_err(sql)?,"superseded_at":superseded,"state":state,
            "next_segment":next,"reconcile_segment":unknown,"segments":segments,"voids":voids}));
    }
    Ok(
        json!({"day":day,"task":task,"fact":role.fact,"account":ACCOUNT,"publisher":role.publisher,
        "dispatcher":role.dispatcher,"execution":"local_contract_only","online_hold":hold,"releases":releases}),
    )
}

pub(crate) async fn read(
    State(app): State<Arc<App>>,
    Path((day, task)): Path<(String, i64)>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    Ok(Json(read_view(&*(connection(&app.db)?), &day, task)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Observation {
    account: String,
    body: String,
    permalink: String,
    final_url: String,
    parent_url: Option<String>,
    published_at: String,
    observed_at: String,
    image_count: usize,
    loaded_image_count: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RootObservation {
    account: String,
    url: String,
    body: String,
    form: String,
    observed_at: String,
    tab_id: i64,
    document_id: String,
    media_ids: Vec<String>,
    image_count: usize,
    loaded_image_count: usize,
    upload_error: bool,
}

fn segment_packet(
    c: &Connection,
    day: &str,
    task: i64,
    role: &Role,
    actor: &str,
    release_id: i64,
    index: usize,
    now: DateTime<Utc>,
) -> ApiResult<(Release, Segment, Value)> {
    let r = release(c, day, task, release_id)?;
    if r.superseded
        || actor != role.publisher
        || actor != r.publisher
        || role.state != "claimed"
        || time(&r.opens)? > now
        || time(&r.closes)? <= now
    {
        return Err(no("本段没有此发布岗可用的稿版放行或不在时窗内"));
    }
    if browser_work::held_for(c, ACCOUNT, "x-short")?.is_some() {
        return Err(no("账号在线访问仍有停点；未登记提交意图"));
    }
    let (source, seq, digest) = signed(c, day, task, role, r.rev)?;
    if (source, seq, digest) != (r.source_task, r.source_seq, r.approved.clone()) {
        return Err(no("已签收稿图与放行版本已变化"));
    }
    let (_, body, _) = review::draft_version(c, &key(day, &role.fact), r.rev)?;
    let mut content = parse_content(&body)?;
    let offset = index.checked_sub(1).ok_or_else(|| bad("段号从 1 开始"))?;
    if offset >= content.segments.len() {
        return Err(bad("段号不在本稿范围"));
    }
    let segment = content.segments.swap_remove(offset);
    let mut q = c
        .prepare(
            "SELECT segment,permalink FROM x_thread_segments WHERE release_id=?1 ORDER BY segment",
        )
        .map_err(sql)?;
    let done = q
        .query_map([r.id], |row| {
            Ok((row.get::<_, usize>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql)?;
    if done
        .iter()
        .enumerate()
        .any(|(i, (n, u))| *n != i + 1 || u.is_none())
        || index != done.len() + 1
    {
        return Err(no("只能办理下一段；已有提交意图的段须先对账，不能再提交"));
    }
    let images = media(c, day, &role.fact, &segment.media_ids)?;
    let packet = json!({"day":day,"task":task,"release_id":r.id,"index":index,"account":ACCOUNT,"revision":r.rev,
        "fingerprint":r.approved,"body":segment.body,"media":images,"parent_url":done.last().and_then(|(_,u)|u.as_deref()),
        "opens_at":r.opens,"expires_at":r.closes});
    Ok((r, segment, packet))
}

fn record_segment(
    c: &Connection,
    r: &Release,
    segment: &Segment,
    mut packet: Value,
    at: &str,
) -> ApiResult<Value> {
    let ticket: String = c
        .query_row("SELECT lower(hex(randomblob(24)))", [], |z| z.get(0))
        .map_err(sql)?;
    let body_sha = format!("{:x}", Sha256::digest(segment.body.as_bytes()));
    c.execute("INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,parent_url,media,intent_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7)",params![r.id,packet["index"].as_u64(),ticket,body_sha,packet["parent_url"].as_str(),
        serde_json::to_string(&segment.media_ids).map_err(anyhow::Error::from)?,at]).map_err(sql)?;
    packet["attempt_id"] = ticket.into();
    packet["intent_at"] = at.into();
    Ok(packet)
}

fn check_native_root(o: &RootObservation, segment: &Segment, now: DateTime<Utc>) -> ApiResult<()> {
    let observed = time(&o.observed_at)?;
    let doc = o.document_id.as_bytes();
    if o.form != "thread_root"
        || o.account != ACCOUNT
        || o.url != "https://x.com/compose/post"
        || o.tab_id < 0
        || !(doc.len() == 32 || doc.len() == 36)
        || !doc.iter().all(|b| b.is_ascii_hexdigit() || *b == b'-')
        || o.body != segment.body
        || o.media_ids != segment.media_ids
        || o.image_count != segment.media_ids.len()
        || o.loaded_image_count != segment.media_ids.len()
        || o.upload_error
        || observed < now - Duration::seconds(45)
        || observed > now + Duration::seconds(5)
    {
        return Err(no("原生首帖的账号、编辑器、正文或原图未核齐，未登记意图"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Action {
    Release {
        actor: String,
        revision: i64,
        confirmed: bool,
        opens_at: String,
        expires_at: String,
        note: String,
    },
    ExtendWindow {
        actor: String,
        release_id: i64,
        opens_at: String,
        expires_at: String,
        note: String,
    },
    PrepareRoot {
        actor: String,
        release_id: i64,
    },
    BeginRoot {
        actor: String,
        release_id: i64,
        revision: i64,
        fingerprint: String,
        observed: RootObservation,
    },
    InspectRoot {
        actor: String,
        release_id: i64,
        attempt_id: String,
    },
    BeginSegment {
        actor: String,
        release_id: i64,
        index: usize,
    },
    ReconcileSegment {
        actor: String,
        release_id: i64,
        index: usize,
        attempt_id: String,
        observation: Observation,
    },
    VoidSegmentIntent {
        actor: String,
        release_id: i64,
        index: usize,
        note: String,
        evidence: Value,
    },
}

pub(crate) async fn apply(
    State(app): State<Arc<App>>,
    Path((day, task)): Path<(String, i64)>,
    h: HeaderMap,
    Json(action): Json<Action>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    if !app.daily {
        return Err(invalid(StatusCode::FORBIDDEN, "串帖办理只写入日常工作台"));
    }
    let mut c = connection(&app.db)?;
    return apply_core(&mut c, &day, task, action, app.task_clock);
}

// 账本动作核心:与 HTTP apply 完全同一套授权、校验与记账。配对扩展传输通道
// 的命令代理只复用本函数,绝不复制授权逻辑——能做什么仍由放行记录、签收
// 稿版、停点与时窗决定,通道只是执行面的搬运工。
pub(crate) fn apply_core(c: &mut Connection, day: &str, task: i64, action: Action, task_clock: bool) -> ApiResult<Json<Value>> {
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    let role = role(&tx, &day, task)?;
    let now = Utc::now();
    let at = now.to_rfc3339();
    let mut attempt = None;
    let mut preparation = None;
    let mut submission = None;
    match action {
        Action::Release {
            actor,
            revision,
            confirmed,
            opens_at,
            expires_at,
            note,
        } => {
            if !confirmed
                || actor != role.dispatcher
                || actor == role.publisher
                || role.state != "claimed"
                || !present(&note, 1000)
            {
                return Err(no(
                    "该串帖需由原发布任务派单人放行，发布岗先领取并签收当前稿件",
                ));
            }
            let (opens, closes) = (time(&opens_at)?, time(&expires_at)?);
            if closes <= now || opens >= closes || closes - opens > Duration::hours(24) {
                return Err(bad("填写有效的逐稿放行时窗，最长 24 小时"));
            }
            let (source, seq, digest) = signed(&tx, &day, task, &role, revision)?;
            let (_, body, _) = review::draft_version(&tx, &key(&day, &role.fact), revision)?;
            check_draft_media(&tx, &day, &role.fact, &body)?;
            let prior: Option<(i64, String, String, String, String, bool)> = tx
                .query_row(
                    "SELECT id,approved_sha,opened,closes,note,superseded_at IS NOT NULL
                FROM x_thread_releases WHERE day=?1 AND fact=?2 AND rev=?3",
                    params![day, role.fact, revision],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                        ))
                    },
                )
                .optional()
                .map_err(sql)?;
            if let Some((id, sha, opened, closed, old_note, replaced)) = prior {
                release(&tx, &day, task, id)?;
                if replaced
                    || sha != digest
                    || time(&opened)? != opens
                    || time(&closed)? != closes
                    || old_note != note
                {
                    return Err(no("此稿版已有放行记录，不能重开或改写；时窗可用 extend_window 延期"));
                }
            } else {
                let submitted:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_thread_segments s JOIN x_thread_releases r ON r.id=s.release_id
                    WHERE r.day=?1 AND r.fact=?2)",params![day,role.fact],|r|r.get(0)).map_err(sql)?;
                if submitted {
                    return Err(no("本选题已有串帖提交意图；按原记录对账，不能另开首段"));
                }
                tx.execute("UPDATE x_thread_releases SET superseded_at=?3 WHERE day=?1 AND fact=?2 AND superseded_at IS NULL",params![day,role.fact,at]).map_err(sql)?;
                tx.execute("INSERT INTO x_thread_releases(day,fact,channel,rev,task,source_task,source_seq,publisher,released_by,approved_sha,note,opened,closes,released_at)
                    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                    params![day,role.fact,CHANNEL,revision,task,source,seq,role.publisher,actor,digest,note,opens.to_rfc3339(),closes.to_rfc3339(),at]).map_err(sql)?;
            }
        }
        // 延期放行时窗（工作流加固 #2）：不新建 release、不重造链，只在尚无任何
        // 分段提交意图时改这一条放行记录的 opens/closes，并逐次留审计行。
        // 一旦已有 intent/提交，只许按原记录对账，时窗不再可改。
        Action::ExtendWindow {
            actor,
            release_id,
            opens_at,
            expires_at,
            note,
        } => {
            if actor != role.dispatcher
                || actor == role.publisher
                || role.state != "claimed"
                || !present(&note, 1000)
            {
                return Err(no(
                    "延期放行时窗须由原发布任务派单人办理（不能是发布岗本人），并写明依据",
                ));
            }
            let (opens, closes) = (time(&opens_at)?, time(&expires_at)?);
            if closes <= now || opens >= closes || closes - opens > Duration::hours(24) {
                return Err(bad("填写有效的逐稿放行时窗，最长 24 小时"));
            }
            let r = release(&tx, &day, task, release_id)?;
            if r.fact != role.fact {
                return Err(no("放行记录不属于本任务选题"));
            }
            if r.superseded {
                return Err(no("该放行记录已被替代，不能延期"));
            }
            let submitted: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM x_thread_segments WHERE release_id=?1)",
                    [r.id],
                    |row| row.get(0),
                )
                .map_err(sql)?;
            if submitted {
                return Err(no("该放行已有提交意图，只能按原记录对账，不能延期时窗"));
            }
            if time(&r.opens)? != opens || time(&r.closes)? != closes {
                let (new_opens, new_closes) = (opens.to_rfc3339(), closes.to_rfc3339());
                tx.execute(
                    "UPDATE x_thread_releases SET opened=?2,closes=?3 WHERE id=?1",
                    params![r.id, new_opens, new_closes],
                )
                .map_err(sql)?;
                tx.execute(
                    "INSERT INTO x_thread_release_extensions(release_id,day,fact,task,actor,at,old_opens,old_closes,new_opens,new_closes,note)
                     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                    params![r.id, day, role.fact, task, actor, at, r.opens, r.closes, new_opens, new_closes, note],
                )
                .map_err(sql)?;
            }
        }
        Action::PrepareRoot { actor, release_id } => {
            if !task_clock {
                return Err(no("本机工作台时钟未运行"));
            }
            let (_, segment, mut packet) =
                segment_packet(&tx, &day, task, &role, &actor, release_id, 1, now)?;
            if segment.media_ids.len() > 1 {
                return Err(no("原生串帖首段目前只接纯文或单图，未生成执行包"));
            }
            packet["execution"] = "prepare_thread_root".into();
            preparation = Some(packet);
        }
        Action::BeginRoot {
            actor,
            release_id,
            revision,
            fingerprint,
            observed,
        } => {
            let r = release(&tx, &day, task, release_id)?;
            if actor != role.publisher || actor != r.publisher {
                return Err(no("仅原发布岗可办理首段"));
            }
            let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_thread_segments WHERE release_id=?1 AND segment=1)",
                [release_id],|row|row.get(0)).map_err(sql)?;
            if exists {
                submission = Some(
                    json!({"state":"reconcile_only","intent_recorded":true,"reason":"首段已有意图，只核原帖"}),
                );
            } else {
                match (|| -> ApiResult<_> {
                    if !task_clock {
                        return Err(no("本机工作台时钟未运行"));
                    }
                    let (r, segment, packet) =
                        segment_packet(&tx, &day, task, &role, &actor, release_id, 1, now)?;
                    if revision != r.rev || fingerprint != r.approved || segment.media_ids.len() > 1
                    {
                        return Err(no("首段材料、原版或执行器能力已变化"));
                    }
                    check_native_root(&observed, &segment, now)?;
                    Ok((r, segment, packet))
                })() {
                    Ok((r, segment, packet)) => {
                        let mut issued = record_segment(&tx, &r, &segment, packet, &at)?;
                        issued["execution"] = "submit_thread_root_once".into();
                        issued["tab_id"] = observed.tab_id.into();
                        issued["document_id"] = observed.document_id.into();
                        attempt = Some(issued);
                        submission =
                            Some(json!({"state":"intent_recorded","intent_recorded":true}));
                    }
                    Err(e) if e.0.is_client_error() => {
                        submission = Some(
                            json!({"state":"not_submitted","intent_recorded":false,"reason":e.1}),
                        )
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        Action::BeginSegment {
            actor,
            release_id,
            index,
        } => {
            let (r, segment, packet) =
                segment_packet(&tx, &day, task, &role, &actor, release_id, index, now)?;
            attempt = Some(record_segment(&tx, &r, &segment, packet, &at)?);
        }
        Action::InspectRoot {
            actor,
            release_id,
            attempt_id,
        } => {
            let r = release(&tx, &day, task, release_id)?;
            if actor != role.publisher || actor != r.publisher {
                return Err(no("仅原发布岗可核对首段"));
            }
            if browser_work::held_for(&tx, ACCOUNT, "x-short")?.is_some() {
                return Err(no("原账号有访问停点，保留意图"));
            }
            let (body_sha,at,raw_media,known):(String,String,String,Option<String>)=tx.query_row(
                "SELECT body_sha,intent_at,media,permalink FROM x_thread_segments WHERE release_id=?1 AND segment=1
                    AND attempt=?2 AND parent_url IS NULL",params![r.id,attempt_id],
                |row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))
                .optional().map_err(sql)?.ok_or_else(||no("未找到可读回的原首段意图"))?;
            let (_, body, _) = review::draft_version(&tx, &key(&day, &role.fact), r.rev)?;
            let content = parse_content(&body)?;
            let segment = content
                .segments
                .first()
                .ok_or_else(|| no("原首段材料缺失"))?;
            let approved: Vec<String> =
                serde_json::from_str(&raw_media).map_err(anyhow::Error::from)?;
            if approved != segment.media_ids
                || approved.len() > 1
                || body_sha != format!("{:x}", Sha256::digest(segment.body.as_bytes()))
            {
                return Err(no("原首段的审定内容或浏览器能力不匹配"));
            }
            preparation = Some(
                json!({"execution":"reconcile_thread_root_only","day":day,"task":task,
                "release_id":r.id,"index":1,"revision":r.rev,"fingerprint":r.approved,"account":ACCOUNT,
                "body":segment.body,"media":approved.iter().map(|id|json!({"id":id})).collect::<Vec<_>>(),
                "parent_url":null,"intent_at":at,"attempt_id":attempt_id,"public_url":known}),
            );
        }
        Action::ReconcileSegment {
            actor,
            release_id,
            index,
            attempt_id,
            observation,
        } => {
            let r = release(&tx, &day, task, release_id)?;
            if actor != r.publisher || actor != role.publisher {
                return Err(no("只能由本发布岗对账该段"));
            }
            let intent = tx
                .query_row(
                    "SELECT body_sha,parent_url,media,intent_at,permalink FROM x_thread_segments
                WHERE release_id=?1 AND segment=?2 AND attempt=?3",
                    params![r.id, index, attempt_id],
                    |z| {
                        Ok((
                            z.get::<_, String>(0)?,
                            z.get::<_, Option<String>>(1)?,
                            z.get::<_, String>(2)?,
                            z.get::<_, String>(3)?,
                            z.get::<_, Option<String>>(4)?,
                        ))
                    },
                )
                .optional()
                .map_err(sql)?
                .ok_or_else(|| no("未找到本段既有提交意图，不能登记原帖"))?;
            let images: Vec<String> =
                serde_json::from_str(&intent.2).map_err(anyhow::Error::from)?;
            let (published, observed, started) = (
                time(&observation.published_at)?,
                time(&observation.observed_at)?,
                time(&intent.3)?,
            );
            if observation.account != ACCOUNT
                || observation.permalink != observation.final_url
                || !permalink(&observation.permalink)
                || intent.1 != observation.parent_url
                || observation.parent_url.as_deref() == Some(observation.permalink.as_str())
                || format!("{:x}", Sha256::digest(observation.body.as_bytes())) != intent.0
                || observation.body.len() > 128 * 1024
                || observation.image_count != images.len()
                || observation.loaded_image_count != images.len()
                || published.timestamp() < started.timestamp()
                || published > observed
                || observed > now
            {
                return Err(no(
                    "回执的账号、正文、父帖、媒体数量、实际时间或永久链接未与本段对应",
                ));
            }
            if let Some(known) = intent.4 {
                if known != observation.permalink {
                    return Err(no("本段已有原帖，不能改成另一条"));
                }
            } else {
                let duplicate: bool = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM x_thread_segments WHERE permalink=?1)",
                        [&observation.permalink],
                        |z| z.get(0),
                    )
                    .map_err(sql)?;
                if duplicate {
                    return Err(no("这条永久链接已绑定另一段"));
                }
                let record = json!({"source":"operator_supplied_readback","account":ACCOUNT,"body_sha256":intent.0,"parent_url":intent.1,
                    "approved_media_ids":images,"observed_image_count":observation.image_count,
                    "loaded_image_count":observation.loaded_image_count,"media_identity":"approved_sources_and_visible_count_only","recorded_at":at});
                tx.execute("UPDATE x_thread_segments SET permalink=?3,published_at=?4,observed_at=?5,receipt=?6
                    WHERE release_id=?1 AND segment=?2 AND permalink IS NULL",params![r.id,index,observation.permalink,published.to_rfc3339(),observed.to_rfc3339(),record.to_string()]).map_err(sql)?;
            }
        }
        // 作废假 intent（受控恢复通道）：只在发布岗/派单人明确举证「该段从未
        // 发布」时可用。原行进审计表后删除——账本不再需要专门的 void 过滤
        // 口径，重办与 extend_window 自然恢复；作废永远需要人来负举证责任，
        // 因为阴性永远无法被系统自证，这正是它不走扩展命令代理的原因。
        Action::VoidSegmentIntent {
            actor,
            release_id,
            index,
            note,
            evidence,
        } => {
            if (actor != role.dispatcher && actor != role.publisher)
                || role.state != "claimed"
                || !present(&note, 1000)
            {
                return Err(no(
                    "作废分段意图须由本发布任务的派单人或发布岗办理，并写明依据",
                ));
            }
            let summary = evidence["summary"].as_str().unwrap_or("");
            if !evidence.is_object()
                || !present(summary, 2000)
                || evidence.to_string().len() > 4000
            {
                return Err(bad(
                    "作废须附阴性证据对象，含非空 summary（公开核验过程与结论，≤2000 字）",
                ));
            }
            let r = release(&tx, &day, task, release_id)?;
            if r.fact != role.fact {
                return Err(no("放行记录不属于本任务选题"));
            }
            if r.superseded {
                return Err(no("该放行记录已被替代，不能作废分段意图"));
            }
            let row: Option<(String, String, Option<String>, String, String, Option<String>)> = tx
                .query_row(
                    "SELECT attempt,body_sha,parent_url,media,intent_at,permalink FROM x_thread_segments
                     WHERE release_id=?1 AND segment=?2",
                    params![r.id, index],
                    |z| {
                        Ok((
                            z.get(0)?,
                            z.get(1)?,
                            z.get(2)?,
                            z.get(3)?,
                            z.get(4)?,
                            z.get(5)?,
                        ))
                    },
                )
                .optional()
                .map_err(sql)?;
            let (attempt_id, body_sha, parent_url, media, intent_at, permalink) =
                row.ok_or_else(|| no("本段没有可作废的提交意图"))?;
            if permalink.is_some() {
                return Err(no("本段已入账原帖，不能作废"));
            }
            if time(&intent_at)? > now - Duration::minutes(10) {
                return Err(no(
                    "提交意图登记未满 10 分钟；等足传播与回读时间后仍确认未发布再作废",
                ));
            }
            tx.execute(
                "INSERT INTO x_thread_segment_voids(release_id,segment,attempt,body_sha,parent_url,media,intent_at,actor,voided_at,note,evidence)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                params![r.id, index, attempt_id, body_sha, parent_url, media, intent_at, actor, at, note, evidence.to_string()],
            )
            .map_err(sql)?;
            tx.execute(
                "DELETE FROM x_thread_segments WHERE release_id=?1 AND segment=?2",
                params![r.id, index],
            )
            .map_err(sql)?;
        }
    }
    tx.commit().map_err(sql)?;
    let mut response = read_view(&c, &day, task)?;
    if let Some(packet) = attempt {
        response["dispatch"] = packet;
    }
    if let Some(packet) = preparation {
        response["preparation"] = packet;
    }
    if let Some(state) = submission {
        response["submission"] = state;
    }
    Ok(Json(response))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    const DAY: &str = "2026-12-28";
    const FACT: &str = "D-TEST-01";
    const TASK: i64 = 900;

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE role_work(id INTEGER PRIMARY KEY,day TEXT,kind TEXT,fact TEXT,state TEXT,assignee TEXT,dispatcher TEXT);
             CREATE TABLE role_work_packages(task_id INTEGER,seq INTEGER,PRIMARY KEY(task_id,seq));
             CREATE TABLE draft_versions(day TEXT,fact TEXT,channel TEXT,rev INTEGER,title TEXT,body TEXT,PRIMARY KEY(day,fact,channel,rev));
             CREATE TABLE firefox_effective_stops(number INTEGER,account TEXT,reason TEXT,at TEXT,not_before TEXT,evidence TEXT,task INTEGER,scope TEXT,cleared_at TEXT);",
        )
        .unwrap();
        schema(&c).unwrap();
        c.execute("INSERT INTO role_work_packages(task_id,seq) VALUES(899,1)", []).unwrap();
        let body = json!({"segments":[
            {"body":"首段正文","media_ids":[]},
            {"body":"第二段正文","media_ids":[]},
            {"body":"第三段正文","media_ids":[]}
        ]})
        .to_string();
        c.execute(
            "INSERT INTO draft_versions(day,fact,channel,rev,title,body) VALUES(?1,?2,'x_thread',2,'串帖标题',?3)",
            params![DAY, FACT, body],
        )
        .unwrap();
        c.execute(
            "INSERT INTO role_work(id,day,kind,fact,state,assignee,dispatcher) VALUES(900,?1,'publish',?2,'claimed','CEO','哈基米')",
            params![DAY, FACT],
        )
        .unwrap();
        c
    }

    fn seed_release(c: &Connection, opens: &str, closes: &str) {
        c.execute(
            "INSERT INTO x_thread_releases(id,day,fact,channel,rev,task,source_task,source_seq,publisher,released_by,approved_sha,note,opened,closes,released_at)
             VALUES(1,?1,?2,'x_thread',2,900,899,1,'CEO','哈基米','sha','放行',?3,?4,'2026-12-28T00:00:00Z')",
            params![DAY, FACT, opens, closes],
        )
        .unwrap();
    }

    fn extend<T: chrono::TimeZone>(release_id: i64, actor: &str, opens: DateTime<T>, closes: DateTime<T>, note: &str) -> Action {
        Action::ExtendWindow {
            actor: actor.into(),
            release_id,
            opens_at: opens.to_rfc3339(),
            expires_at: closes.to_rfc3339(),
            note: note.into(),
        }
    }

    fn release_view(c: &Connection) -> Value {
        read_view(c, DAY, TASK).unwrap()["releases"][0].clone()
    }

    fn audit_rows(c: &Connection) -> Vec<(String, String, String, String, String, String, String, String, i64)> {
        let mut q = c
            .prepare("SELECT actor,at,old_opens,old_closes,new_opens,new_closes,note,day,task FROM x_thread_release_extensions ORDER BY id")
            .unwrap();
        q.query_map([], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
    }

    fn instant(s: &str) -> DateTime<FixedOffset> {
        time(s).unwrap()
    }

    #[test]
    fn extend_window_reopens_expired_release_for_next_segment() {
        let mut c = db();
        let now = Utc::now();
        let old_opens = (now - Duration::hours(4)).to_rfc3339();
        let old_closes = (now - Duration::hours(1)).to_rfc3339();
        seed_release(&c, &old_opens, &old_closes);
        let before = release_view(&c);
        assert_eq!(before["state"], "window_closed");
        assert!(before["next_segment"].is_null());

        let opens = now - Duration::minutes(5);
        let closes = now + Duration::hours(20);
        let out = apply_core(&mut c, DAY, TASK, extend(1, "哈基米", opens, closes, "修 lane 后延期时窗"), true).unwrap().0;
        let r = &out["releases"][0];
        assert_eq!(r["id"], 1);
        assert_eq!(r["state"], "ready_for_next_segment");
        assert_eq!(r["next_segment"], 1);
        assert_eq!(instant(r["opens_at"].as_str().unwrap()), instant(&opens.to_rfc3339()));
        assert_eq!(instant(r["expires_at"].as_str().unwrap()), instant(&closes.to_rfc3339()));
        // 原放行记录同一行：revision/fingerprint/released_by/released_at 原样保留，不新建 release
        assert_eq!(r["revision"], 2);
        assert_eq!(r["released_by"], "哈基米");
        assert_eq!(r["released_at"], "2026-12-28T00:00:00Z");
        let (count, sha): (i64, String) = c
            .query_row("SELECT COUNT(*),MIN(approved_sha) FROM x_thread_releases", [], |z| Ok((z.get(0)?, z.get(1)?)))
            .unwrap();
        assert_eq!((count, sha.as_str()), (1, "sha"));

        let rows = audit_rows(&c);
        assert_eq!(rows.len(), 1);
        let (actor, at, old_o, old_c, new_o, new_c, note, day, task) = &rows[0];
        assert_eq!(actor, "哈基米");
        assert_eq!(day, DAY);
        assert_eq!(*task, TASK);
        assert_eq!(old_o, &old_opens);
        assert_eq!(old_c, &old_closes);
        assert_eq!(instant(new_o), instant(&opens.to_rfc3339()));
        assert_eq!(instant(new_c), instant(&closes.to_rfc3339()));
        assert_eq!(note, "修 lane 后延期时窗");
        assert!(instant(at) <= Utc::now());
    }

    #[test]
    fn extend_window_same_params_is_idempotent() {
        let mut c = db();
        let now = Utc::now();
        seed_release(&c, &(now - Duration::hours(4)).to_rfc3339(), &(now - Duration::hours(1)).to_rfc3339());
        let (opens, closes) = (now - Duration::minutes(5), now + Duration::hours(3));
        let first = apply_core(&mut c, DAY, TASK, extend(1, "哈基米", opens, closes, "延期"), true).unwrap().0;
        let second = apply_core(&mut c, DAY, TASK, extend(1, "哈基米", opens, closes, "延期"), true).unwrap().0;
        assert_eq!(second, first);
        assert_eq!(audit_rows(&c).len(), 1);
        assert_eq!(instant(release_view(&c)["expires_at"].as_str().unwrap()), instant(&closes.to_rfc3339()));
    }

    #[test]
    fn extend_window_rejects_release_with_any_segment_intent() {
        let mut c = db();
        let now = Utc::now();
        let old_opens = (now - Duration::hours(4)).to_rfc3339();
        let old_closes = (now - Duration::hours(1)).to_rfc3339();
        seed_release(&c, &old_opens, &old_closes);
        c.execute(
            "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,parent_url,media,intent_at)
             VALUES(1,1,'tick','deadbeef',NULL,'[]',?1)",
            [(now - Duration::hours(3)).to_rfc3339()],
        )
        .unwrap();
        let err = apply_core(&mut c, DAY, TASK, extend(1, "哈基米", now - Duration::minutes(5), now + Duration::hours(3), "延期"), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        let r = release_view(&c);
        assert_eq!(r["opens_at"], old_opens);
        assert_eq!(r["expires_at"], old_closes);
        assert_eq!(r["state"], "reconcile_only");
        assert!(audit_rows(&c).is_empty());
    }

    #[test]
    fn extend_window_rejects_non_dispatcher_and_publisher_self() {
        let mut c = db();
        let now = Utc::now();
        let old_opens = (now - Duration::hours(4)).to_rfc3339();
        let old_closes = (now - Duration::hours(1)).to_rfc3339();
        seed_release(&c, &old_opens, &old_closes);
        for actor in ["CEO", "路人"] {
            let err = apply_core(&mut c, DAY, TASK, extend(1, actor, now - Duration::minutes(5), now + Duration::hours(3), "延期"), true).unwrap_err();
            assert_eq!(err.0, StatusCode::CONFLICT, "actor={actor}");
        }
        let r = release_view(&c);
        assert_eq!(r["opens_at"], old_opens);
        assert_eq!(r["expires_at"], old_closes);
        assert!(audit_rows(&c).is_empty());
    }

    #[test]
    fn extend_window_rejects_invalid_window_and_note() {
        let mut c = db();
        let now = Utc::now();
        let old_opens = (now - Duration::hours(4)).to_rfc3339();
        let old_closes = (now - Duration::hours(1)).to_rfc3339();
        seed_release(&c, &old_opens, &old_closes);
        let bad_windows = [
            (now - Duration::hours(2), now - Duration::minutes(1)), // 已过期
            (now - Duration::hours(1), now + Duration::hours(24)),  // 超过 24 小时
            (now + Duration::hours(2), now + Duration::hours(1)),   // 倒挂
        ];
        for (opens, closes) in bad_windows {
            let err = apply_core(&mut c, DAY, TASK, extend(1, "哈基米", opens, closes, "延期"), true).unwrap_err();
            assert_eq!(err.0, StatusCode::BAD_REQUEST, "{opens} → {closes}");
        }
        let no_tz = Action::ExtendWindow {
            actor: "哈基米".into(),
            release_id: 1,
            opens_at: "2026-12-29T10:00:00".into(),
            expires_at: "2026-12-29T12:00:00".into(),
            note: "延期".into(),
        };
        assert_eq!(apply_core(&mut c, DAY, TASK, no_tz, true).unwrap_err().0, StatusCode::BAD_REQUEST);
        let long_note = "字".repeat(1001);
        for note in ["", "   ", long_note.as_str()] {
            let err = apply_core(&mut c, DAY, TASK, extend(1, "哈基米", now - Duration::minutes(5), now + Duration::hours(3), note), true).unwrap_err();
            assert_eq!(err.0, StatusCode::CONFLICT);
        }
        let r = release_view(&c);
        assert_eq!(r["opens_at"], old_opens);
        assert_eq!(r["expires_at"], old_closes);
        assert!(audit_rows(&c).is_empty());
    }

    #[test]
    fn extend_window_rejects_superseded_or_foreign_release() {
        let mut c = db();
        let now = Utc::now();
        seed_release(&c, &(now - Duration::hours(4)).to_rfc3339(), &(now - Duration::hours(1)).to_rfc3339());
        // 别的任务的 release_id：本任务路径找不到
        let err = apply_core(&mut c, DAY, TASK, extend(99, "哈基米", now - Duration::minutes(5), now + Duration::hours(3), "延期"), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        // 同 task 但选题不符的 release
        c.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body) VALUES(?1,'D-OTHER','x_thread',2,'别题','{}')", [DAY]).unwrap();
        c.execute(
            "INSERT INTO x_thread_releases(id,day,fact,channel,rev,task,source_task,source_seq,publisher,released_by,approved_sha,note,opened,closes,released_at)
             VALUES(2,?1,'D-OTHER','x_thread',2,900,899,1,'CEO','哈基米','sha','放行',?2,?3,'2026-12-28T00:00:00Z')",
            params![DAY, (now - Duration::hours(4)).to_rfc3339(), (now - Duration::hours(1)).to_rfc3339()],
        )
        .unwrap();
        let err = apply_core(&mut c, DAY, TASK, extend(2, "哈基米", now - Duration::minutes(5), now + Duration::hours(3), "延期"), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        // 已 superseded 的 release
        c.execute("UPDATE x_thread_releases SET superseded_at=?1 WHERE id=1", [now.to_rfc3339()]).unwrap();
        let err = apply_core(&mut c, DAY, TASK, extend(1, "哈基米", now - Duration::minutes(5), now + Duration::hours(3), "延期"), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        assert!(audit_rows(&c).is_empty());
    }

    #[test]
    fn extend_window_while_open_keeps_ready_state_and_extends_closes() {
        let mut c = db();
        let now = Utc::now();
        let old_opens = (now - Duration::hours(1)).to_rfc3339();
        let old_closes = (now + Duration::hours(1)).to_rfc3339();
        seed_release(&c, &old_opens, &old_closes);
        let before = release_view(&c);
        assert_eq!(before["state"], "ready_for_next_segment");
        assert_eq!(before["next_segment"], 1);
        let closes = now + Duration::hours(23);
        let out = apply_core(&mut c, DAY, TASK, extend(1, "哈基米", now - Duration::minutes(10), closes, "提前续窗"), true).unwrap().0;
        let r = &out["releases"][0];
        assert_eq!(r["state"], "ready_for_next_segment");
        assert_eq!(r["next_segment"], 1);
        assert_eq!(instant(r["expires_at"].as_str().unwrap()), instant(&closes.to_rfc3339()));
        let rows = audit_rows(&c);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].2, old_opens);
        assert_eq!(rows[0].3, old_closes);
    }

    fn void(release_id: i64, index: usize, actor: &str, note: &str, evidence: Value) -> Action {
        Action::VoidSegmentIntent {
            actor: actor.into(),
            release_id,
            index,
            note: note.into(),
            evidence,
        }
    }

    fn good_evidence() -> Value {
        json!({"summary":"线程页 20+ 轮扫描仅根帖一篇作者 article，fxtwitter replies 数与外人回复一致，确认段 2 从未发布"})
    }

    fn seed_confirmed_segment1(c: &Connection) {
        c.execute(
            "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,parent_url,media,intent_at,permalink)
             VALUES(1,1,'tick1','deadbeef',NULL,'[]',?1,'https://x.com/ymtuanlive/status/123456789012345678')",
            [(Utc::now() - Duration::hours(3)).to_rfc3339()],
        )
        .unwrap();
    }

    fn seed_false_intent(c: &Connection, segment: i64, age: Duration) {
        c.execute(
            "INSERT INTO x_thread_segments(release_id,segment,attempt,body_sha,parent_url,media,intent_at)
             VALUES(1,?1,'tick2','deadbeef','https://x.com/ymtuanlive/status/123456789012345678','[]',?2)",
            params![segment, (Utc::now() - age).to_rfc3339()],
        )
        .unwrap();
    }

    fn void_rows(c: &Connection) -> Vec<Value> {
        let mut q = c
            .prepare("SELECT segment,attempt,intent_at,actor,note,evidence FROM x_thread_segment_voids ORDER BY id")
            .unwrap();
        q.query_map([], |r| {
            Ok(json!({"index":r.get::<_,i64>(0)?,"attempt_id":r.get::<_,String>(1)?,
                "intent_at":r.get::<_,String>(2)?,"actor":r.get::<_,String>(3)?,
                "note":r.get::<_,String>(4)?,"evidence":r.get::<_,String>(5)?}))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
    }

    fn segment_count(c: &Connection) -> i64 {
        c.query_row("SELECT COUNT(*) FROM x_thread_segments WHERE release_id=1", [], |z| z.get(0))
            .unwrap()
    }

    #[test]
    fn void_moves_false_intent_to_audit_and_reopens_segment() {
        let mut c = db();
        let now = Utc::now();
        seed_release(&c, &(now - Duration::hours(2)).to_rfc3339(), &(now + Duration::hours(2)).to_rfc3339());
        seed_confirmed_segment1(&c);
        seed_false_intent(&c, 2, Duration::hours(1));
        let before = release_view(&c);
        assert_eq!(before["state"], "reconcile_only");

        let out = apply_core(&mut c, DAY, TASK, void(1, 2, "哈基米", "段 2 synthetic 点击未真发，三重阴性证据", good_evidence()), true).unwrap().0;
        // 原行删除，审计行完整保留原事实 + 操作人 + 证据
        assert_eq!(segment_count(&c), 1);
        let rows = void_rows(&c);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["index"], 2);
        assert_eq!(rows[0]["attempt_id"], "tick2");
        assert_eq!(rows[0]["actor"], "哈基米");
        assert_eq!(rows[0]["note"], "段 2 synthetic 点击未真发，三重阴性证据");
        assert!(rows[0]["evidence"].as_str().unwrap().contains("summary"));
        // 视图回到 ready，下一段重新可办；voids 审计可见；段 2 无 progress
        let r = &out["releases"][0];
        assert_eq!(r["state"], "ready_for_next_segment");
        assert_eq!(r["next_segment"], 2);
        assert!(r["reconcile_segment"].is_null());
        assert_eq!(r["voids"].as_array().unwrap().len(), 1);
        assert_eq!(r["voids"][0]["index"], 2);
        assert_eq!(r["voids"][0]["attempt_id"], "tick2");
        assert!(r["segments"][1]["progress"].is_null());
        assert_eq!(r["segments"][0]["progress"]["state"], "confirmed");
    }

    #[test]
    fn void_accepts_publisher_actor_too() {
        let mut c = db();
        let now = Utc::now();
        seed_release(&c, &(now - Duration::hours(2)).to_rfc3339(), &(now + Duration::hours(2)).to_rfc3339());
        seed_confirmed_segment1(&c);
        seed_false_intent(&c, 2, Duration::hours(1));
        let _ = apply_core(&mut c, DAY, TASK, void(1, 2, "CEO", "发布岗本人核验未发布", good_evidence()), true).unwrap();
        assert_eq!(void_rows(&c)[0]["actor"], "CEO");
        assert_eq!(segment_count(&c), 1);
    }

    #[test]
    fn void_rejects_foreign_actor_empty_note_and_evidence() {
        let mut c = db();
        let now = Utc::now();
        seed_release(&c, &(now - Duration::hours(2)).to_rfc3339(), &(now + Duration::hours(2)).to_rfc3339());
        seed_confirmed_segment1(&c);
        seed_false_intent(&c, 2, Duration::hours(1));
        let err = apply_core(&mut c, DAY, TASK, void(1, 2, "路人", "依据", good_evidence()), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        let err = apply_core(&mut c, DAY, TASK, void(1, 2, "哈基米", "", good_evidence()), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        let err = apply_core(&mut c, DAY, TASK, void(1, 2, "哈基米", "依据", json!({"summary":"  "})), true).unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
        let err = apply_core(&mut c, DAY, TASK, void(1, 2, "哈基米", "依据", json!({})), true).unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
        let err = apply_core(&mut c, DAY, TASK, void(1, 2, "哈基米", "依据", json!("not-object")), true).unwrap_err();
        assert_eq!(err.0, StatusCode::BAD_REQUEST);
        // 全部拒绝后原 intent 纹丝不动
        assert_eq!(segment_count(&c), 2);
        assert!(void_rows(&c).is_empty());
        assert_eq!(release_view(&c)["state"], "reconcile_only");
    }

    #[test]
    fn void_rejects_confirmed_young_missing_and_superseded() {
        let mut c = db();
        let now = Utc::now();
        seed_release(&c, &(now - Duration::hours(2)).to_rfc3339(), &(now + Duration::hours(2)).to_rfc3339());
        seed_confirmed_segment1(&c);
        // 已入账段不能作废
        let err = apply_core(&mut c, DAY, TASK, void(1, 1, "哈基米", "依据", good_evidence()), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        // 没有 intent 的段不能作废
        let err = apply_core(&mut c, DAY, TASK, void(1, 3, "哈基米", "依据", good_evidence()), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        // 登记未满 10 分钟的 intent 不能作废
        seed_false_intent(&c, 2, Duration::minutes(3));
        let err = apply_core(&mut c, DAY, TASK, void(1, 2, "哈基米", "依据", good_evidence()), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        c.execute("DELETE FROM x_thread_segments WHERE segment=2", []).unwrap();
        // superseded release 不能作废
        seed_false_intent(&c, 2, Duration::hours(1));
        c.execute("UPDATE x_thread_releases SET superseded_at=?1 WHERE id=1", [now.to_rfc3339()]).unwrap();
        let err = apply_core(&mut c, DAY, TASK, void(1, 2, "哈基米", "依据", good_evidence()), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        assert_eq!(segment_count(&c), 2);
        assert!(void_rows(&c).is_empty());
    }

    #[test]
    fn void_blocks_stale_reconcile_and_keeps_extend_design_unchanged() {
        let mut c = db();
        let now = Utc::now();
        seed_release(&c, &(now - Duration::hours(4)).to_rfc3339(), &(now - Duration::hours(1)).to_rfc3339());
        seed_confirmed_segment1(&c);
        seed_false_intent(&c, 2, Duration::hours(3));
        let _ = apply_core(&mut c, DAY, TASK, void(1, 2, "哈基米", "段 2 从未发布，阴性证据齐备", good_evidence()), true).unwrap();
        // extend_window 的既有口径不变：只要放行已有任何分段行（含已入账段 1）便不可延期——
        // 作废只移除被作废行，不改变其他段的存在事实，恢复窗口靠原时窗本身。
        let err = apply_core(&mut c, DAY, TASK, extend(1, "哈基米", now - Duration::minutes(5), now + Duration::hours(3), "延期"), true).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
        // 作废旧 attempt 的对账不再被接受
        let err = apply_core(
            &mut c,
            DAY,
            TASK,
            Action::ReconcileSegment {
                actor: "CEO".into(),
                release_id: 1,
                index: 2,
                attempt_id: "tick2".into(),
                observation: Observation {
                    account: ACCOUNT.into(),
                    body: "第二段正文".into(),
                    permalink: "https://x.com/ymtuanlive/status/223456789012345678".into(),
                    final_url: "https://x.com/ymtuanlive/status/223456789012345678".into(),
                    parent_url: Some("https://x.com/ymtuanlive/status/123456789012345678".into()),
                    published_at: now.to_rfc3339(),
                    observed_at: now.to_rfc3339(),
                    image_count: 0,
                    loaded_image_count: 0,
                },
            },
            true,
        )
        .unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);
    }
}
