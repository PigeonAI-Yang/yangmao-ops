use super::{account_guard, guard};
use crate::{invalid, ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::http::StatusCode;
use chrono::{DateTime, Duration, FixedOffset, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Input {
    Status,
    Next { #[serde(default)] home_refill: bool },
    HomeClaim { run: i64, #[serde(default)] batch: Option<u64> },
    HomeReset { run: i64, confirmed: bool, note: String },
    HomeCheck { run: i64, lease: String, #[serde(default)] batch: Option<u64> },
    HomeScan { run: i64, lease: String, viewport: u64, roots: Vec<HomeRoot>,
        #[serde(default)] shadow: Value },
    HomeFinish { run: i64, lease: String, reason: String, #[serde(default)] batch: Option<u64>,
        #[serde(default)] stop_evidence: Value, #[serde(default)] request_issues:Vec<Value>,
        #[serde(default)] opening:Value, #[serde(default)] pacing: Value },
    Authorize {
        source_url: String,
        approval_reference: String,
    },
    Close {
        id: i64,
    },
    Claim {
        id: i64,
    },
    Check {
        id: i64,
        lease: String,
    },
    ResumeThread {
        id: i64,
        #[serde(default)]
        existing_source_url: Option<String>,
    },
    OriginalBindingMissing {
        id: i64,
    },
    Thread {
        id: i64,
        lease: String,
        thread: Value,
    },
    ThreadPreview {
        id: i64,
        lease: String,
        thread: Value,
    },
    Complete {
        id: i64,
        lease: String,
        profiles: Map<String, Value>,
        #[serde(default)] pacing: Value,
        #[serde(default)]
        request_issues:Vec<Value>,
    },
    ProfileProgress {
        id: i64,
        lease: String,
        profiles: Map<String, Value>,
    },
    Stop {
        id: i64,
        lease: String,
        reason: String,
        #[serde(default)]
        profiles: Map<String, Value>,
        #[serde(default)] pacing: Value,
        #[serde(default)]
        stop_evidence: Value,
        #[serde(default)]
        reply_diagnostic: Value,
        #[serde(default)]
        request_issues:Vec<Value>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct HomeRoot {
    url: String,
    text: String,
}

impl Input {
    pub(super) fn paired(&self) -> bool {
        // Status is a read-only extension probe.  The installed growth
        // recovery path uses it after a Chrome restart to locate a pending
        // sample.  Pairing still proves the extension identity and host_header_ok
        // still restricts the caller to the local workbench.
        !matches!(self, Self::Authorize { .. } | Self::Close { .. })
    }
}

pub(super) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS growth_chrome_samples(
       id INTEGER PRIMARY KEY, day TEXT NOT NULL, task_run INTEGER NOT NULL, policy_version INTEGER NOT NULL,
       source_id TEXT NOT NULL UNIQUE, source_url TEXT NOT NULL, authorizer TEXT NOT NULL,
       approval_reference TEXT NOT NULL, authorized_at TEXT NOT NULL, phase TEXT NOT NULL,
       claimed_at TEXT, lease TEXT, thread TEXT, receipt TEXT);
       CREATE TABLE IF NOT EXISTS growth_chrome_home(
       day TEXT NOT NULL, task_run INTEGER NOT NULL, policy_version INTEGER NOT NULL,
       phase TEXT NOT NULL, lease TEXT, started_at TEXT NOT NULL, receipt TEXT NOT NULL,
       PRIMARY KEY(day,task_run));
       CREATE TABLE IF NOT EXISTS growth_chrome_home_history(
       day TEXT NOT NULL, task_run INTEGER NOT NULL, batch INTEGER NOT NULL,
       receipt TEXT NOT NULL, PRIMARY KEY(day,task_run,batch));")?;
    // 首页派单瞭望台（2a，CEO msg_6eac2f3289c3）：服务端每次评估是否发放
    // 下一批时都记录结论。拒发不再是静默的 None——原因、细节与下次评估时间
    // 持久落库，任何角色经状态接口可查。2026-12-07 batch 34 停摆 16 小时无人
    // 发现的根子就是静默拒单，此表是那条缺口的修复。
    c.execute_batch("CREATE TABLE IF NOT EXISTS growth_home_dispatch(
        day TEXT NOT NULL, task_run INTEGER NOT NULL,
        outcome TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT NOT NULL,
        next_eval_at TEXT, evaluated_at TEXT NOT NULL,
        PRIMARY KEY(day,task_run))")?;
    // 首页技术死亡连续告警（2026-12-09 修复 C，站长亲令）：连续 >=3 批
    // page_technical 死亡即开一行 unresolved 告警，任何一批以非技术原因收口
    // 自动 resolve。没有推送通道——可见面是状态接口的 growth_home_alerts 数组
    // 与库行直读，值守哨兵与执行员巡检即消费端。2026-12-09 02:48-11:04 连死
    // 八小时无人发现的缺口由这张表补齐。
    c.execute_batch("CREATE TABLE IF NOT EXISTS growth_home_alerts(
        id INTEGER PRIMARY KEY, day TEXT NOT NULL, task_run INTEGER NOT NULL,
        kind TEXT NOT NULL, opened_at TEXT NOT NULL, detail TEXT NOT NULL,
        resolved_at TEXT)")?;
    // HomeTimeline B shadow 测产（CTO msg_ad51133263e2 决议一）：被动水合捕获的
    // 分解统计逐 drain 落库。shadow 期 termination_reason 恒为
    // passive_hydration_only（决议五），合成段落地后才出现其余终止原因。
    // 测产口径四格：水合批次数、每批解析 entries、promoted 过滤后候选产出率、
    // 候选入池成功率——入池=过滤通过且入库 growth_chrome_samples 的行数。
    c.execute_batch("CREATE TABLE IF NOT EXISTS growth_chrome_home_shadow(
        id INTEGER PRIMARY KEY, day TEXT NOT NULL, task_run INTEGER NOT NULL,
        batch INTEGER NOT NULL, viewport INTEGER NOT NULL, termination_reason TEXT NOT NULL,
        hydration_batches INTEGER NOT NULL, entries_total INTEGER NOT NULL,
        post_entries INTEGER NOT NULL, promoted_skipped INTEGER NOT NULL,
        malformed_skipped INTEGER NOT NULL, duplicate_skipped INTEGER NOT NULL,
        candidates INTEGER NOT NULL, inserted INTEGER NOT NULL,
        filtered_topic INTEGER NOT NULL, filtered_used INTEGER NOT NULL,
        filtered_self INTEGER NOT NULL, filtered_empty INTEGER NOT NULL,
        batches_detail TEXT, source_ids TEXT, collected_at TEXT NOT NULL)")?;
    // 2026-12-23 增长写池止血：Next 每次轮询都按 day+phase 找待办、按 day+task_run
    // 取本班回执。历史样本含大型 thread JSON，没有索引时这两类查询会反复扫整表。
    // 仅在缺索引时执行 DDL/ANALYZE；已有索引的后续启动不重复分析大表。
    let missing: bool = c.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index'
             AND name='growth_chrome_samples_day_phase_id')
            OR NOT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index'
             AND name='growth_chrome_samples_day_run')",
        [],
        |r| r.get(0),
    )?;
    if missing {
        let tx = c.unchecked_transaction()?;
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS growth_chrome_samples_day_phase_id
                 ON growth_chrome_samples(day,phase,id);
             CREATE INDEX IF NOT EXISTS growth_chrome_samples_day_run
                 ON growth_chrome_samples(day,task_run);
             ANALYZE growth_chrome_samples;",
        )?;
        tx.commit()?;
    }
    Ok(())
}

// 告警开关唯一入口：只在批次终态转移/正式迁移时调用，不在派单评估里重复评估。
// technical 死亡连击 >=3 开一次；access_stop 终态开 access 告警（同日同班同 kind
// 未 resolve 即不重复开），对应非同类终态收口把未解决告警 resolve——连击/停点断裂即恢复。
fn growth_home_alert_transition(c:&Connection,day:&str,run:i64,scope:Option<&str>,
    streak:u32,reason:&str,phase:&str,batch:u64,now:DateTime<FixedOffset>)->Result<()>{
    if scope==Some("page_technical")&&streak>=3 {
        let open:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM growth_home_alerts
            WHERE kind='technical_streak' AND resolved_at IS NULL)",
            [],|r|r.get(0))?;
        if !open {
            c.execute("INSERT INTO growth_home_alerts(day,task_run,kind,opened_at,detail)
                VALUES(?1,?2,'technical_streak',?3,?4)",
                params![day,run,now.to_rfc3339(),
                    json!({"streak":streak,"reason":reason,
                        "note":"连续技术死亡：首页读取器连环卡死，需要人工或脚本勘查受管 Chrome 现场"}).to_string()])?;
        }
    } else {
        // 解消不受日/班束缚（item 294）：告警语义是「读取器车道当前是否处于
        // 技术死亡连击中」，连击断裂=车道恢复=未解告警一律关张，无论它开在哪一班。
        // 原实现按 day+task_run 绑定解消，跨班后旧告警成永久孤儿（rowid 7 实证：
        // 12-12 15:16 开，41+ 干净批触达不到）；同病还导致开闸按班重复放行。
        c.execute("UPDATE growth_home_alerts SET resolved_at=?1
            WHERE kind='technical_streak' AND resolved_at IS NULL",
            params![now.to_rfc3339()])?;
    }

    if scope==Some("access")&&phase=="access_stop" {
        let open:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM growth_home_alerts
            WHERE kind='access_stop' AND resolved_at IS NULL)",
            [],|r|r.get(0))?;
        if !open {
            c.execute("INSERT INTO growth_home_alerts(day,task_run,kind,opened_at,detail)
                VALUES(?1,?2,'access_stop',?3,?4)",
                params![day,run,now.to_rfc3339(),
                    json!({"batch":batch,"phase":phase,"reason":reason,"end_scope":scope,
                        "note":"首页访问/账号停点：需要核查 canonical account stop 并人工解除，解除后下一批自动续跑"}).to_string()])?;
        }
    } else {
        c.execute("UPDATE growth_home_alerts SET resolved_at=?1
            WHERE kind='access_stop' AND resolved_at IS NULL",
            params![now.to_rfc3339()])?;
    }
    Ok(())
}

fn request_pacing(c: &Connection) -> Result<Value> {
    let (version, settings) = crate::task_parameters::follow(c)?;
    Ok(json!({
        "parameter_version": version,
        "minimum_interval_seconds": settings.request_min_interval_seconds,
        "jitter_max_seconds": settings.request_jitter_max_seconds,
        "profile_min_gap_seconds": settings.profile_min_gap_seconds,
        "hourly_x_request_budget": settings.hourly_x_request_budget
    }))
}

// 发布车道避让:发布执行独占受管浏览器标签焦点(2026-12-06 job 93
// 实证:编辑器就位校验要求标签 active,扫描开新标签抢走焦点即判死)。
// 在发布单的 due 窗口及执行期,增长车道一律不发新 offer。闸只拦新
// 派发——在办批次与已领取采样照常收尾,不做不可逆终结;窗口在
// task_parameters(follow)集中配置,默认 due 前 300 秒至发回结论后
// 60 秒(回执未落的按死线兜底)。
fn local_now() -> DateTime<FixedOffset> {
    Utc::now().with_timezone(&FixedOffset::east_opt(28_800).unwrap())
}

fn read(c: &Connection, day: &str) -> Result<Value> {
    let run = round(c, day)?;
    let held = account_guard(c, "x-follow")?;
    let mut q = c.prepare(
        "SELECT id,source_url,phase,authorized_at,claimed_at,receipt FROM growth_chrome_samples
        WHERE day=?1 ORDER BY id DESC LIMIT 20",
    )?;
    let rows = q.query_map([day], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, Option<String>>(5)?,
        ))
    })?;
    let samples=rows.map(|row| -> Result<Value> {
        let (id,url,phase,authorized,claimed,raw)=row?;
        let receipt:Option<Value>=raw.as_deref().map(serde_json::from_str).transpose()?;
        let sha=receipt.as_ref().and_then(|v|v["sha256"].as_str());
        let consumed:Option<(String,Option<i64>)>=if let Some(sha)=sha {
            c.query_row("SELECT state,json_array_length(body,'$.assigned') FROM relationship_rounds
              WHERE day=?1 AND kind='follow_candidate' AND json_extract(body,'$.growth_evidence.sha256')=?2
              ORDER BY snapshot_rev DESC LIMIT 1",params![day,sha],|r|Ok((r.get(0)?,r.get(1)?))).optional()?
        } else {None};
        Ok(json!({"id":id,"source_url":url,"phase":phase,"authorized_at":authorized,"claimed_at":claimed,
            "receipt":receipt,"same_round":consumed.map(|(state,assigned)|json!({"state":state,"assigned":assigned}))}))
    }).collect::<Result<Vec<_>>>()?;
    let home = run.map(|(id,_)| home_row(c,day,id)).transpose()?.flatten();
    let mut history=Vec::new();
    if let Some((id,_))=run {
        let mut q=c.prepare("SELECT batch,receipt FROM growth_chrome_home_history
            WHERE day=?1 AND task_run=?2 ORDER BY batch DESC LIMIT 12")?;
        for row in q.query_map(params![day,id],|r|Ok((r.get::<_,u64>(0)?,r.get::<_,String>(1)?)))?{
            let (batch,raw)=row?;
            history.push(json!({"batch":batch,"receipt":serde_json::from_str::<Value>(&raw)?}));
        }
    }
    let dispatch=match run {
        Some((id,_))=>home_dispatch_row(c,day,id)?,
        None=>None,
    };
    let alerts={
        let mut rows=Vec::new();
        if let Some((id,_))=run {
            let mut q=c.prepare("SELECT id,kind,opened_at,detail,resolved_at FROM growth_home_alerts
                WHERE day=?1 AND task_run=?2 ORDER BY id DESC LIMIT 10")?;
            let mapped=q.query_map(params![day,id],|r|{
                let detail:String=r.get(3)?;
                Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
                    detail,r.get::<_,Option<String>>(4)?))
            })?;
            for row in mapped {
                let (id,kind,opened,detail,resolved)=row?;
                rows.push(json!({"id":id,"kind":kind,"opened_at":opened,
                    "detail":serde_json::from_str::<Value>(&detail)?,"resolved_at":resolved}));
            }
        }
        rows
    };
    Ok(
        json!({"status":"chrome_growth","business_day":day,"run_id":run.map(|(id,_)|id),
        "request_pacing":request_pacing(c)?, "home_discovery":home.map(|(phase,_,_,_,receipt)|json!({"phase":phase,"batch":home_batch(&receipt),"receipt":receipt,"previous_batches":history})),
        "home_dispatch":dispatch,
        "home_alerts":alerts,
        "online_hold":held.and_then(|v|v.get("stop").cloned()),"samples":samples}),
    )
}

fn home_dispatch_row(c:&Connection,day:&str,run:i64)->Result<Option<Value>>{
    let row=c.query_row("SELECT outcome,reason,detail,next_eval_at,evaluated_at FROM growth_home_dispatch
        WHERE day=?1 AND task_run=?2",params![day,run],
        |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
            r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?))).optional()?;
    row.map(|(outcome,reason,detail,next_eval,evaluated)|{
        let detail:Value=serde_json::from_str(&detail)?;
        Ok(json!({"outcome":outcome,"reason":reason,"detail":detail,
            "next_eval_at":next_eval,"evaluated_at":evaluated}))
    }).transpose()
}

fn round(c: &Connection, day: &str) -> Result<Option<(i64, i64)>> {
    let found=c.query_row("SELECT r.id,r.body FROM task_runs r JOIN task_configs cfg ON cfg.task=r.task
        WHERE r.task='relationship_follow' AND r.business_day=?1 AND r.slot_day=?1 AND cfg.enabled=1
        AND r.started IS NOT NULL AND r.finished IS NOT NULL AND r.status IN ('success','partial','empty')
        ORDER BY r.id DESC LIMIT 1",[day],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?))).optional()?;
    found
        .map(|(id, body)| {
            let body: Value = serde_json::from_str(&body)?;
            let version = body["strategy_version"]
                .as_i64()
                .unwrap_or(crate::growth_policy::active(c)?.0);
            Ok((id, version))
        })
        .transpose()
}

fn source_url(url: &str) -> Option<(String, String)> {
    let (handle, id) = url
        .trim()
        .strip_prefix("https://x.com/")?
        .split_once("/status/")?;
    ((1..=15).contains(&handle.len())
        && handle
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && (15..=20).contains(&id.len())
        && !id.starts_with('0')
        && id.bytes().all(|b| b.is_ascii_digit()))
    .then(|| {
        (
            format!("https://x.com/{}/status/{id}", handle.to_ascii_lowercase()),
            id.into(),
        )
    })
}

const HOME_URL: &str = "https://x.com/home";
const HOME_ROOT_LIMIT: usize = 9;
const HOME_VIEWPORT_LIMIT: u64 = 9; // Original 3 batches × 3 feed turns.
type HomeRow = (String, Option<String>, i64, String, Value);

fn home_row_raw(c: &Connection, day: &str, run: i64) -> Result<Option<(HomeRow, String)>> {
    let row = c.query_row("SELECT phase,lease,policy_version,started_at,receipt FROM growth_chrome_home
        WHERE day=?1 AND task_run=?2",params![day,run],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get::<_,String>(4)?))).optional()?;
    row.map(|(phase,lease,version,at,receipt)| {
        let parsed = serde_json::from_str(&receipt)?;
        Ok(((phase,lease,version,at,parsed), receipt))
    }).transpose()
}

fn home_row(c: &Connection, day: &str, run: i64) -> Result<Option<HomeRow>> {
    Ok(home_row_raw(c, day, run)?.map(|(row, _)| row))
}

fn home_batch(receipt:&Value)->u64{
    receipt["batch"].as_u64().unwrap_or(1)
}

fn archived_home(c:&Connection,day:&str,run:i64,batch:u64)->Result<Value>{
    let raw:String=c.query_row("SELECT receipt FROM growth_chrome_home_history
        WHERE day=?1 AND task_run=?2 AND batch=?3",params![day,run,batch],|r|r.get(0))
        .optional()?.context("没有该首页批次的原回执")?;
    Ok(serde_json::from_str(&raw)?)
}

fn cleared_home_stop(c:&Connection,day:&str,run:i64,receipt:&Value)->Result<Option<i64>>{
    if receipt["source"]!=HOME_URL{return Ok(None);}
    let reason=receipt["reason"].as_str().unwrap_or("");
    let explicit=receipt["stop_id"].as_i64();
    // Batch 7 predates the direct stop ID in the home receipt.
    let legacy=explicit.is_none() && day=="2026-11-30" && run==7 && home_batch(receipt)==7
        && reason=="rate_limit";
    let Some(id)=explicit.or_else(||legacy.then_some(4)) else{return Ok(None)};
    let closed:Option<(String,String,String)>=c.query_row("SELECT s.at,s.evidence,json_extract(n.body,'$.request_category')
        FROM firefox_effective_stops s JOIN firefox_account_stop_network n ON n.number=s.number
        WHERE s.number=?1 AND s.account=?2 AND s.scope='x-follow' AND s.task=0
        AND s.reason=?3 AND s.cleared_at IS NOT NULL AND length(trim(s.review))>0",
        params![id,crate::relationship::ACCOUNT,reason],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    let Some((at,evidence,category))=closed else{return Ok(None)};
    if legacy{
        let stopped=DateTime::parse_from_rfc3339(&at)?;
        let same_time=receipt["finished_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
            .is_some_and(|ended|(ended-stopped).num_milliseconds().abs()<=1000);
        return Ok((same_time&&evidence=="Chrome 增长首页：rate_limit"&&category=="x_growth_sources").then_some(id));
    }
    Ok((category=="x_growth_home").then_some(id))
}

fn home_end_scope(reason:&str)->Option<&'static str>{
    Some(match reason {
        "root_limit"|"viewport_limit"|"feed_end"|"observation_window_elapsed"=>"read",
        "loading"|"account_unconfirmed"|"page_unconfirmed"|"wrong_page"|"browser_tab_error"=>"page_technical",
        "wrong_account"|"login"|"challenge"|"forbidden"|"rate_limit"|"account_stop"
            |"subrequest_limited"|"rate_limit_unconfirmed"=>"access",
        "round_closed"|"browser_changed"|"profile_reserved"|"original_tab_unconfirmed"=>"dispatch",
        _=>return None,
    })
}

// Badge counts do not own the home timeline. The same classification is
// used for older receipts that saved the operation but called it unknown.
// 续批判定是功能本位（站长 2026-12-07 裁定）：只问这个批次的读取动作
// 本身干成了没有，不看 X 接口名。request_issues 只作日志留痕，不进判定——
// 枚举接口名永远有漏网之鱼（2026-12-07 batch 34 实证：未豁免名单里的
// useFetchProductSubscriptionsQuery 429 把整班首页扫描锁死 16 小时，
// 且服务端没有任何运维恢复路径）。技术死亡（页面加载/解析失败）仍按
// 可重试续批，真实读取受限由访问停点链路（access_stop）专门表达。
// 下面这个函数只用于收据留痕的归类标注（把已知的非读取链轮询从 unknown
// 标成 other_surface，便于排查时区分噪音与信号）；它不参与任何续批或
// 停点判定，未识别的接口保持 unknown 原样，不影响功能语义。
fn home_badge_count_issue(issue:&Value)->bool{
    issue["surface"]=="home" && issue["scope"]=="subrequest" &&
        matches!(issue["operation"].as_str(),
            Some("ViewerBadgeCounts") | Some("useFetchProductSubscriptionsQuery")) &&
        issue["http_status"]==429 &&
        issue["network"]["request_type"]=="page_api"
}

fn stopped_home_can_continue(receipt:&Value)->bool{
    receipt["source"]==HOME_URL
        && receipt["reason"].as_str().and_then(home_end_scope)==Some("page_technical")
        && receipt["platform_actions"].as_u64()==Some(0)
        && receipt["queued_sources"].as_u64()==Some(0)
        // 2026-12-12 batch31 死锁实证：r32 起判死证据经 stop_evidence/visible_stop_notice 落账，
        // 而本闸要求三者全空才放行技术死亡续批——带证据的批次永不可续、terminal 又不可 reset，
        // lane 直接死锁。end_scope 分类（technical/access）已承担停点分辨职责，
        // access 类账号停点 end_scope 命中 access 即被本闸第一条件挡下，
        // evidence/notice 在场不该阻塞技术死亡续批；stop_id 保留作最后防线。
        && receipt["stop_id"].is_null()
}

// The terminal receipt can retire an empty, abandoned reader batch.
// An old tab is never reopened by this transition: Chrome sweeps its own
// ledger before polling, and a new batch has its own lease and reader key.
fn abandoned_home_can_continue(receipt:&Value)->bool{
    receipt["source"]==HOME_URL && receipt["status"]=="stopped"
        && receipt["reason"]=="original_tab_unconfirmed" && receipt["end_scope"]=="dispatch"
        && ["platform_actions","viewports","queued_sources"].iter()
            .all(|key|receipt[*key].as_u64()==Some(0))
        && ["seen","roots"].iter().all(|key|receipt[*key].as_array().is_some_and(Vec::is_empty))
        && ["source_ids","consumed_source_ids","opening","request_issues"].iter()
            .all(|key|receipt[*key].is_null()||receipt[*key].as_array().is_some_and(Vec::is_empty))
        && ["stop_id","stop_evidence","visible_stop_notice"].iter().all(|key|receipt[*key].is_null())
}

fn home_opening(raw:&Value)->Vec<Value>{
    // 12-21 forensics 透传重构（CTO 批准）：事件体从六键白名单改整体透传——
    // stage/elapsed_ms 保留机器判据校验（stage 枚举+600s 上限，后者对齐批次
    // deadline：重试周期累积耗时必然超过 120s，120s 上限会把重试期事件整段
    // 吞掉，batch31 实证），其余字段（route/pending/document/status/
    // document_id/restarts/refreshes/grace_ms/census 等 detail 取证）原样上行，
    // 不再静默剥壳。单字段序列化超 4KB 的字符串按字符截断、非字符串值整体
    // 替换为截断标记，被裁字段名记入 _truncated_fields 如实标注；数组上限
    // 64 对齐扩展侧 openingTrace 48+余量。
    raw.as_array().into_iter().flatten().take(64).filter_map(|event|{
        let stage=event["stage"].as_str().filter(|s|matches!(*s,
            "created"|"local_bound"|"navigation_dispatched"|"tab_updated"|"target_committed"
                |"target_bound"|"probe"|"opening_conflict"|"opening_failed"
                |"hydration_refresh"|"hydration_retries_exhausted"))?;
        let ms=event["elapsed_ms"].as_u64().filter(|ms|*ms<=600_000)?;
        let mut out=serde_json::Map::new();
        out.insert("stage".to_owned(),json!(stage));
        out.insert("elapsed_ms".to_owned(),json!(ms));
        let mut truncated=Vec::new();
        if let Some(obj)=event.as_object(){
            for (key,value) in obj{
                if key=="stage"||key=="elapsed_ms"{continue;}
                let size=value.to_string().len();
                if size<=4096{
                    out.insert(key.clone(),value.clone());
                }else if let Some(s)=value.as_str(){
                    let mut end=0;let mut chars=0;
                    for ch in s.chars(){if chars>=2000{break;}end+=ch.len_utf8();chars+=1;}
                    out.insert(key.clone(),json!(format!("{}…[truncated {}B]",&s[..end],size)));
                    truncated.push(key.clone());
                }else{
                    out.insert(key.clone(),json!({"_truncated":true,"_bytes":size}));
                    truncated.push(key.clone());
                }
            }
        }
        if !truncated.is_empty(){out.insert("_truncated_fields".to_owned(),json!(truncated));}
        Some(Value::Object(out))
    }).collect()
}

// 首页派单判定的结构化结论。拒绝发放不再是静默的 None：每次评估都带着
// 机器可读原因与细节持久落库（growth_home_dispatch），任何角色经状态接口
// 可查——2026-12-07 batch 34 停摆 16 小时无人发现的根子就是静默拒单。
enum HomeDecision {
    Offer(u64),
    Withheld(&'static str, Value),
}

fn withheld(reason:&'static str, detail:Value)->Result<Option<HomeDecision>> {
    Ok(Some(HomeDecision::Withheld(reason, detail)))
}

// 连续技术死亡（page_technical）退避计数：最新批次必须是技术死亡，
// 再从档案尾部向前数连续同型死亡的批次数。中途任何一批以正常读取收口
// 或访问停点结束，连击即断。
fn technical_streak(c:&Connection,day:&str,run:i64,current:&Value)->Result<u32>{
    if current["end_scope"].as_str()!=Some("page_technical") {
        return Ok(0);
    }
    let mut streak=1u32;
    let mut q=c.prepare("SELECT json_extract(receipt,'$.end_scope') FROM growth_chrome_home_history
        WHERE day=?1 AND task_run=?2 ORDER BY batch DESC LIMIT 32")?;
    let rows=q.query_map(params![day,run],|r|r.get::<_,Option<String>>(0))?;
    for row in rows {
        if row?.as_deref()==Some("page_technical") { streak+=1; } else { break; }
    }
    Ok(streak)
}

fn growth_table_exists(c:&Connection,table:&str)->Result<bool>{
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],|r|r.get(0))?)
}

fn rfc3339(value:Option<&str>)->Option<DateTime<FixedOffset>>{
    value.and_then(|s|DateTime::parse_from_rfc3339(s).ok())
}

fn publish_lane_hold(c:&Connection,now:DateTime<FixedOffset>,before_seconds:i64,after_seconds:i64)->Result<Option<Value>>{
    if !growth_table_exists(c,"browser_extension_jobs")?{return Ok(None)}
    let recent=now-Duration::hours(2);
    let mut q=c.prepare("SELECT id,state,due_at,deadline,claimed_at,intent_at,json_extract(receipt,'$.published_at')
        FROM browser_extension_jobs
        WHERE purpose='publish' AND (state IN ('queued','preparing','unknown') OR state='confirmed')
        ORDER BY id DESC LIMIT 30")?;
    let rows=q.query_map([],|r|Ok((
        r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,
        r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?,r.get::<_,Option<String>>(5)?,
        r.get::<_,Option<String>>(6)?)))?;
    for row in rows{
        let (id,state,due,deadline,claimed,intent,published)=row?;
        let detail=||json!({"lane":"x_short_publish","job_id":id,"state":state,
            "due_at":due,"deadline":deadline,"claimed_at":claimed,"intent_at":intent});
        if state=="queued"{
            if rfc3339(due.as_deref()).is_some_and(|at|at<=now+Duration::seconds(before_seconds.max(0))){
                return Ok(Some(detail()));
            }
            continue;
        }
        if matches!(state.as_str(),"preparing"|"unknown")
            && rfc3339(deadline.as_deref()).is_none_or(|deadline|deadline>now){
            return Ok(Some(detail()));
        }
        if state=="confirmed"{
            let completed=rfc3339(published.as_deref()).or_else(||rfc3339(intent.as_deref()));
            if completed.is_some_and(|done|done<recent){continue;}
            if let Some(done)=completed{
                let until=done+Duration::seconds(after_seconds.max(0));
                if until>now{
                    let mut out=detail();
                    out["published_at"]=json!(published);
                    out["hold_until"]=json!(until.to_rfc3339());
                    return Ok(Some(out));
                }
            }
        }
    }
    Ok(None)
}

fn x_thread_lane_hold(c:&Connection,now:DateTime<FixedOffset>)->Result<Option<Value>>{
    if !growth_table_exists(c,"browser_extension_runtime")?{return Ok(None)}
    let row:Option<(String,Option<String>)>=c.query_row(
        "SELECT last_seen_at,diagnostics FROM browser_extension_runtime
         WHERE engine='chrome' ORDER BY last_seen_at DESC,rowid DESC LIMIT 1",[],|r|Ok((r.get(0)?,r.get(1)?)))
        .optional()?;
    let Some((seen,Some(raw)))=row else{return Ok(None)};
    let Some(seen_at)=rfc3339(Some(&seen)) else{return Ok(None)};
    if now.signed_duration_since(seen_at)>Duration::seconds(crate::extension_jobs::WORKER_HEARTBEAT_FRESHNESS_SECONDS){
        return Ok(None);
    }
    let Ok(diagnostics)=serde_json::from_str::<Value>(&raw) else{return Ok(None)};
    let active=&diagnostics["x_thread_transport"]["active"];
    if !active.is_object(){return Ok(None)}
    Ok(Some(json!({"lane":"x_thread","release_id":active["release_id"],"task":active["task"],
        "index":active["index"],"state":active["state"],"active_at":active["at"],"worker_seen_at":seen})))
}

fn managed_lane_hold(c:&Connection,now:DateTime<FixedOffset>,before_seconds:i64,after_seconds:i64)->Result<Option<(&'static str,Value)>>{
    if let Some(hold)=publish_lane_hold(c,now,before_seconds,after_seconds)?{
        return Ok(Some(("publish_lane_active",hold)));
    }
    if let Some(hold)=x_thread_lane_hold(c,now)?{
        return Ok(Some(("x_thread_lane_active",hold)));
    }
    Ok(None)
}

fn thread_api_scan_error_hold(c:&Connection,day:&str,run:i64,now:DateTime<FixedOffset>,
    cooldown_seconds:i64)->Result<Option<Value>>{
    let mut q=c.prepare("SELECT phase,json_extract(receipt,'$.reason'),json_extract(receipt,'$.finished_at'),
        json_type(receipt,'$.reply_diagnostic.api_scan')
        FROM growth_chrome_samples WHERE day=?1 AND task_run=?2 ORDER BY id DESC LIMIT 12")?;
    let rows=q.query_map(params![day,run],|r|Ok((
        r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,
        r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?)))?;
    let mut streak=0u32;
    let mut latest:Option<DateTime<FixedOffset>>=None;
    for row in rows{
        let (phase,reason,finished,api_scan)=row?;
        if phase=="stopped"&&reason.as_deref()==Some("browser_tab_error")&&api_scan.as_deref()==Some("object"){
            streak+=1;
            if latest.is_none(){
                latest=finished.as_deref().and_then(|s|DateTime::parse_from_rfc3339(s).ok());
            }
        }else{break}
    }
    if streak<3{return Ok(None)}
    let cooldown=Duration::seconds(cooldown_seconds.max(60));
    let last=latest.unwrap_or(now);
    let retry_after=last+cooldown;
    if retry_after<=now{return Ok(None)}
    Ok(Some(json!({"streak":streak,"last_failure_at":last.to_rfc3339(),
        "retry_after":retry_after.to_rfc3339(),"cooldown_seconds":cooldown.num_seconds()})))
}

fn next_downstream_busy(c: &Connection, day: &str) -> Result<bool> {
    Ok(c.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM growth_chrome_samples WHERE day=?1 AND phase IN ('authorized','thread_pending','profiles_pending')
            UNION ALL SELECT 1 FROM relationship_follow_queue WHERE day=?1 AND state IN ('queued','leased'))",
        [day], |r| r.get(0),
    )?)
}

fn next_home_batch(c:&Connection,app:&App,day:&str,run:i64,home:Option<&HomeRow>,
    enabled:bool,now:DateTime<FixedOffset>)->Result<Option<HomeDecision>>{
    // 12-23 站长裁定提速：解除与关注 pacing 的耦合（原 runner_paused 等待）。
    let Some((phase,lease,_,_,receipt))=home else {
        if let Err(e)=home_preflight(c,app,day,run,now) {
            return withheld("preflight", json!({"detail":e.to_string()}));
        }
        return Ok(Some(HomeDecision::Offer(1)));
    };
    if !enabled {
        return withheld("refill_disabled", json!({"home_refill":false}));
    }
    if let Err(e)=home_preflight(c,app,day,run,now) {
        return withheld("preflight", json!({"detail":e.to_string()}));
    }
    let technical_stop=phase=="stopped"&&stopped_home_can_continue(receipt);
    let abandoned=phase=="stopped"&&lease.is_none()&&abandoned_home_can_continue(receipt);
    let stop_cleared=phase=="access_stop"&&cleared_home_stop(c,day,run,receipt)?.is_some();
    // 显式重置（2b）：操作员确认卡死后退休的批次构成续批前提，
    // 与技术死亡/弃批同等可续，但重置事实留在收据 reset_* 字段可审计。
    let operator_reset=phase=="stopped"&&receipt["reason"].as_str()==Some("operator_reset");
    if phase!="completed"&&!technical_stop&&!abandoned&&!stop_cleared&&!operator_reset {
        return withheld("phase_blocked", json!({"phase":phase,
            "reason":receipt["reason"].clone(),"end_scope":receipt["end_scope"].clone(),
            "batch":home_batch(receipt)}));
    }
    let busy=next_downstream_busy(c,day)?;
    if busy {
        return withheld("downstream_busy", json!({"batch":home_batch(receipt)}));
    }
    let (_,follow_settings)=crate::task_parameters::follow(c)?;
    if let Some((reason,hold))=managed_lane_hold(c,now,
        follow_settings.publish_hold_before_seconds,follow_settings.publish_hold_after_seconds)? {
        return withheld(reason,hold);
    }
    let Some(home_finished)=receipt["finished_at"].as_str() else {
        return withheld("malformed_receipt", json!({"missing":"finished_at","batch":home_batch(receipt)}));
    };
    // UNION + 外层按 julianday 排序会强制 TEMP B-TREE。各来源先经受索引的只读
    // 查询取出，再在 Rust 侧比较同一绝对时刻；不改变时间优先级或时区语义。
    let mut last: Option<DateTime<FixedOffset>> = DateTime::parse_from_rfc3339(home_finished).ok();
    let mut q = c.prepare(
        "SELECT json_extract(receipt,'$.finished_at') FROM growth_chrome_samples
         WHERE day=?1 AND task_run=?2",
    )?;
    let samples = q.query_map(params![day, run], |r| r.get::<_, Option<String>>(0))?;
    for stamp in samples {
        if let Some(at) = stamp?.as_deref().and_then(|s| DateTime::parse_from_rfc3339(s).ok()) {
            if last.as_ref().is_none_or(|current| at > *current) { last = Some(at); }
        }
    }
    drop(q);
    let mut q = c.prepare("SELECT finished_at FROM relationship_follow_queue WHERE day=?1")?;
    let follow = q.query_map([day], |r| r.get::<_, Option<String>>(0))?;
    for stamp in follow {
        if let Some(at) = stamp?.as_deref().and_then(|s| DateTime::parse_from_rfc3339(s).ok()) {
            if last.as_ref().is_none_or(|current| at > *current) { last = Some(at); }
        }
    }
    let last = last.context("增长派单缺可比较的最近完成时刻")?;
    let gained_candidate:bool=c.query_row("SELECT EXISTS(
        SELECT 1 FROM relationship_follow_queue q JOIN relationship_follow_auto a ON a.task=q.task
        WHERE q.day=?1 AND julianday(q.authorized_at)>=julianday(?2))",
        params![day,receipt["started_at"].as_str().context("上批首页缺开始时间")?],|r|r.get(0))?;
    // The 55–90s range belongs to the retired empty hunt, not to writes.
    // Old receipts are left untouched and use the upper end on this first transition.
    let base_seconds=if gained_candidate&&!technical_stop {24}else{receipt["empty_discovery_wait_seconds"].as_i64()
        .filter(|n|crate::task_parameters::Follow::valid_recorded_wait(*n))
        .unwrap_or(crate::task_parameters::Follow::default().empty_discovery_max_seconds)};
    // A repeated lost reader must not become a rapid loop opening windows.
    let base_seconds=if abandoned&&receipt["recovered_abandoned_batch"].as_u64().is_some(){
        base_seconds.max(600)
    }else{base_seconds};
    // 软刹车（CEO msg_6eac2f3289c3 拍板）：连续技术死亡按 2^(N-1) 倍拉长间隔、
    // technical_retry_max_seconds 封顶——冷却降速不硬撞。间隔写回收据留痕，
    // 历史收据里的既有值不受影响。
    let mut seconds=base_seconds;
    let mut streak=0u32;
    if technical_stop {
        streak=technical_streak(c,day,run,receipt)?;
        // 封顶覆盖所有技术失败，包括首次（CTO 验收退回修正）：
        // 首次失败受限于 cap，否则 cap<base 时第二次反而比第一次等得短。
        let cap=follow_settings.technical_retry_max_seconds.max(60);
        if streak>1 {
            seconds=seconds.saturating_mul(1i64.checked_shl(streak.min(20)-1).unwrap_or(1<<19));
        }
        seconds=seconds.min(cap);
    }
    let next_at=last+Duration::seconds(seconds);
    if now<next_at&&!operator_reset {
        return withheld("retry_wait", json!({"wait_seconds":seconds,"base_seconds":base_seconds,
            "technical_streak":streak,"next_batch_at":next_at.to_rfc3339(),"batch":home_batch(receipt)}));
    }
    Ok(Some(HomeDecision::Offer(home_batch(receipt)+1)))
}

// 每次派单评估后持久瞭望台行。同一原因持续时只刷新 evaluated_at（10 分钟
// 粒度），原因变化立即换行——可查性优先，写放大受控。
fn record_home_dispatch(c:&Connection,day:&str,run:i64,decision:&HomeDecision,
    now:DateTime<FixedOffset>)->Result<()>{
    let (outcome,reason,detail)=match decision {
        HomeDecision::Offer(batch)=>("offer","",json!({"batch":batch})),
        HomeDecision::Withheld(reason,detail)=>("withheld",*reason,detail.clone()),
    };
    let next_eval=detail["next_batch_at"].as_str().map(str::to_string);
    let previous:Option<(String,String,String)>=c.query_row(
        "SELECT outcome,reason,detail FROM growth_home_dispatch WHERE day=?1 AND task_run=?2",
        params![day,run],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    let stale=previous.as_ref().is_some_and(|(o,r,d)|{
        *o==outcome && r==reason && d==&detail.to_string()
    });
    if stale {
        // 同因持续：10 分钟粒度刷新评估时间，避免每 30 秒轮询都写库。
        c.execute("UPDATE growth_home_dispatch SET evaluated_at=?3
            WHERE day=?1 AND task_run=?2 AND evaluated_at<?4",
            params![day,run,now.to_rfc3339(),(now-Duration::minutes(10)).to_rfc3339()])?;
        return Ok(());
    }
    c.execute("INSERT INTO growth_home_dispatch VALUES(?1,?2,?3,?4,?5,?6,?7)
        ON CONFLICT(day,task_run) DO UPDATE SET outcome=?3,reason=?4,detail=?5,next_eval_at=?6,evaluated_at=?7",
        params![day,run,outcome,reason,detail.to_string(),next_eval,now.to_rfc3339()])?;
    Ok(())
}

fn source_used(c: &Connection, post: &str) -> rusqlite::Result<bool> {
    c.query_row("SELECT EXISTS(SELECT 1 FROM growth_browser_threads WHERE post_id=?1
        UNION SELECT 1 FROM growth_chrome_samples WHERE source_id=?1
        UNION SELECT 1 FROM growth_browser_observations WHERE json_extract(body,'$.thread') LIKE '%/status/'||?1
        UNION SELECT 1 FROM relationship_rounds WHERE json_extract(body,'$.growth_evidence.thread') LIKE '%/status/'||?1)",
        [post],|r|r.get(0))
}

// HomeTimeline B shadow 测产处理（CTO msg_ad51133263e2 决议一）。
// 输入形状：{"batches":[{op,status,bytes,entries,candidates:[{url,text}],...}],
//           "template":{op,url,observed_at}|null}（扩展 drain 已对钩缺席/空缓冲
// 返回 null 不上报；形状/容量异常的 drain 整体跳过并计 shadow_malformed_drain）。
// 候选过滤与入池路径完全复用 DOM roots 同套（matches_topic+source_used+2000 字
// +ymtuanlive 自帖排除）——决议一要的产出率测的正是同一条生产路径下的真实通过
// 率。入池 authorizer='shadow-hydration'、approval_reference='passive_hydration_only'，
// 与 DOM 路径（'工作台关注班'/'原班首页自动发现'）可分解对账。
// 扫描时即时入库是刻意决策（决议一提前升级触发需要实时产出率，terminal 才入池
// 会把测量延迟绑在批次寿命上）；批次 technical 死亡的 shadow 行是真实观察数据，
// 不因批次失败作伪。
fn process_home_shadow(c: &Connection, day: &str, run: i64, version: i64, batch: u64,
    parameter_version: i64, viewport: u64, shadow: &Value, policy: &crate::growth_policy::GrowthPolicy,
    now: DateTime<FixedOffset>) -> Result<bool> {
    let batches = shadow["batches"].as_array().cloned().unwrap_or_default();
    if batches.is_empty() || batches.len() > 30 { return Ok(false) }
    let mut hydration_batches = 0u64;
    let mut entries_total = 0u64;
    let mut post_entries = 0u64;
    let mut promoted_skipped = 0u64;
    let mut malformed_skipped = 0u64;
    let mut duplicate_skipped = 0u64;
    let mut candidate_count = 0u64;
    let mut inserted = 0u64;
    let mut filtered_topic = 0u64;
    let mut filtered_used = 0u64;
    let mut filtered_self = 0u64;
    let mut filtered_empty = 0u64;
    let mut source_ids: Vec<i64> = Vec::new();
    let mut detail: Vec<Value> = Vec::new();
    let mut drain_seen = BTreeSet::new();
    let mut candidate_total = 0u64;
    let sample_receipt=json!({"parameter_version":parameter_version}).to_string();
    for batch in batches.iter() {
        if !batch.is_object() { return Ok(false) }
        hydration_batches += 1;
        entries_total += batch["entries"].as_u64().unwrap_or(0);
        post_entries += batch["post_entries"].as_u64().unwrap_or(0);
        promoted_skipped += batch["promoted"].as_u64().unwrap_or(0);
        malformed_skipped += batch["malformed"].as_u64().unwrap_or(0);
        duplicate_skipped += batch["duplicates"].as_u64().unwrap_or(0);
        let candidates = batch["candidates"].as_array().cloned().unwrap_or_default();
        if candidates.len() > 80 { return Ok(false) }
        let mut entry_detail = json!({
            "op": batch["op"], "status": batch["status"], "bytes": batch["bytes"],
            "entries": batch["entries"], "post_entries": batch["post_entries"],
            "promoted": batch["promoted"], "malformed": batch["malformed"],
            "duplicates": batch["duplicates"],
        });
        // CTO 签发硬条件 2（msg_1330bd3008fa）：parse_failed 骨架在 batches_detail
        // 留痕，不加列；畸形计数沿用 batch["malformed"]=1 落 malformed_skipped。
        if batch["parse_failed"].as_bool().unwrap_or(false) {
            entry_detail["parse_failed"] = json!(true);
        }
        detail.push(entry_detail);
        for candidate in candidates.iter().take(500usize.saturating_sub(candidate_total as usize)) {
            candidate_total += 1;
            let (Some(url), Some(text)) = (candidate["url"].as_str(), candidate["text"].as_str()) else {
                malformed_skipped += 1;
                continue;
            };
            let Some((url, post)) = source_url(url) else {
                malformed_skipped += 1;
                continue;
            };
            if !drain_seen.insert(post.clone()) { duplicate_skipped += 1; continue; }
            candidate_count += 1;
            let body = text.trim();
            if url.starts_with("https://x.com/ymtuanlive/") { filtered_self += 1; continue; }
            if body.is_empty() || body.chars().count() > 2000 { filtered_empty += 1; continue; }
            if source_used(c, &post)? { filtered_used += 1; continue; }
            if !policy.matches_topic(body) { filtered_topic += 1; continue; }
            inserted += c.execute("INSERT INTO growth_chrome_samples(day,task_run,policy_version,source_id,source_url,
                authorizer,approval_reference,authorized_at,phase,receipt) VALUES(?1,?2,?3,?4,?5,'shadow-hydration','passive_hydration_only',?6,'authorized',?7)",
                params![day,run,version,post,url,now.to_rfc3339(),sample_receipt.as_str()])? as u64;
            source_ids.push(c.last_insert_rowid());
        }
    }
    let template_url = shadow["template"]["url"].as_str().unwrap_or("");
    if !template_url.is_empty() {
        detail.push(json!({"template": template_url.chars().take(4000).collect::<String>(),
            "template_op": shadow["template"]["op"], "template_observed_at": shadow["template"]["observed_at"]}));
    }
    c.execute("INSERT INTO growth_chrome_home_shadow(day,task_run,batch,viewport,termination_reason,
        hydration_batches,entries_total,post_entries,promoted_skipped,malformed_skipped,duplicate_skipped,
        candidates,inserted,filtered_topic,filtered_used,filtered_self,filtered_empty,batches_detail,source_ids,collected_at)
        VALUES(?1,?2,?3,?4,'passive_hydration_only',?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)",
        params![day,run,batch as i64,viewport as i64,hydration_batches as i64,entries_total as i64,
            post_entries as i64,promoted_skipped as i64,malformed_skipped as i64,duplicate_skipped as i64,
            candidate_count as i64,inserted as i64,filtered_topic as i64,filtered_used as i64,
            filtered_self as i64,filtered_empty as i64,serde_json::to_string(&detail)?,
            serde_json::to_string(&source_ids)?,now.to_rfc3339()])?;
    Ok(true)
}

fn home_preflight(c: &Connection, app: &App, day: &str, run: i64, now: DateTime<FixedOffset>) -> Result<()> {
    active(c,day,run)?;
    let snap = crate::browser_routing::browser_snapshot(c,"x-follow")?;
    ensure!(!app.growth_observer && snap["engine"]=="chrome" && snap["managed_by"]=="yangmao-ops",
        "本班未交给工作台选定的受管 Chrome 自动读首页");
    require_previous_consumed(c,app,day,now,None)?;
    Ok(())
}

fn home_check(c: &Connection, app: &App, day: &str, run: i64, now: DateTime<FixedOffset>) -> Result<Option<String>> {
    if day!=now.date_naive().to_string() || round(c,day)?.map(|r|r.0)!=Some(run) {
        return Ok(Some("round_closed".into()));
    }
    if app.growth_observer || crate::browser_routing::browser_snapshot(c,"x-follow")?["engine"]!="chrome" {
        return Ok(Some("browser_changed".into()));
    }
    Ok(guard(c)?.and_then(|v|v["status"].as_str().map(str::to_owned)))
}

fn growth_stop_network(raw:&Value, reason:&str, now:DateTime<FixedOffset>)->Value{
    let expected=match reason {
        "rate_limit"|"subrequest_limited"|"rate_limit_unconfirmed"=>429,
        "forbidden"=>403,"login"=>401,_=>return Value::Null,
    };
    if raw["http_status"].as_u64()!=Some(expected){return Value::Null;}
    let net=&raw["network"];
    let Some(kind)=net["request_type"].as_str().filter(|v|matches!(*v,"document"|"page_api")) else {
        return Value::Null;
    };
    let Some(at)=net["observed_at"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
        .filter(|at|*at<=now+Duration::seconds(5)) else {return Value::Null;};
    let bound=|key:&str|match net[key]["state"].as_str(){
        Some("not_seen")=>json!({"state":"not_seen"}),
        Some("unconfirmed")=>json!({"state":"unconfirmed"}),
        Some("observed")=>match net[key]["time"].as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok())
            .filter(|t|*t>=at&&*t<=at+Duration::days(30)){
                Some(time)=>json!({"state":"observed","time":time.to_rfc3339()}),
                None=>json!({"state":"unconfirmed"}),
            },
        _=>json!({"state":"not_collected"}),
    };
    json!({"http_status":expected,"network":{"observed_at":at.to_rfc3339(),"request_type":kind,
        "retry_after":bound("retry_after"),"reset":bound("reset")}})
}

fn identity_proof_evidence(raw:&Value)->Option<Value>{
    let proof=&raw["identity_proof"];
    if !proof.is_object(){return None;}
    let verdict=proof["verdict"].as_str()?;
    if !matches!(verdict,"confirmed"|"wrong"|"uncertain"|"unconfirmed"){return None;}
    let mut copy=proof.clone();
    if serde_json::to_string(&copy).map(|s|s.len()>16000).unwrap_or(true) {
        let items=proof["evidence"].as_array();
        let evidence=items.map(|rows|rows.iter().take(12).collect::<Vec<_>>());
        copy=json!({"verdict":verdict,"exact_url":proof["exact_url"],"dialogs":proof["dialogs"],
            "hits":proof["hits"],"contradictions":proof["contradictions"],
            "wrong_handle":proof["wrong_handle"],"account":proof["account"],"url":proof["url"],
            "evidence":evidence,"evidence_total":items.map_or(0,Vec::len),
            "evidence_truncated":items.is_some_and(|rows|rows.len()>12),"truncated":true});
        if serde_json::to_string(&copy).map(|s|s.len()>16000).unwrap_or(true) {
            copy["evidence"]=json!([]);
            copy["evidence_truncated"]=json!(true);
        }
    }
    Some(copy)
}

fn active_x_follow_stop_id(c:&Connection,reason:&str)->Result<Option<i64>>{
    Ok(c.query_row("SELECT s.number FROM firefox_effective_stops s
        WHERE s.account=?1 AND s.scope='x-follow' AND s.task=0 AND s.reason=?2
        AND s.cleared_at IS NULL
        AND NOT (s.reason='rate_limit' AND s.not_before IS NOT NULL
            AND julianday(s.not_before)<=julianday('now'))
        ORDER BY s.number DESC LIMIT 1",
        params![crate::relationship::ACCOUNT,reason],|r|r.get(0)).optional()?)
}

fn growth_access_record(raw:&Value,reason:&str,access_stop:bool,now:DateTime<FixedOffset>)->Value{
    let mut record=growth_stop_network(raw,reason,now);
    if access_stop {
        if record.is_null() {
            record=json!({"network":{"observed_at":now.to_rfc3339()}});
        }
        if let Some(surface)=raw["surface"].as_str().filter(|s|matches!(*s,"home"|"thread"|"profile")) {
            record["surface"]=json!(surface);
        }
    }
    if let Some(proof)=identity_proof_evidence(raw) {
        record["identity_proof"]=proof;
    }
    record
}

fn visible_stop_notice(raw:&Value)->Option<&str>{
    raw["visible_notice"].as_str().map(str::trim).filter(|s|!s.is_empty()&&s.chars().count()<=160)
}

fn stop_scope<'a>(reason:&'a str,raw:&Value,now:DateTime<FixedOffset>)->&'a str{
    if reason!="rate_limit" || visible_stop_notice(raw).is_some(){return reason;}
    let evidence=growth_stop_network(raw,reason,now);
    match evidence["network"]["request_type"].as_str(){
        Some("document")=>reason,
        Some("page_api")=>"subrequest_limited",
        _=>"rate_limit_unconfirmed",
    }
}

fn scoped_request_issues(issues:&[Value],legacy:&Value,surface:&str,now:DateTime<FixedOffset>)->Vec<Value>{
    let mut result=Vec::new();
    let mut push=|raw:&Value,fallback:&str,from_old_stop:bool|{
        let evidence=growth_stop_network(raw,"rate_limit",now);
        if evidence["network"]["request_type"]!="page_api"{return;}
        let observed_surface=raw["surface"].as_str()
            .filter(|s|!from_old_stop&&matches!(*s,"home"|"thread"|"profile")).unwrap_or(fallback);
        let operation=raw["operation"].as_str().filter(|s|!s.is_empty()&&s.len()<=64
            &&s.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'));
        let relation=raw["relationship_to_read"].as_str()
            .filter(|v|!from_old_stop&&operation.is_some()&&matches!(*v,"current_surface"|"other_surface"|"other_feed"))
            .unwrap_or("unknown");
        let mut entry=json!({"scope":"subrequest","surface":observed_surface,"operation":operation,
            "relationship_to_read":relation,"http_status":429,"network":evidence["network"]});
        if relation=="unknown"&&home_badge_count_issue(&entry) {
            entry["relationship_to_read"]="other_surface".into();
        }
        if !result.contains(&entry){result.push(entry);}
    };
    for issue in issues.iter().take(12){push(issue,surface,false);}
    push(legacy,surface,true);
    result
}

fn home_terminal(c: &Connection, day: &str, run: i64, version: i64, mut receipt: Value,
    reason: &str, now: DateTime<FixedOffset>, raw: &Value, request_issues:&[Value]) -> Result<Value> {
    let mut reason=stop_scope(reason,raw,now).to_string();
    if reason=="account_stop" {
        if let Some(guard_reason)=account_guard(c,"x-follow")?
            .and_then(|g|g["stop"]["reason"].as_str().map(str::to_owned))
            .filter(|r|home_end_scope(r).is_some()) {
            reason=guard_reason;
        }
    }
    let reason=reason.as_str();
    let remote=matches!(reason,"login"|"challenge"|"forbidden"|"rate_limit");
    let no_viewport_read=receipt["viewports"].as_u64().is_none_or(|n|n==0);
    let access_stop=remote||matches!(reason,"wrong_account"|"rate_limit_unconfirmed"|"account_stop")
        ||(reason=="subrequest_limited"&&no_viewport_read);
    let network=growth_access_record(raw,reason,access_stop,now);
    if access_stop {
        if active_x_follow_stop_id(c,reason)?.is_none() {
            crate::browser_work::record_observed_stop(c,crate::relationship::ACCOUNT,0,reason,"x-follow",
                "x_growth_home","Chrome 增长首页",&network)?;
        }
        receipt["stop_id"]=active_x_follow_stop_id(c,reason)?.into();
    }
    if !network.is_null(){receipt["stop_evidence"]=network;}
    if let Some(proof)=identity_proof_evidence(raw){receipt["identity_proof"]=proof;}
    if let Some(notice)=visible_stop_notice(raw){receipt["visible_stop_notice"]=json!(notice);}
    let issues=scoped_request_issues(request_issues,raw,"home",now);
    if !issues.is_empty(){receipt["request_issues"]=json!(issues);}
    let captured=matches!(reason,"root_limit"|"viewport_limit"|"feed_end"|"observation_window_elapsed")
        || (reason=="subrequest_limited"&&receipt["viewports"].as_u64().is_some_and(|n|n>0));
    let mut queued=0;
    let mut source_ids=Vec::new();
    if captured {
        let sample_receipt=json!({"parameter_version":receipt["parameter_version"].clone()}).to_string();
        for url in receipt["roots"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            let (url,post)=source_url(url).context("首页原帖标识无效")?;
            if source_used(c,&post)?{continue;}
            queued+=c.execute("INSERT INTO growth_chrome_samples(day,task_run,policy_version,source_id,source_url,
                authorizer,approval_reference,authorized_at,phase,receipt) VALUES(?1,?2,?3,?4,?5,'工作台关注班','原班首页自动发现',?6,'authorized',?7)",
                params![day,run,version,post,url,now.to_rfc3339(),sample_receipt.as_str()])?;
            source_ids.push(c.last_insert_rowid());
        }
    }
    if receipt["parameter_version"].is_i64() {
        receipt["source_ids"]=json!(source_ids);
        receipt["consumed_source_ids"]=json!([]);
    }
    let phase=if access_stop {"access_stop"}
        else if captured {"completed"}
        else {"stopped"};
    receipt["status"]=json!(phase);
    receipt["reason"]=json!(reason);
    receipt["end_scope"]=json!(home_end_scope(reason));
    receipt["queued_sources"]=json!(queued);
    receipt["finished_at"]=json!(now.to_rfc3339());
    // 连续技术死亡告警：本批的技术连击数与档案合并计数（终态行尚未入档）。
    let scope=home_end_scope(reason);
    let streak=technical_streak(c,day,run,&receipt)?;
    growth_home_alert_transition(c,day,run,scope,streak,reason,phase,home_batch(&receipt),now)?;
    if phase=="completed" || phase=="stopped"&&(stopped_home_can_continue(&receipt)||abandoned_home_can_continue(&receipt)) {
        // Batches claimed before this release retain the historical default.
        let settings:crate::task_parameters::Follow=receipt.get("parameters").cloned()
            .map(serde_json::from_value).transpose()?.unwrap_or_default();
        let min=settings.empty_discovery_min_seconds;
        let width=settings.empty_discovery_max_seconds-min+1;
        let seconds:i64=c.query_row("SELECT ?1 + ((random() % ?2) + ?2) % ?2",
            params![min,width],|r|r.get(0))?;
        receipt["empty_discovery_wait_seconds"]=json!(seconds);
        receipt["empty_discovery_parameter_version"]=json!(receipt["parameter_version"].as_i64().unwrap_or(0));
    }
    let shadow_batch=home_batch(&receipt);
    if let Ok((entries,candidates,inserted,malformed))=c.query_row(
        "SELECT COALESCE(SUM(entries_total),0),COALESCE(SUM(candidates),0),COALESCE(SUM(inserted),0),COALESCE(SUM(malformed_skipped),0)
         FROM growth_chrome_home_shadow WHERE day=?1 AND task_run=?2 AND batch=?3",
        params![day,run,shadow_batch as i64],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?))) {
        receipt["shadow"]=json!({"batch":shadow_batch,"entries_total":entries,"candidates":candidates,
            "inserted":inserted,"malformed_skipped":malformed,
            "note":"seen 字段是 DOM 滚动时代遗留口径,恒为空数组不代表断供;真实供给以本 shadow 段为准"});
    }
    c.execute("UPDATE growth_chrome_home SET phase=?3,lease=NULL,receipt=?4 WHERE day=?1 AND task_run=?2",
        params![day,run,phase,receipt.to_string()])?;
    Ok(receipt)
}

fn active(c: &Connection, day: &str, run: i64) -> Result<()> {
    ensure!(
        round(c, day)?.map(|r| r.0) == Some(run),
        "当前业务日关注尚未启动，或该车道已关闭"
    );
    if let Some(stop) = guard(c)? {
        anyhow::bail!(
            "关注采样暂停：{}",
            stop["status"].as_str().unwrap_or("unavailable")
        );
    }
    Ok(())
}

// 12-23 站长裁定提速：去掉 preflight 三道等待（原「入账」「接续时间 24s」「前批关注清空」），
// 仅保留原件存在但不可读的完整性检查。
fn require_previous_consumed(
    _c: &Connection,
    app: &App,
    _day: &str,
    _now: DateTime<FixedOffset>,
    _next_source: Option<i64>,
) -> Result<()> {
    let input = crate::relationship_parity::load_dispatch_capture(&app.reader.join(".scratch"));
    if let Some((_sha, raw)) = input.record() {
        let _v: Value = serde_json::from_str(raw).context("当前增长原件不可读，先核对再采样")?;
    } else {
        ensure!(
            !app.reader
                .join(".scratch/workbench-growth-capture.json")
                .try_exists()?,
            "增长原件已存在但不可读，先保留原件核对"
        );
    }
    Ok(())
}

struct Job {
    run: i64,
    version: i64,
    url: String,
    phase: String,
    lease: Option<String>,
    thread: Option<String>,
    parameter_version: i64,
}
fn get(c: &Connection, day: &str, id: i64) -> Result<Job> {
    c.query_row("SELECT task_run,policy_version,source_url,phase,lease,thread,
        COALESCE(json_extract(receipt,'$.parameter_version'),0) FROM growth_chrome_samples WHERE day=?1 AND id=?2",
        params![day,id],|r|Ok(Job{run:r.get(0)?,version:r.get(1)?,url:r.get(2)?,phase:r.get(3)?,lease:r.get(4)?,
            thread:r.get(5)?,parameter_version:r.get(6)?}))
        .optional()?.context("没有由原岗放行的本单采样")
}

// 原查询 `ORDER BY phase='authorized',id` 会把三档 phase 扫完后做 TEMP B-TREE。
// 改为三次各自走 `(day,phase,id)` 索引、天然按 id 有序的单档查询，再由 Rust
// 按原优先级取一条：authorized 优先，其余两档取最小 id。
fn pending_sample(c: &Connection, day: &str) -> Result<Option<(i64, String, i64)>> {
    let mut best: Option<(i64, String, i64)> = None;
    for phase in ["authorized", "profiles_pending", "thread_pending"] {
        let row: Option<(i64, String, i64)> = c.query_row(
            "SELECT id,phase,task_run FROM growth_chrome_samples
             WHERE day=?1 AND phase=?2 ORDER BY id LIMIT 1",
            params![day, phase],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).optional()?;
        if let Some(row) = row {
            if phase == "authorized" { return Ok(Some(row)); }
            if best.as_ref().is_none_or(|current| row.0 < current.0) { best = Some(row); }
        }
    }
    Ok(best)
}

const PROFILE_CHECK_TTL: std::time::Duration = std::time::Duration::from_secs(45 * 60);

fn profile_check_cache() -> std::sync::MutexGuard<'static, std::collections::HashMap<String, (i64, std::time::Instant)>> {
    use std::sync::{Mutex,OnceLock};
    static CACHE:OnceLock<Mutex<std::collections::HashMap<String,(i64,std::time::Instant)>>> = OnceLock::new();
    let mut cache=CACHE.get_or_init(Default::default).lock().unwrap_or_else(|e|e.into_inner());
    cache.retain(|_,(_,checked)|checked.elapsed()<PROFILE_CHECK_TTL);
    cache
}

fn as_authors(
    c: &Connection,
    app: &App,
    topic: &str,
    replies: &[Value],
    version: i64,
    now: DateTime<FixedOffset>,
) -> Result<(Vec<String>, BTreeSet<String>)> {
    let policy = crate::growth_policy::at_version(c, version)?;
    let mut skip =
        crate::relationship_parity::legacy_skip(&app.reader.join(".scratch"), &Value::Null, now)?;
    let mut ids = c.prepare(
        "SELECT target FROM relationship_cases WHERE account=?1 AND intent='follow_candidate'",
    )?;
    for row in ids.query_map([crate::relationship::ACCOUNT], |r| r.get::<_, String>(0))? {
        skip.insert(row?);
    }
    skip.extend(profile_check_cache().keys().cloned());
    let mut seen = BTreeSet::new();
    let authors = replies
        .iter()
        .filter_map(|r| {
            let (url, _) = source_url(r["url"].as_str()?)?;
            let author = url.strip_prefix("https://x.com/")?.split_once('/')?.0;
            let body = r["text"].as_str()?;
            (policy.eligible_reply(topic, author, r["verified"] == true, body)
                && !skip.contains(author)
                && seen.insert(author.to_owned()))
            .then(|| author.to_owned())
        })
        .take(3)
        .collect();
    Ok((authors, skip))
}

fn thread_observation<'a>(job: &Job, thread: &'a Value) -> Result<(&'a str, Vec<Value>)> {
    ensure!(
        thread["account"] == crate::relationship::ACCOUNT
            && thread["sort"] == "latest_confirmed"
            && thread["url"] == job.url,
        "缺同账号、精确原帖或可见的最新排序证据"
    );
    let topic=thread["text"].as_str().filter(|s| !s.is_empty()&&s.chars().count()<=2000)
        .context("缺原帖正文")?;
    let raw=thread["replies"].as_array().context("缺当前可见回复")?;
    ensure!(raw.len()<=60,"来源回复超出原可见范围");
    let mut seen=BTreeSet::new();
    let replies=raw.iter().map(|row| -> Result<Value> {
        let (url,id)=source_url(row["url"].as_str().unwrap_or_default()).context("回复缺永久链接")?;
        ensure!(url!=job.url&&seen.insert(id),"回复重复或等于原帖");
        let text=row["text"].as_str().filter(|s|!s.is_empty()&&s.chars().count()<=2000)
            .context("缺回复文本")?;
        let verified=row["verified"].as_bool().context("缺认证观察结果")?;
        Ok(json!({"url":url,"text":text,"verified":verified}))
    }).collect::<Result<Vec<_>>>()?;
    Ok((topic,replies))
}

fn reply_scan(thread:&Value,replies:usize)->Result<Option<Value>>{
    let Some(scan)=thread.get("reply_scan") else {return Ok(None)};
    let screens=scan["viewports"].as_u64().filter(|n|(1..=11).contains(n))
        .context("缺实际回复屏数")?;
    let empty=scan["empty_viewports"].as_u64().filter(|n|*n<=screens&&*n<=4)
        .context("连续空屏数不合范围")?;
    let reason=scan["reason"].as_str().context("缺回复采样结束理由")?;
    ensure!(match reason {
        "authors_ready"=>replies>=3,
        "reply_limit"=>replies==60,
        "consecutive_no_new"=>empty==4,
        "viewport_limit"=>screens==11,
        "scroll_no_movement"=>{
            let scroll=&thread["reply_diagnostic"]["last_scroll"];
            scroll["from"].as_f64().zip(scroll["to"].as_f64())
                .is_some_and(|(from,to)|(to-from).abs()<1.0)
        },
        _=>false,
    },"回复采样结束理由与本次观察不符");
    Ok(Some(json!({"viewports":screens,"empty_viewports":empty,"reason":reason})))
}

// XHR 二期 api_synthetic 回复采样的证据校验。证据形状由扩展在合成
// Recency 请求后生成：排序事实由请求参数本身构成（ranking_mode 必须逐字
// 是 Recency），回复条数与拉取/解析计数必须互相咬合，结束理由与候选规模
// 一致。任何一格对不上都整单作废——这里没有「部分可信」。
fn api_scan_evidence(thread:&Value,replies:usize)->Result<Option<Value>>{
    let Some(scan)=thread.get("api_scan") else {return Ok(None)};
    // 12-22: X Thread 页改 SSR 不再发 TweetDetail XHR——扩展改读页内 SSR 内嵌的
    // GraphQL 响应（同形数据、rankingMode=Recency），transport 如实记 ssr_embedded。
    let transport=scan["transport"].as_str()
        .filter(|t|matches!(*t,"api_synthetic"|"ssr_embedded"))
        .context("缺合成传输声明")?;
    ensure!(scan["ranking_mode"].as_str()==Some("Recency"),"缺 Recency 排序证据");
    // 2026-12-09 修复 B：合成扫描恢复分页（每页最多 3 次重试、最多 3 页），
    // fetches 记真实网络尝试数上限放宽到 6；first_screen_recency 废弃——
    // 「只取首屏就收工」从来不是正当结束理由，自然耗尽记 replies_exhausted。
    let fetches=scan["fetches"].as_u64().filter(|n|(1..=6).contains(n))
        .context("合成拉取次数不合范围")?;
    let entries_seen=scan["entries_seen"].as_u64().filter(|n|*n<=200)
        .context("缺解析条目计数")?;
    for key in ["promoted_skipped","unrelated_skipped","malformed_skipped"] {
        scan[key].as_u64().filter(|n|*n<=200).with_context(||format!("缺{key}计数"))?;
    }
    let reason=scan["reason"].as_str().context("缺合成采样结束理由")?;
    ensure!(match reason {
        "replies_exhausted"=>replies>=1,
        "authors_ready"=>replies>=3,
        "reply_limit"=>replies==60,
        "explicit_zero"=>replies==0,
        _=>false,
    },"合成采样结束理由与回复规模不符");
    ensure!(entries_seen as usize>=replies||replies==0,"解析条目数小于回复数");
    // item 209 随访 1：fetches 是「成功拿到几页证据」的咬合域（1..=6 不变），
    // 重试是传输噪声不进咬合域——retry_attempts 可选有界透传，只作诊断。
    let retry_attempts=scan["retry_attempts"].as_u64().unwrap_or(0);
    ensure!(retry_attempts<=12,"重试计数越界");
    Ok(Some(json!({"transport":transport,"ranking_mode":"Recency",
        "fetches":fetches,"entries_seen":entries_seen,"reason":reason,
        "retry_attempts":retry_attempts,
        "promoted_skipped":scan["promoted_skipped"].as_u64().unwrap_or(0),
        "unrelated_skipped":scan["unrelated_skipped"].as_u64().unwrap_or(0),
        "malformed_skipped":scan["malformed_skipped"].as_u64().unwrap_or(0)})))
}

fn bounded_diagnostic_json(value:&Value,depth:usize)->Value{
    match value{
        Value::Null|Value::Bool(_)=>value.clone(),
        Value::Number(n)=>if n.as_f64().is_none_or(|v|v.is_finite()){value.clone()}else{Value::Null},
        Value::String(s)=>{
            if s.chars().count()<=500{return value.clone()}
            let kept:String=s.chars().take(500).collect();
            json!(format!("{kept}…[truncated {}B]",s.len()))
        },
        Value::Array(rows)=>{
            if depth==0{return json!({"_truncated":true,"_items":rows.len()})}
            let mut out:Vec<Value>=rows.iter().take(8).map(|v|bounded_diagnostic_json(v,depth-1)).collect();
            if rows.len()>8{out.push(json!({"_truncated_items":rows.len()-8}));}
            Value::Array(out)
        },
        Value::Object(map)=>{
            if depth==0{return json!({"_truncated":true,"_keys":map.len()})}
            let mut out=Map::new();
            for (key,value) in map.iter().take(32){
                if key.chars().count()<=80{out.insert(key.clone(),bounded_diagnostic_json(value,depth-1));}
            }
            if map.len()>32{out.insert("_truncated_keys".to_owned(),json!(map.len()-32));}
            Value::Object(out)
        },
    }
}

fn reply_diagnostic(raw:&Value)->Value{
    let Some(screens)=raw["viewports"].as_array().filter(|v|v.len()<=11)
        else {return Value::Null;};
    let read_count=|v:&Value|v.as_u64().filter(|n|*n<=u32::MAX as u64);
    let offset=|v:&Value|v.as_f64().filter(|n|n.is_finite()&&n.abs()<=100_000_000.0);
    let visibility=|v:&Value|v.as_str().filter(|s|matches!(*s,"visible"|"hidden")).map(str::to_owned);
    let waiting=&raw["first_screen_wait"];
    let wait_observation=|screen:&Value|{
        let state=screen["state"].as_str().filter(|s|matches!(*s,"loading"|"not_mounted"|"ready"|"error"))?;
        Some(json!({"state":state,"root_reply_count":read_count(&screen["root_reply_count"]),
            "root_reply_label":screen["root_reply_label"].as_str().filter(|s|s.chars().count()<=100),
            "mounted":read_count(&screen["mounted"]),"scoped_mounted":read_count(&screen["scoped_mounted"]),
            "parsed":read_count(&screen["parsed"]),"scroll_y":offset(&screen["scroll_y"]),
            "document_visibility":visibility(&screen["document_visibility"]),
            "reply_region_busy":screen["reply_region_busy"].as_bool(),
            "reply_region_error":screen["reply_region_error"].as_bool()}))
    };
    let first_screen_wait=wait_observation(&waiting["first"]).zip(wait_observation(&waiting["last"]))
        .zip(waiting["elapsed_ms"].as_u64().filter(|n|*n<=90_000))
        .map(|((first,last),elapsed_ms)|json!({"first":first,"last":last,"elapsed_ms":elapsed_ms}));
    let sort=&raw["sort"];
    let sort_control=|view:&Value|{
        let counters=["root_controls","scoped_controls","outside_root_controls","unsupported_root_controls",
            "unsupported_column_controls","native_triggers","generic_triggers","menus","linked_menus",
            "choices","direct_choices","selected_latest_choices","active_sort_controls"];
        let mut clean=Map::new();
        for k in counters {
            clean.insert(k.to_owned(),json!(read_count(&view[k])?));
        }
        for k in ["trigger_expanded","recency_requested"] {
            clean.insert(k.to_owned(),json!(view[k].as_bool()));
        }
        clean.insert("surface_visibility".to_owned(),json!(visibility(&view["surface_visibility"])));
        Some(Value::Object(clean))
    };
    let sort=sort_control(&sort["first"]).zip(sort_control(&sort["last"])).map(|(first,last)| {
        let attempts=sort["attempts"].as_array().into_iter().flatten().take(6).filter_map(|a| {
            let step=a["step"].as_str().filter(|s|matches!(*s,"open"|"latest"))?;
            let result=a["result"].as_str().filter(|s|matches!(*s,
                "sort_menu_requested"|"latest_requested"|"loading"|"latest_sort_unconfirmed"|
                "sort_action_unconfirmed"|"thread"|"thread_unconfirmed"|"wrong_page"|
                "page_unconfirmed"|"browser_tab_error"|"account_mismatch"|"account_unconfirmed"|
                "subrequest_limited"|"login"|"challenge"|"forbidden"|"rate_limit"))?;
            Some(json!({"step":step,"result":result,"same_document":a["same_document"].as_bool()}))
        }).collect::<Vec<_>>();
        json!({"first":first,"last":last,"attempts":attempts})
    });
    let api_scan=raw["api_scan"].as_object().filter(|map|!map.is_empty())
        .map(|_|bounded_diagnostic_json(&raw["api_scan"],5));
    if screens.is_empty()&&first_screen_wait.is_none()&&sort.is_none()&&api_scan.is_none(){return Value::Null;}
    let viewports=screens.iter().map(|screen|{
        let r=&screen["rejected"];
        json!({"root_reply_count":read_count(&screen["root_reply_count"]),
            "root_reply_label":screen["root_reply_label"].as_str().filter(|s|s.chars().count()<=100),
            "scroll_y":offset(&screen["scroll_y"]),
            "scrollable_ancestor":screen["scrollable_ancestor"].as_bool(),
            "document_visibility":visibility(&screen["document_visibility"]),
            "reply_region_busy":screen["reply_region_busy"].as_bool(),
            "reply_region_error":screen["reply_region_error"].as_bool(),
            "mounted":read_count(&screen["mounted"]),"rendered":read_count(&screen["rendered"]),
            "scoped_mounted":read_count(&screen["scoped_mounted"]),
            "scoped_rendered_in_view":read_count(&screen["scoped_rendered_in_view"]),
            "parsed":read_count(&screen["parsed"]),
            "rejected":{"author_header":read_count(&r["author_header"]),"permalink":read_count(&r["permalink"]),
            "author_identity":read_count(&r["author_identity"]),"reply_text":read_count(&r["reply_text"]),
            "excluded_context":read_count(&r["excluded_context"])}})
    }).collect::<Vec<_>>();
    let displayed=viewports.iter().filter_map(|v|v["root_reply_count"].as_u64()).max()
        .or_else(||first_screen_wait.as_ref().and_then(|w|w["last"]["root_reply_count"].as_u64()));
    let end=raw["end_reason"].as_str().filter(|r|
        matches!(*r,"reply_limit"|"authors_ready"|"consecutive_no_new"|"viewport_limit"|"scroll_no_movement"
            |"reply_region_error"|"reply_first_screen_timeout"));
    let scroll=&raw["last_scroll"];
    let motion=offset(&scroll["from"]).zip(offset(&scroll["to"]))
        .map(|(from,to)|json!({"from":from,"to":to,"moved":(to-from).abs()>=1.0}));
    let mut diagnostic=json!({"root_reply_count":displayed,"viewports":viewports,"end_reason":end,"last_scroll":motion});
    if let Some(wait)=first_screen_wait{diagnostic["first_screen_wait"]=wait;}
    if let Some(sort)=sort{diagnostic["sort"]=sort;}
    if let Some(api_scan)=api_scan{diagnostic["api_scan"]=api_scan;}
    diagnostic
}

fn explicit_zero_replies(diagnostic:&Value,scan:Option<&Value>)->bool {
    let Some(viewports)=diagnostic["viewports"].as_array() else {return false;};
    diagnostic["root_reply_count"]==0
        && scan.and_then(|s|s["viewports"].as_u64())==Some(viewports.len() as u64)
        && viewports.iter().all(|screen|{
            screen["parsed"]==0 && screen["reply_region_busy"]!=true && screen["reply_region_error"]!=true
            && ["author_header","permalink","author_identity","reply_text"]
                .into_iter().all(|key|screen["rejected"][key]==0)
        })
}

fn checked_profiles(
    c: &Connection,
    thread: &Value,
    version: i64,
    profiles: Map<String, Value>,
    now: DateTime<FixedOffset>,
) -> Result<Map<String, Value>> {
    let authors = thread["authors"].as_array().context("缺本单作者样本清单")?;
    ensure!(
        profiles.len() <= authors.len()
            && profiles
                .keys()
                .all(|author| authors.iter().any(|v| v.as_str() == Some(author))),
        "资料样本有原帖以外的对象"
    );
    let policy = crate::growth_policy::at_version(c, version)?;
    let mut checked = Map::new();
    for (author, profile) in profiles {
        let state = profile["state"].as_str().context("资料样本缺状态")?;
        if !matches!(state, "verified_follow_control" | "activity_incomplete") {
            ensure!(
                matches!(
                    state,
                    "already_followed"
                        | "profile_unconfirmed"
                        | "uid_unconfirmed"
                        | "loading"
                        | "wrong_page"
                        | "page_unconfirmed"
                        | "account_unconfirmed"
                        | "response_incomplete"
                        | "original_tab_unconfirmed"
                        | "browser_tab_error"
                ),
                "资料样本状态不明确"
            );
            checked.insert(author, json!({"state":state}));
            continue;
        }
        let uid = profile["uid"]
            .as_str()
            .filter(|uid| {
                (1..=24).contains(&uid.len())
                    && !uid.starts_with('0')
                    && uid.bytes().all(|c| c.is_ascii_digit())
            })
            .context("资料样本缺可核 UID")?;
        ensure!(profile["already_followed"] == false, "资料页关系状态未核清");
        let rows = profile["rows"].as_array().context("资料页缺活动样本")?;
        ensure!(rows.len() <= 60, "资料页活动样本超出原可见范围");
        let mut seen = BTreeSet::new();
        let rows=rows.iter().filter_map(|row|{
            let id=row["id"].as_str()?;
            let at=DateTime::parse_from_rfc3339(row["timestamp"].as_str()?).ok()?;
            if at>now || !(15..=20).contains(&id.len())||!id.bytes().all(|n|n.is_ascii_digit())||!seen.insert(id) {return None;}
            let reply=row["reply"].as_bool()?;
            let repost=row["repost"].as_bool().unwrap_or(false);
            let peer=row["peer"].as_str().filter(|peer|(1..=15).contains(&peer.len())&&
                peer.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_')&&!repost);
            Some(json!({"id":id,"timestamp":at,"reply":reply&&peer.is_some(),"peer":peer,"repost":repost}))
        }).take(policy.sample_limit).collect::<Vec<_>>();
        let activity_end = profile["activity_end"].as_str().filter(|v| {
            matches!(*v, "sample_limit" | "no_new_posts" | "scroll_limit" | "deadline"
                | "document_changed" | "interrupted" | "scroll_unconfirmed" | "subrequest_limited")
        });
        checked.insert(
            author,
            json!({"state":state,"uid":uid,"already_followed":false,"rows":rows,"activity_end":activity_end}),
        );
    }
    Ok(checked)
}

fn profile_report(thread: &Value, checked: &Map<String, Value>, min_samples: usize) -> Value {
    let authors = thread["authors"].as_array().map(Vec::as_slice).unwrap_or_default();
    let gaps: Vec<_> = authors.iter().filter_map(|a| {
        let author = a.as_str()?;
        let row = checked.get(author);
        let state = row.and_then(|r| r["state"].as_str()).unwrap_or("not_read");
        let samples = row.and_then(|r| r["rows"].as_array()).map_or(0, Vec::len);
        let state = match state {
            "verified_follow_control" if samples < min_samples => "sample_insufficient",
            "verified_follow_control" | "already_followed" => return None,
            state => state,
        };
        Some(json!({"author":author,"state":state,"samples":samples,
            "reason":row.and_then(|r|r["activity_end"].as_str())}))
    }).collect();
    let count = checked.values().filter(|row| matches!(
        row["state"].as_str(),Some("verified_follow_control" | "already_followed"))).count();
    json!({"planned":authors.len(),"read":count,"gaps":gaps})
}

fn recorded_profiles(thread: &Value) -> Map<String, Value> {
    thread["recorded_profiles"].as_object().cloned().unwrap_or_default()
}

fn merge_profiles(recorded: &mut Map<String, Value>, incoming: Map<String, Value>) {
    for (author, value) in incoming {
        recorded.entry(author).or_insert(value);
    }
}

fn apply_inner(app: &App, day: &str, actor: &str, input: Input) -> Result<Value> {
    ensure!(
        app.daily && actor == "采集",
        "仅日常工作台原采集岗可操作增长素材"
    );
    let mut c = crate::connection(&app.db)?;
    let now = local_now();
    ensure!(
        day == now.date_naive().to_string()
            || matches!(&input, Input::Check { .. } | Input::Stop { .. }
                | Input::HomeCheck { .. } | Input::HomeFinish { .. }),
        "只能为当前北京时间业务日采样"
    );
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let value = match input {
        Input::Status => unreachable!(),
        Input::Next { .. } => unreachable!("Next 由读池规划 + 短写提交路径处理"),
        Input::HomeReset { run, confirmed, note } => {
            // 2b 显式重置（CEO msg_6eac2f3289c3）：卡死批次由人工确认后退休。
            // 只对真正卡死的行生效——已收口/可续/活停点一律拒绝，活租约未陈旧
            // 也拒绝；全程留痕在收据 reset_* 字段，绝不改写历史批次记录。
            ensure!(confirmed, "显式重置必须 confirmed=true");
            ensure!(!note.trim().is_empty(), "显式重置必须给注记");
            ensure!(note.trim().chars().count() <= 500, "注记过长");
            if let Some(stop) = guard(&tx)? {
                return Ok(json!({"status":"growth_dispatch","dispatch":"reset_refused",
                    "reason":"live_account_stop","stop":stop}));
            }
            let Some((phase,lease,_version,at,receipt)) = home_row(&tx,day,run)? else {
                return Ok(json!({"status":"growth_dispatch","dispatch":"reset_refused","reason":"no_home_row"}));
            };
            let batch_no = home_batch(&receipt);
            let started = DateTime::parse_from_rfc3339(at.as_str())?;
            let fresh_lease = lease.is_some() && now - started < Duration::minutes(30);
            let continued = phase=="completed"
                || phase=="stopped" && (stopped_home_can_continue(&receipt) || abandoned_home_can_continue(&receipt)
                    || receipt["reason"].as_str()==Some("operator_reset"));
            let stop_cleared_now = phase=="access_stop" && cleared_home_stop(&tx,day,run,&receipt)?.is_some();
            if continued || stop_cleared_now {
                return Ok(json!({"status":"growth_dispatch","dispatch":"reset_refused",
                    "reason":"reset_unneeded","phase":phase,"batch":batch_no,
                    "detail":"批次已收口或可续，正常派发链会处理"}));
            }
            if phase=="access_stop" {
                return Ok(json!({"status":"growth_dispatch","dispatch":"reset_refused",
                    "reason":"live_stop_requires_review","batch":batch_no,
                    "detail":"访问停点须走停点审查解除，不由重置绕过"}));
            }
            // wrong_account/login/challenge/rate_limit 等 access 终态是平台或账号层面的
            // 真实受限信号（CTO msg_b17785ac91d3 退回修正）：重置它等于绕过停点审查
            // 直接续扫，绝不放行；解除须走停点链路的既有审查。
            if phase=="stopped" && (receipt["end_scope"].as_str()==Some("access")
                || matches!(receipt["reason"].as_str(),Some("wrong_account"|"login"|"challenge"
                    |"forbidden"|"rate_limit"|"account_stop"|"subrequest_limited"|"rate_limit_unconfirmed"))) {
                return Ok(json!({"status":"growth_dispatch","dispatch":"reset_refused",
                    "reason":"access_scope_requires_review","batch":batch_no,
                    "receipt_reason":receipt["reason"].clone(),
                    "detail":"access 类终态是访问受限证据，须走停点审查，不由重置绕过"}));
            }
            // 其余终态批次（page_technical 已由上面的可续检查拦住并拒为 reset_unneeded，
            // round_closed/browser_changed 等是到期收口而非卡死）：批次本身已经结束，
            // 没有在办工作被卡住，重置无事可救。重置只对仍在在办相位（observing）
            // 且租约已过期/未领的真卡死批次生效。
            if phase=="stopped" || phase=="completed" {
                return Ok(json!({"status":"growth_dispatch","dispatch":"reset_refused",
                    "reason":"terminal_not_resettable","phase":phase,"batch":batch_no,
                    "receipt_reason":receipt["reason"].clone(),"end_scope":receipt["end_scope"].clone(),
                    "detail":"批次已终态收口，没有在办工作被卡；正常派发链与停点审查各就其位"}));
            }
            // 未识别相位一律拒写（CTO rev2 复核补口）：正式路径只产生 observing/completed/
            // stopped/access_stop 四种相位。出现任何其他值说明行来自非正式路径或数据异常，
            // 重置这种行既无运维意义也可能掩盖数据问题——明确拒绝，不写行、不归档。
            if phase!="observing" {
                return Ok(json!({"status":"growth_dispatch","dispatch":"reset_refused",
                    "reason":"unknown_phase","phase":phase,"batch":batch_no,
                    "detail":"非正式路径相位，重置不予处理；行与归档保持原样"}));
            }
            if fresh_lease {
                return Ok(json!({"status":"growth_dispatch","dispatch":"reset_refused",
                    "reason":"lease_still_fresh","batch":batch_no,"started_at":at,
                    "detail":"在办租约未满 30 分钟，先等自然收尾或过期"}));
            }
            // 退休当前行：归档只走领取时的既有路径一次落档（day+run+batch 主键唯一）。
            // 原收据原文内嵌进重置收据的 reset_original_receipt，随之一并归档——
            // 批次被卡时的完整现场与重置审计在同一档案行里可查，且不产生重复主键。
            let mut next_receipt = receipt.clone();
            next_receipt["reset_original_receipt"] = receipt.clone();
            next_receipt["status"] = json!("stopped");
            next_receipt["reason"] = json!("operator_reset");
            next_receipt["end_scope"] = json!("operator_reset");
            next_receipt["finished_at"] = json!(now.to_rfc3339());
            next_receipt["reset_actor"] = json!(actor);
            next_receipt["reset_note"] = json!(note.trim());
            next_receipt["reset_at"] = json!(now.to_rfc3339());
            next_receipt["reset_previous"] = json!({"phase":phase,"lease_present":lease.is_some(),
                "reason":receipt["reason"],"end_scope":receipt["end_scope"]});
            tx.execute("UPDATE growth_chrome_home SET phase='stopped',lease=NULL,receipt=?3 WHERE day=?1 AND task_run=?2",
                params![day,run,next_receipt.to_string()])?;
            json!({"status":"home_reset","batch":batch_no,"run":run,
                "previous_phase":phase,"reset_at":now.to_rfc3339()})
        }
        Input::HomeClaim { run, batch } => {
            let prior=home_row(&tx,day,run)?;
            let requested=batch.unwrap_or(1);
            let existing=prior.as_ref().filter(|r|home_batch(&r.4)==requested);
            if let Some((phase,_,version,at,receipt))=existing {
                if phase=="observing" && now-DateTime::parse_from_rfc3339(at)?>=Duration::minutes(2) {
                    home_terminal(&tx,day,run,*version,receipt.clone(),"original_tab_unconfirmed",now,&Value::Null,&[])?
                } else { json!({"status":phase,"dispatch":"already_claimed"}) }
            } else {
                ensure!(matches!(next_home_batch(&tx,app,day,run,prior.as_ref(),batch.is_some(),now)?,
                        Some(HomeDecision::Offer(b)) if b==requested),
                    "还不能领取该首页批次；原批次或原班条件已变");
                let version=crate::growth_policy::active(&tx)?.0;
                let (parameter_version,parameters)=crate::task_parameters::follow(&tx)?;
                let in_flight: bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM growth_chrome_samples
                    WHERE day=?1 AND phase IN ('thread_pending','profiles_pending'))",[day],|r|r.get(0))?;
                ensure!(!in_flight,"原班已有在办原帖");
                let mut recovered_stop=None;
                let mut recovered_abandoned=None;
                if let Some((phase,lease,_,_,receipt))=prior {
                    if phase=="stopped"&&lease.is_none()&&abandoned_home_can_continue(&receipt) {
                        recovered_abandoned=Some(home_batch(&receipt));
                    }
                    if phase=="access_stop" { recovered_stop=cleared_home_stop(&tx,day,run,&receipt)?; }
                    tx.execute("INSERT INTO growth_chrome_home_history VALUES(?1,?2,?3,?4)",
                        params![day,run,home_batch(&receipt),receipt.to_string()])?;
                }
                let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0))?;
                let mut receipt=json!({"status":"observing","business_day":day,"parent_run":run,"policy_version":version,
                    "batch":requested,"source":HOME_URL,"started_at":now.to_rfc3339(),"viewports":0,"seen":[],"roots":[],
                    "platform_actions":0,"resumed_after_stop":recovered_stop,
                    "parameter_version":parameter_version,"parameters":parameters});
                if let Some(old)=recovered_abandoned{receipt["recovered_abandoned_batch"]=json!(old);}
                tx.execute("INSERT INTO growth_chrome_home VALUES(?1,?2,?3,'observing',?4,?5,?6)
                    ON CONFLICT(day,task_run) DO UPDATE SET policy_version=excluded.policy_version,phase=excluded.phase,
                    lease=excluded.lease,started_at=excluded.started_at,receipt=excluded.receipt",
                    params![day,run,version,lease,now.to_rfc3339(),receipt.to_string()])?;
                json!({"status":"home_claimed","lease":lease,"run":run,"batch":requested,"account":crate::relationship::ACCOUNT,"source_url":HOME_URL})
            }
        }
        Input::HomeCheck { .. } => unreachable!("HomeCheck 由只读连接路径处理"),
        Input::HomeScan { run, lease, viewport, roots, shadow } => {
            let (phase,saved,version,_,mut receipt)=home_row(&tx,day,run)?.context("没有原班首页观察")?;
            ensure!(phase=="observing"&&saved.as_deref()==Some(&lease),"不是本班首页领取");
            ensure!(home_check(&tx,app,day,run,now)?.is_none(),"本班首页观察已暂停");
            let read=receipt["viewports"].as_u64().unwrap_or(0);
            // shadow 测产处理独立于 viewport 推进：drain 随每次上报捎带，
            // 形状/容量异常的 drain 整体跳过计数（shadow_malformed_drains），
            // 绝不让旁路测量的输入瑕疵打断生产扫描上报。
            if !shadow.is_null() {
                let batch=home_batch(&receipt);
                let mut malformed=receipt["shadow_malformed_drains"].as_u64().unwrap_or(0);
                // savepoint 隔离：shadow 处理中途失败回滚本段，不留半截入库
                // 数据污染测量（批次候选部分入库但统计行缺席的形状不可接受）。
                let shadow_result=(||{
                    tx.execute_batch("SAVEPOINT home_shadow")?;
                    let outcome=crate::growth_policy::at_version(&tx,version)
                        .and_then(|policy|process_home_shadow(&tx,day,run,version,batch,receipt["parameter_version"].as_i64().unwrap_or(0),viewport,&shadow,&policy,now));
                    match outcome {
                        Ok(processed) => { tx.execute_batch("RELEASE home_shadow")?; Ok(processed) }
                        Err(error) => {
                            let _=tx.execute_batch("ROLLBACK TO home_shadow");
                            let _=tx.execute_batch("RELEASE home_shadow");
                            Err(error)
                        }
                    }
                })();
                match shadow_result {
                    Ok(true) => receipt["shadow_drains"]=json!(receipt["shadow_drains"].as_u64().unwrap_or(0)+1),
                    _ => { malformed+=1; receipt["shadow_malformed_drains"]=json!(malformed); }
                }
                tx.execute("UPDATE growth_chrome_home SET receipt=?3 WHERE day=?1 AND task_run=?2",
                    params![day,run,receipt.to_string()])?;
            }
            if viewport>read {
                ensure!(viewport==read+1&&viewport<=HOME_VIEWPORT_LIMIT&&roots.len()<=60,"超出原班可见首页观察范围");
                let policy=crate::growth_policy::at_version(&tx,version)?;
                let mut seen=receipt["seen"].as_array().cloned().unwrap_or_default();
                let mut accepted=receipt["roots"].as_array().cloned().unwrap_or_default();
                for root in roots {
                    let Some((url,post))=source_url(&root.url) else { continue };
                    let id=json!(post);
                    if seen.contains(&id){continue;}
                    seen.push(id);
                    let body=root.text.trim();
                    if accepted.len()<HOME_ROOT_LIMIT && !url.starts_with("https://x.com/ymtuanlive/")
                        && !body.is_empty() && body.chars().count()<=2000
                        && policy.matches_topic(body) && !source_used(&tx,&post)? {
                        accepted.push(json!(url));
                    }
                }
                receipt["viewports"]=json!(viewport);
                receipt["seen"]=json!(seen);
                receipt["roots"]=json!(accepted);
                tx.execute("UPDATE growth_chrome_home SET receipt=?3 WHERE day=?1 AND task_run=?2",
                    params![day,run,receipt.to_string()])?;
            }
            json!({"status":"observing","viewports":receipt["viewports"],"matching_sources":receipt["roots"].as_array().map_or(0,Vec::len)})
        }
        Input::HomeFinish { run, lease, reason, batch, stop_evidence, request_issues, opening, pacing } => {
            let (phase,saved,version,_,mut receipt)=home_row(&tx,day,run)?.context("没有原班首页观察")?;
            let requested=batch.unwrap_or(1);
            if requested!=home_batch(&receipt){return archived_home(&tx,day,run,requested);}
            if phase!="observing" { return Ok(receipt); }
            ensure!(saved.as_deref()==Some(&lease),"不是本班首页领取");
            ensure!(home_end_scope(&reason).is_some(),"首页观察结束原因无效");
            receipt["request_pacing"]=pacing;
            let opening=home_opening(&opening);
            if !opening.is_empty(){receipt["opening"]=json!(opening);}
            let blocked=home_check(&tx,app,day,run,now)?;
            let reason=if matches!(reason.as_str(),"login"|"challenge"|"forbidden"|"rate_limit"){reason}
                else {blocked.unwrap_or(reason)};
            home_terminal(&tx,day,run,version,receipt,&reason,now,&stop_evidence,&request_issues)?
        }

        Input::Authorize {
            source_url: url,
            approval_reference,
        } => {
            let (url, post) =
                source_url(&url).context("请选择获准的 X 原帖永久链接，不要附查询参数")?;
            let note = approval_reference.trim();
            ensure!(
                !note.is_empty() && note.chars().count() <= 200,
                "请记明这条原帖的来源或放行依据"
            );
            let (run, version) =
                round(&tx, day)?.context("当前业务日关注尚未启动，或该车道已关闭")?;
            active(&tx, day, run)?;
            ensure!(!source_used(&tx,&post)?, "同一原帖已有采样或已领取，不再重开");
            let (parameter_version,_)=crate::task_parameters::follow(&tx)?;
            tx.execute("INSERT INTO growth_chrome_samples(day,task_run,policy_version,source_id,source_url,
                authorizer,approval_reference,authorized_at,phase,receipt) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'authorized',?9)",
                params![day,run,version,post,url,actor,note,now.to_rfc3339(),
                    json!({"parameter_version":parameter_version}).to_string()])?;
            json!({"status":"authorized","id":tx.last_insert_rowid(),"source_url":url,"run":run})
        }
        Input::Close { id } => {
            let job = get(&tx, day, id)?;
            ensure!(
                matches!(
                    job.phase.as_str(),
                    "authorized" | "thread_pending" | "profiles_pending"
                ),
                "本单已经结束"
            );
            let reason = if job.phase == "authorized" {
                "closed_before_browser_claim"
            } else {
                "closed_without_complete_observation"
            };
            let receipt = json!({"status":"stopped","reason":reason,"actor":actor,"parent_run":job.run,
                "thread":job.url,"finished_at":now.to_rfc3339(),"platform_actions":0});
            tx.execute("UPDATE growth_chrome_samples SET phase='stopped',receipt=?2,lease=NULL WHERE id=?1",
                params![id,receipt.to_string()])?;
            receipt
        }
        Input::Claim { id } => {
            let job = get(&tx, day, id)?;
            if job.phase != "authorized" {
                return Ok(json!({"status":"observation_already_claimed","phase":job.phase}));
            }
            active(&tx, day, job.run)?;
            require_previous_consumed(&tx, app, day, now,Some(id))?;
            let in_flight: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM growth_chrome_samples
                 WHERE day=?1 AND phase IN ('thread_pending','profiles_pending'))",
                [day], |r| r.get(0),
            )?;
            ensure!(!in_flight, "本班已有在办的采样");
            let lease: String =
                tx.query_row("SELECT lower(hex(randomblob(24)))", [], |r| r.get(0))?;
            let (_, post) = source_url(&job.url).context("原帖链接不可用")?;
            tx.execute(
                "INSERT INTO growth_browser_threads VALUES(?1,?2,?3,?4)",
                params![post, day, format!("chrome-{id}"), job.url],
            )?;
            tx.execute("UPDATE growth_chrome_samples SET phase='thread_pending',lease=?2,claimed_at=?3 WHERE id=?1",
                params![id,lease,now.to_rfc3339()])?;
            json!({"status":"thread_pending","id":id,"lease":lease,"source_url":job.url,
                "account":crate::relationship::ACCOUNT})
        }
        Input::Check { .. } => unreachable!("Check 由只读连接路径处理"),
        Input::ResumeThread { id, existing_source_url } => {
            let job = get(&tx, day, id)?;
            ensure!(matches!(job.phase.as_str(), "thread_pending" | "profiles_pending") && job.lease.is_some(),
                "仅能续读已领取且未结束的采样单");
            active(&tx, day, job.run)?;
            let authors = job.thread.as_deref().map(serde_json::from_str::<Value>).transpose()?
                .map(|thread| thread["authors"].clone());
            let mut result = json!({"status":job.phase,"id":id,"source_url":job.url,
                "authors":authors,"account":crate::relationship::ACCOUNT});
            if let Some(url) = existing_source_url {
                ensure!(url == job.url, "现有标签不是本单登记的原帖");
                let lease: String =
                    tx.query_row("SELECT lower(hex(randomblob(24)))", [], |r| r.get(0))?;
                tx.execute("UPDATE growth_chrome_samples SET lease=?2 WHERE id=?1", params![id, lease])?;
                result["lease"] = json!(lease);
            }
            result
        }
        Input::OriginalBindingMissing { id } => {
            let job = get(&tx, day, id)?;
            if !matches!(job.phase.as_str(), "thread_pending" | "profiles_pending") {
                return Ok(json!({"status":job.phase}));
            }
            let claimed: String = tx.query_row(
                "SELECT claimed_at FROM growth_chrome_samples WHERE id=?1", [id], |r| r.get(0),
            )?;
            if now - DateTime::parse_from_rfc3339(&claimed)? < Duration::minutes(2) {
                return Ok(json!({"status":job.phase,"reason":"original_tab_unconfirmed"}));
            }
            let thread = job.thread.as_deref().map(serde_json::from_str::<Value>).transpose()?.unwrap_or(Value::Null);
            let partial = recorded_profiles(&thread);
            let report = profile_report(&thread, &partial,
                crate::growth_policy::at_version(&tx, job.version)?.min_samples);
            let receipt = json!({"status":"stopped","reason":"original_tab_unconfirmed","parent_run":job.run,
                "thread":job.url,"profile_report":report,"partial_profiles":partial,
                "finished_at":now.to_rfc3339(),"platform_actions":0});
            tx.execute("UPDATE growth_chrome_samples SET phase='stopped',receipt=?2,lease=NULL WHERE id=?1",
                params![id,receipt.to_string()])?;
            receipt
        }
        Input::ThreadPreview { .. } => unreachable!("ThreadPreview 由只读连接路径处理"),
        Input::Thread { .. } => unreachable!("Thread 由读池规划 + 短写 CAS 路径处理"),
        Input::ProfileProgress { .. } => unreachable!("ProfileProgress 由读池规划 + 短写 CAS 路径处理"),
        Input::Complete { .. } => unreachable!("Complete 由读池规划 + 短写 CAS 路径处理"),
        Input::Stop { .. } => unreachable!("Stop 由读池规划 + 短写 CAS 路径处理"),
    };
    tx.commit()?;
    Ok(value)
}

fn check_read(c: &Connection, day: &str, id: i64, lease: &str,
    now: DateTime<FixedOffset>) -> Result<Value> {
    let job = get(c, day, id)?;
    if matches!(job.phase.as_str(), "captured" | "stopped" | "access_stop") {
        return Ok(json!({"status":job.phase,"dispatch":"terminal"}));
    }
    ensure!(
        job.lease.as_deref() == Some(lease)
            && matches!(job.phase.as_str(), "thread_pending" | "profiles_pending"),
        "此采样没有可续读的同一领取凭证"
    );
    if day != now.date_naive().to_string()
        || round(c, day)?.map(|row| row.0) != Some(job.run) {
        return Ok(json!({"status":job.phase,"dispatch":"round_closed"}));
    }
    if let Some(stop) = guard(c)? {
        return Ok(json!({"status":job.phase,"dispatch":stop["status"],"stop":stop["stop"]}));
    }
    let thread = job.thread.as_deref().map(serde_json::from_str::<Value>).transpose()?.unwrap_or(Value::Null);
    let sample_limit = crate::growth_policy::at_version(c, job.version)?.sample_limit;
    let parameters = crate::task_parameters::follow_at_version(c, job.parameter_version)?;
    Ok(json!({"status":job.phase,"authors":thread["authors"],"sample_limit":sample_limit,
        "parameters":parameters,
        "recorded_profiles":recorded_profiles(&thread)}))
}

fn thread_preview_read(c: &Connection, app: &App, day: &str, id: i64, lease: &str,
    thread: &Value, now: DateTime<FixedOffset>) -> Result<Value> {
    let job = get(c, day, id)?;
    ensure!(job.lease.as_deref() == Some(lease) && job.phase == "thread_pending",
        "原帖采样阶段已变化");
    active(c, day, job.run)?;
    let (topic, replies) = thread_observation(&job, thread)?;
    let policy = crate::growth_policy::at_version(c, job.version)?;
    ensure!(policy.matches_topic(topic), "原帖正文未通过本班 AI 话题规则");
    let (authors, _) = as_authors(c, app, topic, &replies, job.version, now)?;
    Ok(json!({"status":"thread_pending","authors_ready":authors.len()==3}))
}

fn home_check_read(c: &Connection, app: &App, day: &str, run: i64, lease: &str,
    batch: Option<u64>, now: DateTime<FixedOffset>) -> Result<Value> {
    let (phase,saved,_,_,receipt) = home_row(c,day,run)?.context("没有原班首页观察")?;
    let requested = batch.unwrap_or(1);
    if requested != home_batch(&receipt) {
        let receipt = archived_home(c,day,run,requested)?;
        return Ok(json!({"status":receipt["status"],"dispatch":"terminal","receipt":receipt}));
    }
    if phase=="observing" {
        ensure!(saved.as_deref()==Some(lease),"不是本班首页领取");
        Ok(json!({"status":phase,"dispatch":home_check(c,app,day,run,now)?,"receipt":receipt}))
    } else {
        Ok(json!({"status":phase,"dispatch":"terminal","receipt":receipt}))
    }
}

enum ThreadReadPlan {
    Stopped { run: i64, receipt: Value },
    Profiles { run: i64, saved: String, response: Value },
}

fn thread_read(c: &Connection, app: &App, day: &str, id: i64, lease: &str,
    thread: &Value, now: DateTime<FixedOffset>) -> Result<ThreadReadPlan> {
    let job = get(c, day, id)?;
    ensure!(job.lease.as_deref() == Some(lease) && job.phase == "thread_pending",
        "原帖采样阶段已变化");
    active(c, day, job.run)?;
    let (topic, replies) = thread_observation(&job, thread)?;
    let policy = crate::growth_policy::at_version(c, job.version)?;
    ensure!(policy.matches_topic(topic), "原帖正文未通过本班 AI 话题规则");
    let api_evidence = api_scan_evidence(thread, replies.len())?;
    let scan = if api_evidence.is_some() { None } else { reply_scan(thread, replies.len())? };
    let diagnostic = reply_diagnostic(&thread["reply_diagnostic"]);
    let api_explicit_zero = thread["api_scan"]["reason"].as_str() == Some("explicit_zero");
    if replies.is_empty() && !api_explicit_zero && !explicit_zero_replies(&diagnostic, scan.as_ref()) {
        return Ok(ThreadReadPlan::Stopped { run: job.run, receipt: json!({
            "status":"stopped","reason":"replies_unconfirmed","thread":job.url,
            "parent_run":job.run,"reply_scan":scan,"reply_diagnostic":diagnostic,
            "api_scan":api_evidence,"reply_coverage":"unconfirmed",
            "finished_at":now.to_rfc3339(),"platform_actions":0
        }) });
    }
    ensure!(api_evidence.is_some() || scan.is_some(), "缺回复采样证据");
    let (authors, skip) = as_authors(c, app, topic, &replies, job.version, now)?;
    let mut saved = json!({
        "url":job.url,"text":topic,"sort":"latest_confirmed","replies":replies,
        "unverified_reply_context":thread["context_unconfirmed"].as_u64().unwrap_or(0),
        "reply_diagnostic":diagnostic,
        "reply_coverage":if replies.is_empty(){"explicit_zero"}else{"sampled"},
        "authors":authors,"exclusions":skip,"observed_at":now.to_rfc3339()
    });
    if let Some(scan) = scan { saved["reply_scan"] = scan; }
    if let Some(api) = &api_evidence { saved["api_scan"] = api.clone(); }
    Ok(ThreadReadPlan::Profiles {
        run: job.run,
        saved: saved.to_string(),
        response: json!({"status":"profiles_pending","authors":authors,"sample_limit":policy.sample_limit}),
    })
}

fn thread_commit(c: &mut Connection, day: &str, id: i64, lease: &str,
    plan: ThreadReadPlan) -> Result<Value> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let run = match &plan {
        ThreadReadPlan::Stopped { run, .. } | ThreadReadPlan::Profiles { run, .. } => *run,
    };
    active(&tx, day, run)?;
    let changed = match &plan {
        ThreadReadPlan::Stopped { receipt, .. } => tx.execute(
            "UPDATE growth_chrome_samples SET phase='stopped',receipt=?3,lease=NULL
             WHERE id=?1 AND lease=?2 AND phase='thread_pending'",
            params![id, lease, receipt.to_string()],
        )?,
        ThreadReadPlan::Profiles { saved, .. } => tx.execute(
            "UPDATE growth_chrome_samples SET phase='profiles_pending',thread=?3
             WHERE id=?1 AND lease=?2 AND phase='thread_pending'",
            params![id, lease, saved],
        )?,
    };
    ensure!(changed == 1, "原帖采样租约或阶段已变化，请按原单回读");
    tx.commit()?;
    Ok(match plan {
        ThreadReadPlan::Stopped { receipt, .. } => receipt,
        ThreadReadPlan::Profiles { response, .. } => response,
    })
}

struct ProfileReadPlan {
    old_thread: Option<String>,
    updated_thread: String,
    recorded: Map<String, Value>,
    checked: Vec<String>,
}

fn profile_progress_read(c: &Connection, day: &str, id: i64, lease: &str,
    profiles: Map<String, Value>, now: DateTime<FixedOffset>) -> Result<ProfileReadPlan> {
    let job = get(c, day, id)?;
    ensure!(job.lease.as_deref() == Some(lease) && job.phase == "profiles_pending",
        "原采样已结束或不是采样资料阶段");
    let mut thread: Value = serde_json::from_str(job.thread.as_deref().context("缺本单已核原帖")?)?;
    let mut recorded = recorded_profiles(&thread);
    let incoming = checked_profiles(c, &thread, job.version, profiles, now)?;
    let checked = incoming.keys().cloned().collect();
    merge_profiles(&mut recorded, incoming);
    thread["recorded_profiles"] = json!(recorded);
    Ok(ProfileReadPlan {
        old_thread: job.thread,
        updated_thread: thread.to_string(),
        recorded,
        checked,
    })
}

fn profile_progress_commit(c: &mut Connection, day: &str, id: i64, lease: &str,
    plan: &ProfileReadPlan) -> Result<Value> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE growth_chrome_samples SET thread=?4
         WHERE id=?1 AND day=?2 AND lease=?3 AND phase='profiles_pending'
           AND thread IS ?5",
        params![id, day, lease, plan.updated_thread, plan.old_thread],
    )?;
    ensure!(changed == 1, "资料进度已被并发更新或租约已变化，请回读本单再提交");
    tx.commit()?;
    Ok(json!({"status":"profiles_pending","recorded_profiles":plan.recorded}))
}

struct CompleteReadPlan {
    run: i64,
    old_thread: String,
    home_raw: Option<String>,
    receipt: Value,
    checked_authors: Vec<String>,
    staged: super::StagedPersist,
}

fn complete_read(c: &Connection, app: &App, day: &str, id: i64, lease: &str,
    profiles: Map<String, Value>, pacing: Value, request_issues: Vec<Value>,
    now: DateTime<FixedOffset>) -> Result<CompleteReadPlan> {
    let job = get(c, day, id)?;
    ensure!(job.lease.as_deref() == Some(lease) && job.phase == "profiles_pending",
        "原采样已结束或不是采样资料阶段");
    active(c, day, job.run)?;
    require_previous_consumed(c, app, day, now, Some(id))?;
    let old_thread = job.thread.clone().context("缺本单已核原帖")?;
    let thread: Value = serde_json::from_str(&old_thread)?;
    let mut checked = recorded_profiles(&thread);
    let incoming = checked_profiles(c, &thread, job.version, profiles, now)?;
    let checked_authors = incoming.keys().cloned().collect();
    merge_profiles(&mut checked, incoming);
    let report = profile_report(&thread, &checked,
        crate::growth_policy::at_version(c, job.version)?.min_samples);
    let captured = json!({
        "schema":"yangmao.growth.visible.v1","account":crate::relationship::ACCOUNT,
        "observed_at":now.to_rfc3339(),
        "thread":{"url":job.url,"text":thread["text"],"sort":"latest_confirmed"},
        "replies":thread["replies"],"profiles":checked,
        "batch_skip":{"queue_items":thread["exclusions"]},
        "coverage":"bounded_visible_batch","follow_mode":"automatic_uid_policy"
    });
    let staged = super::stage_persist(&app.reader, &captured)?;
    let mut receipt = json!({
        "status":"captured","source":"workbench_chrome","parent_run":job.run,
        "policy_version":job.version,"thread":job.url,"sha256":staged.sha,
        "finished_at":now.to_rfc3339(),
        "reply_count":thread["replies"].as_array().map_or(0, Vec::len),
        "unverified_reply_context":thread["unverified_reply_context"],
        "request_pacing":pacing,"profile_count":report["read"],
        "profile_report":report,"business_day":day,"platform_actions":0,
        "follow_mode":"automatic_uid_policy","reply_scan":thread["reply_scan"],
        "api_scan":thread["api_scan"],"reply_diagnostic":thread["reply_diagnostic"],
        "reply_coverage":thread["reply_coverage"]
    });
    let source_parameter: Option<i64> = c.query_row(
        "SELECT json_extract(receipt,'$.parameter_version') FROM growth_chrome_samples WHERE id=?1",
        [id], |r| r.get(0),
    )?;
    if let Some(version) = source_parameter {
        receipt["parameter_version"] = json!(version);
    }
    let stored_home = home_row_raw(c, day, job.run)?;
    if let Some((home_record, _)) = &stored_home {
        if home_record.4["source_ids"].as_array()
            .is_some_and(|ids| ids.iter().any(|x| x.as_i64() == Some(id))) {
            receipt["parameter_version"] = home_record.4["parameter_version"].clone();
            receipt["home_batch"] = home_record.4["batch"].clone();
            receipt["source_sample"] = json!(id);
        }
    }
    let issues = scoped_request_issues(&request_issues, &Value::Null, "profile", now);
    if !issues.is_empty() { receipt["request_issues"] = json!(issues); }
    Ok(CompleteReadPlan {
        run: job.run,
        old_thread,
        home_raw: stored_home.map(|(_, raw)| raw),
        receipt,
        checked_authors,
        staged,
    })
}

fn complete_commit(c: &Connection, day: &str, id: i64, lease: &str, now: DateTime<FixedOffset>,
    plan: &CompleteReadPlan) -> Result<()> {
    active(c, day, plan.run)?;
    let home_changed = home_row_raw(c, day, plan.run)?.map(|(_, raw)| raw) != plan.home_raw;
    if home_changed { anyhow::bail!("首页记录已并发更新，请回读后重新完成本单"); }
    let changed = c.execute(
        "UPDATE growth_chrome_samples SET phase='captured',receipt=?4,lease=NULL
         WHERE id=?1 AND day=?2 AND lease=?3 AND phase='profiles_pending' AND thread=?5",
        params![id, day, lease, plan.receipt.to_string(), plan.old_thread],
    )?;
    ensure!(changed == 1, "采样租约或资料进度已并发更新，请回读后重试");
    c.execute(
        "INSERT INTO growth_browser_batches VALUES(?1,?2,?3,?4,?4,?5)",
        params![day, format!("chrome-{id}"), plan.run, now.to_rfc3339(), plan.receipt.to_string()],
    )?;
    Ok(())
}

fn complete_command(app: &App, day: &str, actor: &str, id: i64, lease: &str,
    profiles: Map<String, Value>, pacing: Value, request_issues: Vec<Value>) -> Result<Value> {
    ensure!(app.daily && actor == "采集", "仅日常工作台原采集岗可操作增长素材");
    let now = local_now();
    ensure!(day == now.date_naive().to_string(), "只能为当前北京时间业务日采样");
    let plan = {
        let reader = crate::connection_read(&app.db)?;
        complete_read(&reader, app, day, id, lease, profiles, pacing, request_issues, now)?
    };
    let result = (|| -> Result<()> {
        let mut writer = crate::connection(&app.db)?;
        let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
        complete_commit(&tx, day, id, lease, now, &plan)?;
        super::finish_persist(&tx, &plan.staged)?;
        tx.commit()?;
        Ok(())
    })();
    if let Err(error) = result {
        // 临时文件独立于已提交数据库字节，失败路径只清本次未落库暂存。
        let _ = std::fs::remove_file(&plan.staged.temporary);
        return Err(error);
    }
    let at = std::time::Instant::now();
    let mut cache = profile_check_cache();
    for author in &plan.checked_authors {
        if cache.get(author).is_none_or(|(previous, _)| *previous != id) {
            cache.insert(author.clone(), (id, at));
        }
    }
    Ok(plan.receipt)
}

struct StopReadPlan {
    old_thread: Option<String>,
    phase: &'static str,
    needs_stop: bool,
    network: Value,
    receipt: Value,
    checked_authors: Vec<String>,
}

fn stop_read(c: &Connection, day: &str, id: i64, lease: &str, reason: String,
    profiles: Map<String, Value>, pacing: Value, stop_evidence: Value,
    raw_diagnostic: Value, request_issues: Vec<Value>,
    now: DateTime<FixedOffset>) -> Result<StopReadPlan> {
    let job = get(c, day, id)?;
    ensure!(
        job.lease.as_deref() == Some(lease)
            && matches!(job.phase.as_str(), "thread_pending" | "profiles_pending"),
        "没有可结束的同一采样"
    );
    let reason = stop_scope(&reason, &stop_evidence, now);
    let remote = matches!(reason, "login" | "challenge" | "forbidden" | "rate_limit");
    ensure!(
        remote || matches!(reason,
            "wrong_page" | "wrong_account" | "topic_unconfirmed" | "operator_cancelled"
                | "latest_sort_unconfirmed" | "thread_not_ready" | "browser_tab_error"
                | "account_unconfirmed" | "page_unconfirmed" | "thread_unconfirmed"
                | "loading" | "replies_unconfirmed" | "subrequest_limited"
                | "rate_limit_unconfirmed" | "original_tab_unconfirmed" | "round_closed"
                | "existing_access_stop"),
        "不识别的结束原因"
    );
    let access_stop = remote || reason == "wrong_account";
    let network = growth_access_record(&stop_evidence, reason, access_stop, now);
    let needs_stop = access_stop && active_x_follow_stop_id(c, reason)?.is_none();
    let thread = job.thread.as_deref().map(serde_json::from_str::<Value>).transpose()?;
    let mut checked_authors = Vec::new();
    let (partial, report) = if let Some(thread) = thread {
        let mut checked = recorded_profiles(&thread);
        let incoming = checked_profiles(c, &thread, job.version, profiles, now)?;
        checked_authors = incoming.keys().cloned().collect();
        merge_profiles(&mut checked, incoming);
        let report = profile_report(&thread, &checked,
            crate::growth_policy::at_version(c, job.version)?.min_samples);
        (json!(checked), report)
    } else {
        ensure!(profiles.is_empty(), "原帖未核，不能交回资料样本");
        (Value::Null, Value::Null)
    };
    let phase = if access_stop || reason == "existing_access_stop" { "access_stop" } else { "stopped" };
    let mut receipt = json!({
        "status":phase,"reason":reason,"parent_run":job.run,"thread":job.url,
        "request_pacing":pacing,"profile_report":report,"partial_profiles":partial,
        "reply_diagnostic":reply_diagnostic(&raw_diagnostic),"stop_evidence":network,
        "reply_coverage":if reason=="replies_unconfirmed"{Some("unconfirmed")}else{None},
        "finished_at":now.to_rfc3339(),"platform_actions":0
    });
    let surface = if job.phase == "profiles_pending" { "profile" } else { "thread" };
    let issues = scoped_request_issues(&request_issues, &stop_evidence, surface, now);
    if !issues.is_empty() { receipt["request_issues"] = json!(issues); }
    if let Some(notice) = visible_stop_notice(&stop_evidence) {
        receipt["visible_stop_notice"] = json!(notice);
    }
    if let Some(proof) = identity_proof_evidence(&stop_evidence) {
        receipt["identity_proof"] = proof;
    }
    Ok(StopReadPlan {
        old_thread: job.thread,
        phase,
        needs_stop,
        network,
        receipt,
        checked_authors,
    })
}

fn stop_commit(c: &Connection, day: &str, id: i64, lease: &str,
    plan: &StopReadPlan) -> Result<Value> {
    let job = get(c, day, id)?;
    ensure!(
        job.lease.as_deref() == Some(lease)
            && matches!(job.phase.as_str(), "thread_pending" | "profiles_pending"),
        "没有可结束的同一采样"
    );
    ensure!(job.thread == plan.old_thread, "资料进度已并发更新，请回读后再结束");
    if plan.needs_stop && active_x_follow_stop_id(c, plan.receipt["reason"].as_str().unwrap_or(""))?.is_none() {
        let category = match plan.receipt["stop_evidence"]["surface"].as_str() {
            Some("profile") => "x_growth_profile",
            Some("thread") => "x_growth_thread",
            _ if job.phase == "profiles_pending" => "x_growth_profile",
            _ => "x_growth_thread",
        };
        crate::browser_work::record_observed_stop(
            c, crate::relationship::ACCOUNT, 0, plan.receipt["reason"].as_str().unwrap_or(""),
            "x-follow", category, "Chrome 增长采样", &plan.network,
        )?;
    }
    let mut receipt = plan.receipt.clone();
    if plan.phase == "access_stop" {
        let stop_reason=plan.receipt["reason"].as_str().unwrap_or("");
        receipt["stop_id"] = if stop_reason=="existing_access_stop" {
            account_guard(c, "x-follow")?.and_then(|g| g["stop"]["id"].as_i64()).into()
        } else {
            active_x_follow_stop_id(c, stop_reason)?.into()
        };
    }
    let changed = c.execute(
        "UPDATE growth_chrome_samples SET phase=?3,receipt=?4,lease=NULL
         WHERE id=?1 AND day=?2 AND lease=?5 AND thread IS ?6",
        params![id, day, plan.phase, receipt.to_string(), lease, plan.old_thread],
    )?;
    ensure!(changed == 1, "采样租约或资料进度已变化，请回读后重试");
    Ok(receipt)
}

fn stop_command(app: &App, day: &str, actor: &str, id: i64, lease: &str, reason: String,
    profiles: Map<String, Value>, pacing: Value, stop_evidence: Value,
    raw_diagnostic: Value, request_issues: Vec<Value>) -> Result<Value> {
    ensure!(app.daily && actor == "采集", "仅日常工作台原采集岗可操作增长素材");
    let now = local_now();
    let plan = {
        let reader = crate::connection_read(&app.db)?;
        stop_read(&reader, day, id, lease, reason, profiles, pacing, stop_evidence,
            raw_diagnostic, request_issues, now)?
    };
    let mut writer = crate::connection(&app.db)?;
    let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let receipt = stop_commit(&tx, day, id, lease, &plan)?;
    tx.commit()?;
    let at = std::time::Instant::now();
    let mut cache = profile_check_cache();
    for author in &plan.checked_authors {
        if cache.get(author).is_none_or(|(previous, _)| *previous != id) {
            cache.insert(author.clone(), (id, at));
        }
    }
    Ok(receipt)
}

fn thread_command(app: &App, day: &str, actor: &str, id: i64, lease: &str,
    thread: Value) -> Result<Value> {
    ensure!(app.daily && actor == "采集", "仅日常工作台原采集岗可操作增长素材");
    let now = local_now();
    ensure!(day == now.date_naive().to_string(), "只能为当前北京时间业务日采样");
    let reader = crate::connection_read(&app.db)?;
    let plan = thread_read(&reader, app, day, id, lease, &thread, now)?;
    drop(reader);
    let mut writer = crate::connection(&app.db)?;
    thread_commit(&mut writer, day, id, lease, plan)
}

fn profile_progress_command(app: &App, day: &str, actor: &str, id: i64, lease: &str,
    profiles: Map<String, Value>) -> Result<Value> {
    ensure!(app.daily && actor == "采集", "仅日常工作台原采集岗可操作增长素材");
    let now = local_now();
    ensure!(day == now.date_naive().to_string(), "只能为当前北京时间业务日采样");
    let reader = crate::connection_read(&app.db)?;
    let plan = profile_progress_read(&reader, day, id, lease, profiles, now)?;
    drop(reader);
    let mut writer = crate::connection(&app.db)?;
    let response = profile_progress_commit(&mut writer, day, id, lease, &plan)?;
    drop(writer);
    let at = std::time::Instant::now();
    let mut cache = profile_check_cache();
    for author in plan.checked {
        if cache.get(&author).is_none_or(|(previous, _)| *previous != id) {
            cache.insert(author, (id, at));
        }
    }
    Ok(response)
}

struct NextCommit {
    run: i64,
    home_raw: Option<String>,
    downstream_busy: bool,
    decision: HomeDecision,
}

struct NextReadPlan {
    response: Value,
    commit: Option<NextCommit>,
}

// Next 是扩展每 30 秒乃至样本完成后立刻调用的热入口。所有大表读取、文件完整性
// 检查与候选规划先在读池完成；只有确实要刷新 growth_home_dispatch 时才短暂取写池。
// 提交前用主键级状态快照复核，发现并发变化就丢弃计划重读，不能把整个函数包进写事务。
fn legacy_access_home_shape(home:&HomeRow)->bool{
    let (phase,lease,_,_,receipt)=home;
    phase=="stopped"&&lease.is_none()
        &&receipt["source"]==HOME_URL
        &&receipt["status"]=="stopped"
        &&matches!(receipt["reason"].as_str(),Some("wrong_account"|"login"|"challenge"|"forbidden"|"rate_limit"
            |"account_stop"|"subrequest_limited"|"rate_limit_unconfirmed"))
        &&receipt["end_scope"]=="access"
        &&receipt["stop_id"].is_null()
        &&receipt["platform_actions"].as_u64()==Some(0)
        &&receipt["queued_sources"].as_u64()==Some(0)
}

fn legacy_access_home_repair_needed(c:&Connection,day:&str)->Result<bool>{
    let Some((run,_))=round(c,day)? else{return Ok(false)};
    Ok(home_row(c,day,run)?.as_ref().is_some_and(legacy_access_home_shape))
}

// Issue #353 正式恢复路径：r353 前的 access 事故行停在
// stopped+access 且无 stop_id，既不是可审停点也不可续批。这里不是后台
// 数据修补脚本，而是派单入口的幂等状态机迁移：只在原回执完整证明零平台
// 写入/零入池时，把同一批次登记为 canonical account stop；原 reason、
// end_scope、finished_at 与批次内容保留，迁移事实写回收据与告警。
fn repair_legacy_access_home(c:&Connection,day:&str,now:DateTime<FixedOffset>)->Result<bool>{
    let Some((run,_))=round(c,day)? else{return Ok(false)};
    let Some((home,_raw))=home_row_raw(c,day,run)? else{return Ok(false)};
    if !legacy_access_home_shape(&home){return Ok(false)}
    let (phase,_,_,_,mut receipt)=home;
    let batch=home_batch(&receipt);
    let reason=receipt["reason"].as_str().unwrap_or("wrong_account").to_string();
    let original_status=receipt["status"].as_str().unwrap_or("").to_string();
    let observed_at=receipt["finished_at"].as_str().map(str::to_owned)
        .unwrap_or_else(||now.to_rfc3339());
    let repair=json!({"repair":"issue_353_canonical_access_stop","repaired_at":now.to_rfc3339(),
        "original_phase":phase,"original_status":original_status,"batch":batch,
        "note":"legacy stopped+access terminal lacked stop_id; canonicalized through the audited dispatch repair path"});
    let mut record=json!({"network":{"observed_at":observed_at},"surface":"home",
        "legacy_repair":repair.clone()});
    if let Some(proof)=identity_proof_evidence(&receipt){record["identity_proof"]=proof;}
    if active_x_follow_stop_id(c,&reason)?.is_none() {
        crate::browser_work::record_observed_stop(c,crate::relationship::ACCOUNT,0,&reason,"x-follow",
            "x_growth_home","Chrome 增长首页 legacy access 修复",&record)?;
    }
    let Some(stop_id)=active_x_follow_stop_id(c,&reason)? else {
        anyhow::bail!("legacy access canonical stop creation missing")
    };
    receipt["status"]=json!("access_stop");
    receipt["stop_id"]=json!(stop_id);
    receipt["canonical_stop_repair"]=repair;
    if receipt["identity_proof"].is_null() {
        if let Some(proof)=record.get("identity_proof").cloned(){receipt["identity_proof"]=proof;}
    }
    let changed=c.execute("UPDATE growth_chrome_home SET phase='access_stop',lease=NULL,receipt=?3
        WHERE day=?1 AND task_run=?2",params![day,run,receipt.to_string()])?;
    ensure!(changed==1,"legacy access 首页批次并发变化，未执行修复");
    growth_home_alert_transition(c,day,run,Some("access"),0,&reason,"access_stop",batch,now)?;
    Ok(true)
}

fn plan_next_read(c: &Connection, app: &App, day: &str, home_refill: bool,
    now: DateTime<FixedOffset>) -> Result<NextReadPlan> {
    if let Some(stop) = guard(c)? {
        return Ok(NextReadPlan {
            response: json!({"status":"growth_dispatch","business_day":day,"home":null,"job":null,"stop":stop}),
            commit: None,
        });
    }
    let round = round(c, day)?;
    let stored_home = round.map(|(run, _)| home_row_raw(c, day, run)).transpose()?.flatten();
    let home = stored_home.as_ref().map(|(row, _)| row);
    if let Some(((run, _), record)) = round.zip(home).filter(|(_, r)| r.0 == "observing") {
        let batch = home_batch(&record.4);
        let offer = (batch == 1 || home_refill).then(|| json!({"run":run,"batch":batch}));
        return Ok(NextReadPlan {
            response: json!({"status":"growth_dispatch","business_day":day,"home":offer,
                "request_pacing":request_pacing(c)?}),
            commit: None,
        });
    }
    let pending = pending_sample(c, day)?;
    let thread_withheld = if let Some((run, _)) = round {
        let (_, follow_settings) = crate::task_parameters::follow(c)?;
        if let Some((reason, detail)) = managed_lane_hold(c, now,
            follow_settings.publish_hold_before_seconds, follow_settings.publish_hold_after_seconds)? {
            Some(json!({"reason":reason,"detail":detail}))
        } else {
            thread_api_scan_error_hold(c, day, run, now, follow_settings.technical_retry_max_seconds)?
                .map(|detail|json!({"reason":"thread_browser_tab_error_streak","detail":detail}))
        }
    } else { None };
    let job = match pending {
        Some((id, phase, run))
            if phase != "authorized" ||
                (round.map(|row| row.0) == Some(run) && guard(c)?.is_none()
                    && require_previous_consumed(c, app, day, now, Some(id)).is_ok()) =>
            Some(json!({"id":id,"phase":phase})),
        _ => None,
    };
    let job = match job {
        Some(job) if thread_withheld.is_some() && job["phase"].as_str() == Some("authorized") => None,
        other => other,
    };
    let mut commit = None;
    let offer_home = if let Some((run, _)) = round.filter(|_| job.is_none()) {
        match next_home_batch(c, app, day, run, home, home_refill, now)? {
            Some(decision) => {
                let offer = match &decision {
                    HomeDecision::Offer(batch) => Some(json!({"run":run,"batch":batch})),
                    HomeDecision::Withheld(..) => None,
                };
                commit = Some(NextCommit {
                    run,
                    home_raw: stored_home.map(|(_, raw)| raw),
                    downstream_busy: next_downstream_busy(c, day)?,
                    decision,
                });
                offer
            }
            None => None,
        }
    } else { None };
    Ok(NextReadPlan {
        response: json!({"status":"growth_dispatch","business_day":day,"job":job,"home":offer_home,
            "thread_withheld":thread_withheld,"request_pacing":request_pacing(c)?}),
        commit,
    })
}

fn next_commit_state_unchanged(c: &Connection, day: &str, candidate: &NextCommit) -> Result<bool> {
    if guard(c)?.is_some() { return Ok(false); }
    if round(c, day)?.map(|row| row.0) != Some(candidate.run) { return Ok(false); }
    let raw: Option<String> = c.query_row(
        "SELECT receipt FROM growth_chrome_home WHERE day=?1 AND task_run=?2",
        params![day, candidate.run], |r| r.get(0),
    ).optional()?;
    if raw != candidate.home_raw { return Ok(false); }
    Ok(next_downstream_busy(c, day)? == candidate.downstream_busy)
}

fn next_dispatch(app: &App, day: &str, actor: &str, home_refill: bool) -> Result<Value> {
    ensure!(app.daily && actor == "采集", "仅日常工作台原采集岗可操作增长素材");
    let now = local_now();
    ensure!(day == now.date_naive().to_string(), "只能为当前北京时间业务日采样");
    // 并发轮询只是在读池上竞争；读池有并发槽。CAS 冲突或并发写集中在短事务内
    // 重试，不占着唯一写连接扫描历史样本。多次复核仍变化时返回可重试冲突。
    for _ in 0..4 {
        let reader = crate::connection_read(&app.db)?;
        let repair_needed=legacy_access_home_repair_needed(&reader,day)?;
        drop(reader);
        if repair_needed {
            let mut writer = crate::connection(&app.db)?;
            let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if repair_legacy_access_home(&tx,day,now)? {
                tx.commit()?;
                continue;
            }
            tx.rollback()?;
        }
        let reader = crate::connection_read(&app.db)?;
        let plan = plan_next_read(&reader, app, day, home_refill, now)?;
        let Some(candidate) = plan.commit else { return Ok(plan.response); };
        drop(reader);
        let mut writer = crate::connection(&app.db)?;
        let tx = writer.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !next_commit_state_unchanged(&tx, day, &candidate)? {
            tx.rollback()?;
            continue;
        }
        record_home_dispatch(&tx, day, candidate.run, &candidate.decision, now)?;
        tx.commit()?;
        return Ok(plan.response);
    }
    anyhow::bail!("增长派单状态正在并发变化，请按原轮询重试")
}

pub(super) fn apply(app: &App, day: &str, actor: &str, input: Input) -> ApiResult<Value> {
    let result = match input {
        Input::Next { home_refill } => next_dispatch(app, day, actor, home_refill),
        Input::Check { id, lease } => crate::connection_read(&app.db).and_then(|c| {
            ensure!(app.daily && actor == "采集", "仅日常工作台原采集岗可操作增长素材");
            check_read(&c, day, id, &lease, local_now())
        }),
        Input::ThreadPreview { id, lease, thread } => crate::connection_read(&app.db).and_then(|c| {
            ensure!(app.daily && actor == "采集", "仅日常工作台原采集岗可操作增长素材");
            thread_preview_read(&c, app, day, id, &lease, &thread, local_now())
        }),
        Input::HomeCheck { run, lease, batch } => crate::connection_read(&app.db).and_then(|c| {
            ensure!(app.daily && actor == "采集", "仅日常工作台原采集岗可操作增长素材");
            home_check_read(&c, app, day, run, &lease, batch, local_now())
        }),
        Input::Thread { id, lease, thread } => thread_command(app, day, actor, id, &lease, thread),
        Input::ProfileProgress { id, lease, profiles } =>
            profile_progress_command(app, day, actor, id, &lease, profiles),
        Input::Complete { id, lease, profiles, pacing, request_issues } =>
            complete_command(app, day, actor, id, &lease, profiles, pacing, request_issues),
        Input::Stop { id, lease, reason, profiles, pacing, stop_evidence,
            reply_diagnostic, request_issues } =>
            stop_command(app, day, actor, id, &lease, reason, profiles, pacing, stop_evidence,
                reply_diagnostic, request_issues),
        Input::Status => crate::connection_read(&app.db).and_then(|c| read(&c, day)),
        other => apply_inner(app, day, actor, other),
    };
    match result {
        Ok(value) => Ok(value),
        Err(error) if crate::pool::is_write_overload(&error) => Err(error.into()),
        Err(error) => Err(invalid(StatusCode::CONFLICT, &error.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::{process_home_shadow, schema};
    use chrono::{FixedOffset, Utc};
    use rusqlite::{params, Connection, OptionalExtension};

    #[test]
    fn paired_status_probe_uses_extension_pairing_without_granting_host_writes() {
        let status = super::Input::Status;
        assert!(status.paired(), "installed r148 extension uses Status after restart");
        assert!(!super::Input::Authorize {
            source_url: String::new(), approval_reference: String::new()
        }.paired());
        assert!(!super::Input::Close { id: 1 }.paired());
    }
    use serde_json::{json, Map, Value};
    use crate::growth_policy::GrowthPolicy;

    fn shadow_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE growth_browser_threads(post_id TEXT PRIMARY KEY, day TEXT);
            CREATE TABLE growth_browser_observations(id INTEGER PRIMARY KEY, body TEXT);
            CREATE TABLE relationship_rounds(id INTEGER PRIMARY KEY, body TEXT);").unwrap();
        schema(&db).unwrap();
        db
    }

    fn now() -> chrono::DateTime<FixedOffset> {
        Utc::now().with_timezone(&FixedOffset::east_opt(8 * 3600).unwrap())
    }

    fn batch(candidates: Vec<Value>) -> Value {
        json!({
            "op": "HomeTimeline", "status": 200, "bytes": 350000, "entries": 37,
            "post_entries": candidates.len(), "promoted": 2, "malformed": 1,
            "duplicates": 0, "candidates": candidates,
        })
    }

    fn candidate(post: &str, handle: &str, text: &str) -> Value {
        json!({"url": format!("https://x.com/{}/status/{}", handle, post), "text": text})
    }

    fn shadow(batches: Vec<Value>) -> Value {
        json!({"batches": batches, "template": null})
    }

    fn count_samples(db: &Connection) -> i64 {
        db.query_row("SELECT COUNT(*) FROM growth_chrome_samples", [], |r| r.get(0)).unwrap()
    }

    fn shadow_row(db: &Connection) -> (i64, i64, i64, i64, i64, i64, i64, String) {
        db.query_row("SELECT hydration_batches,entries_total,post_entries,candidates,inserted,
            filtered_topic,filtered_used,termination_reason FROM growth_chrome_home_shadow LIMIT 1",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?))).unwrap()
    }

    #[test]
    fn reply_diagnostic_preserves_bounded_api_scan_failure_evidence() {
        let long="x".repeat(700);
        let raw=json!({"viewports":[],"api_scan":{
            "rounds":1,"last":"browser_tab_error","ssr":{"source":null,"html_bytes":0,"error":"timeout"},
            "failure":{"stage":"injection","expected_url":"https://x.com/alice/status/123456789012345678",
                "tab_id":123,"window_id":456,"document":"doc","opened_document":"opened",
                "error":{"name":"Error","message":"script_injection_timeout","code":"script_injection_timeout",
                    "phase":"growth_api_scan","budget_ms":17300},
                "tab":{"url":"https://x.com/alice/status/123456789012345678?sort_replies=recency",
                    "status":"complete","active":false,"window_id":456},
                "active_tab":{"id":99,"url":"https://x.com/compose/post","is_scan_tab":false,
                    "ledger":{"lane":"x-thread","key":"12418"}},
                "long":long}}});
        let out=super::reply_diagnostic(&raw);
        assert_eq!(out["api_scan"]["last"],"browser_tab_error");
        assert_eq!(out["api_scan"]["failure"]["error"]["code"],"script_injection_timeout");
        assert_eq!(out["api_scan"]["failure"]["tab"]["status"],"complete");
        assert_eq!(out["api_scan"]["failure"]["active_tab"]["ledger"]["lane"],"x-thread");
        assert!(out["api_scan"]["failure"]["long"].as_str().unwrap().contains("truncated"));
    }

    fn insert_thread_sample(db:&Connection,id:i64,phase:&str,reason:&str,finished:&str,with_api:bool){
        let diagnostic=if with_api{json!({"rounds":1,"last":"browser_tab_error","failure":{"error":{"code":"script_injection_timeout"}}})}else{Value::Null};
        let receipt=json!({"reason":reason,"finished_at":finished,"reply_diagnostic":{"api_scan":diagnostic}});
        db.execute("INSERT INTO growth_chrome_samples(id,day,task_run,policy_version,source_id,source_url,
            authorizer,approval_reference,authorized_at,phase,receipt)
            VALUES(?1,'2026-12-29',186,3,?2,?3,'shadow-hydration','passive_hydration_only',?4,?5,?6)",
            params![id,format!("post-{id}"),format!("https://x.com/a/status/{id}"),finished,phase,receipt.to_string()]).unwrap();
    }

    #[test]
    fn publish_lane_hold_covers_due_preparing_unknown_and_recently_published() {
        let db=shadow_db();
        db.execute_batch("CREATE TABLE browser_extension_jobs(id INTEGER PRIMARY KEY,purpose TEXT,state TEXT,
            due_at TEXT,deadline TEXT,claimed_at TEXT,intent_at TEXT,receipt TEXT);").unwrap();
        let at=now();
        let due=(at+chrono::Duration::minutes(4)).to_rfc3339();
        db.execute("INSERT INTO browser_extension_jobs(id,purpose,state,due_at) VALUES(1,'publish','queued',?1)",[&due]).unwrap();
        assert_eq!(super::publish_lane_hold(&db,at,300,60).unwrap().unwrap()["job_id"],1);
        db.execute("UPDATE browser_extension_jobs SET due_at=?1 WHERE id=1",
            [&(at+chrono::Duration::minutes(6)).to_rfc3339()]).unwrap();
        assert!(super::publish_lane_hold(&db,at,300,60).unwrap().is_none());
        db.execute("UPDATE browser_extension_jobs SET state='preparing',due_at=NULL,deadline=?1 WHERE id=1",
            [&(at+chrono::Duration::minutes(30)).to_rfc3339()]).unwrap();
        assert!(super::publish_lane_hold(&db,at,300,60).unwrap().is_some());
        db.execute("UPDATE browser_extension_jobs SET state='unknown',deadline=?1 WHERE id=1",
            [&(at-chrono::Duration::minutes(1)).to_rfc3339()]).unwrap();
        assert!(super::publish_lane_hold(&db,at,300,60).unwrap().is_none(),
            "deadline expired stale unknown rows are accounting risk, not live lane occupancy");
        db.execute("UPDATE browser_extension_jobs SET state='preparing',deadline=?1 WHERE id=1",
            [&(at+chrono::Duration::minutes(30)).to_rfc3339()]).unwrap();
        db.execute("UPDATE browser_extension_jobs SET state='confirmed',intent_at=?1,receipt=?2 WHERE id=1",
            params![(at-chrono::Duration::seconds(90)).to_rfc3339(),
                json!({"published_at":(at-chrono::Duration::seconds(30)).to_rfc3339()}).to_string()]).unwrap();
        assert!(super::publish_lane_hold(&db,at,300,60).unwrap().is_some());
        db.execute("UPDATE browser_extension_jobs SET receipt=?1 WHERE id=1",
            [json!({"published_at":(at-chrono::Duration::seconds(90)).to_rfc3339()}).to_string()]).unwrap();
        assert!(super::publish_lane_hold(&db,at,300,60).unwrap().is_none());
    }

    #[test]
    fn x_thread_lane_hold_uses_fresh_valid_worker_active_telemetry() {
        let db=shadow_db();
        db.execute_batch("CREATE TABLE browser_extension_runtime(build_id TEXT,engine TEXT,last_seen_at TEXT,diagnostics TEXT);").unwrap();
        let at=now();
        let diagnostics=json!({"x_thread_transport":{"active":{"release_id":2,"task":12418,"index":1,
            "state":"reconcile","at":at.to_rfc3339()}}});
        db.execute("INSERT INTO browser_extension_runtime VALUES('b','chrome',?1,?2)",
            params![(at-chrono::Duration::seconds(20)).to_rfc3339(),diagnostics.to_string()]).unwrap();
        let hold=super::x_thread_lane_hold(&db,at).unwrap().unwrap();
        assert_eq!(hold["release_id"],2);
        db.execute("UPDATE browser_extension_runtime SET last_seen_at=?1",
            [&(at-chrono::Duration::seconds(180)).to_rfc3339()]).unwrap();
        assert!(super::x_thread_lane_hold(&db,at).unwrap().is_none());
    }

    #[test]
    fn thread_api_scan_error_streak_holds_then_allows_probe_after_cooldown() {
        let db=shadow_db();
        let at=now();
        for id in 1..=3 {
            insert_thread_sample(&db,id,"stopped","browser_tab_error",
                &(at-chrono::Duration::seconds(30+id)).to_rfc3339(),true);
        }
        let hold=super::thread_api_scan_error_hold(&db,"2026-12-29",186,at,1800).unwrap().unwrap();
        assert_eq!(hold["streak"],3);
        insert_thread_sample(&db,4,"captured","",&at.to_rfc3339(),false);
        assert!(super::thread_api_scan_error_hold(&db,"2026-12-29",186,at,1800).unwrap().is_none(),
            "captured probe breaks the technical streak");
    }

    #[test]
    fn thread_api_scan_error_streak_ignores_legacy_evidenceless_and_expired_cooldown() {
        let db=shadow_db();
        let at=now();
        for id in 1..=3 {
            insert_thread_sample(&db,id,"stopped","browser_tab_error",
                &(at-chrono::Duration::seconds(id)).to_rfc3339(),false);
        }
        assert!(super::thread_api_scan_error_hold(&db,"2026-12-29",186,at,1800).unwrap().is_none(),
            "pre-fix rows without api_scan evidence must not block the first post-fix probe");
        db.execute("DELETE FROM growth_chrome_samples",[]).unwrap();
        for id in 1..=3 {
            insert_thread_sample(&db,id,"stopped","browser_tab_error",
                &(at-chrono::Duration::seconds(1900+id)).to_rfc3339(),true);
        }
        assert!(super::thread_api_scan_error_hold(&db,"2026-12-29",186,at,1800).unwrap().is_none(),
            "cooldown expiry permits exactly one new probe");
    }

    #[test]
    fn happy_path_inserts_topic_candidates() {
        let db = shadow_db();
        let drain = shadow(vec![batch(vec![
            candidate("1111111111111111", "alice", "这个 AI 模型真的越来越强"),
            candidate("2222222222222222", "bob", "今天天气不错适合出门散步"),
        ])]);
        let done = process_home_shadow(&db, "2026-12-09", 1, 0, 7, 9, 1, &drain,
            &GrowthPolicy::default(), now()).unwrap();
        assert!(done);
        assert_eq!(count_samples(&db), 1);
        let frozen_version: i64 = db.query_row(
            "SELECT json_extract(receipt,'$.parameter_version') FROM growth_chrome_samples", [], |r| r.get(0)).unwrap();
        assert_eq!(frozen_version, 9, "shadow 入池样本必须冻结本批参数版本");
        let row = shadow_row(&db);
        assert_eq!(row.0, 1);
        assert_eq!(row.1, 37);
        assert_eq!(row.2, 2);
        assert_eq!(row.3, 2, "candidates 计解析层去重后候选");
        assert_eq!(row.4, 1, "只有话题匹配的入池");
        assert_eq!(row.5, 1, "非话题进 filtered_topic");
        assert_eq!(row.7, "passive_hydration_only");
        let (authorizer, reference): (String, String) = db.query_row(
            "SELECT authorizer, approval_reference FROM growth_chrome_samples", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(authorizer, "shadow-hydration");
        assert_eq!(reference, "passive_hydration_only");
    }

    #[test]
    fn self_post_and_used_and_duplicate_filtered() {
        let db = shadow_db();
        // 已使用：预置一条 samples 行占据 post 2222222222222222
        db.execute("INSERT INTO growth_chrome_samples(day,task_run,policy_version,source_id,source_url,
            authorizer,approval_reference,authorized_at,phase) VALUES('2026-12-09',1,0,'2222222222222222',
            'https://x.com/bob/status/2222222222222222','工作台关注班','原班首页自动发现','t','authorized')", []).unwrap();
        let drain = shadow(vec![batch(vec![
            candidate("1111111111111111", "ymtuanlive", "自己的 AI 帖"),
            candidate("2222222222222222", "bob", "AI 已使用帖"),
            candidate("3333333333333333", "carol", "AI 新帖候选"),
            candidate("3333333333333333", "carol", "AI 新帖候选"),
        ])]);
        let done = process_home_shadow(&db, "2026-12-09", 1, 0, 7, 0, 1, &drain,
            &GrowthPolicy::default(), now()).unwrap();
        assert!(done);
        assert_eq!(count_samples(&db), 2, "预置 1 + 新入池 1");
        let row = shadow_row(&db);
        assert_eq!(row.4, 1, "inserted=1");
        let fself: i64 = db.query_row("SELECT filtered_self FROM growth_chrome_home_shadow LIMIT 1", [], |r| r.get(0)).unwrap();
        let fuse: i64 = row.6;
        let fdupe: i64 = db.query_row("SELECT duplicate_skipped FROM growth_chrome_home_shadow LIMIT 1", [], |r| r.get(0)).unwrap();
        assert_eq!(fself, 1);
        assert_eq!(fuse, 1);
        assert_eq!(fdupe, 1, "drain 内重复帖 id 被服务端再去重");
    }

    #[test]
    fn empty_batches_rejected_as_malformed() {
        let db = shadow_db();
        let done = process_home_shadow(&db, "2026-12-09", 1, 0, 7, 0, 1, &json!({"batches": []}),
            &GrowthPolicy::default(), now()).unwrap();
        assert!(!done, "空 drain 整体跳过");
        let rows: i64 = db.query_row("SELECT COUNT(*) FROM growth_chrome_home_shadow", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn malformed_candidate_shapes_skipped_not_fatal() {
        let db = shadow_db();
        let drain = shadow(vec![batch(vec![
            json!({"url": "not-a-post-url", "text": "AI 坏形状"}),
            json!({"text": "缺 url"}),
            candidate("4444444444444444", "dave", "AI 正常候选"),
        ])]);
        let done = process_home_shadow(&db, "2026-12-09", 1, 0, 7, 0, 1, &drain,
            &GrowthPolicy::default(), now()).unwrap();
        assert!(done);
        assert_eq!(count_samples(&db), 1);
        let malformed: i64 = db.query_row("SELECT malformed_skipped FROM growth_chrome_home_shadow LIMIT 1",
            [], |r| r.get(0)).unwrap();
        assert_eq!(malformed, 2 + 1, "批次层 malformed 1 + 候选层坏形状 2");
    }

    #[test]
    fn capacity_overflow_rejected() {
        let db = shadow_db();
        let mut big = Vec::new();
        for i in 0..81 {
            big.push(candidate(&format!("{:016}", 5000000000000000u64 + i), "eve", "AI"));
        }
        let drain = shadow(vec![batch(big)]);
        let done = process_home_shadow(&db, "2026-12-09", 1, 0, 7, 0, 1, &drain,
            &GrowthPolicy::default(), now()).unwrap();
        assert!(!done, "单批 >80 候选整体跳过");
    }

    #[test]
    fn template_url_recorded_in_detail() {
        let db = shadow_db();
        let mut drain = shadow(vec![batch(vec![candidate("6666666666666666", "fred", "AI")])]);
        drain["template"] = json!({"op": "HomeTimeline", "url": "https://x.com/i/api/graphql/abc/HomeTimeline?variables=%7B%22cursor%22%3A%22x%22%7D", "observed_at": 1});
        let done = process_home_shadow(&db, "2026-12-09", 1, 0, 7, 0, 1, &drain,
            &GrowthPolicy::default(), now()).unwrap();
        assert!(done);
        let detail: String = db.query_row("SELECT batches_detail FROM growth_chrome_home_shadow LIMIT 1", [], |r| r.get(0)).unwrap();
        assert!(detail.contains("template"), "分页模板 URL 留档进 detail");
    }

    #[test]
    fn parse_failed_marker_batch_recorded() {
        // CTO 签发硬条件 2（msg_1330bd3008fa）：parse_failed 标记批次无候选
        // entries=0 malformed=1，沿用既有畸形计数域落账，batches_detail 留骨架。
        let db = shadow_db();
        let marker = json!({
            "op": "HomeTimeline", "status": 200, "bytes": 90000, "entries": 0,
            "post_entries": 0, "promoted": 0, "malformed": 1, "duplicates": 0,
            "parse_failed": true, "candidates": [],
        });
        let drain = shadow(vec![marker]);
        let done = process_home_shadow(&db, "2026-12-09", 1, 0, 7, 0, 1, &drain,
            &GrowthPolicy::default(), now()).unwrap();
        assert!(done, "parse_failed 标记批次是合法批次形状必须落账");
        let (hyd, malformed, entries): (i64, i64, i64) = db.query_row(
            "SELECT hydration_batches, malformed_skipped, entries_total FROM growth_chrome_home_shadow LIMIT 1",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!((hyd, malformed, entries), (1, 1, 0));
        let detail: String = db.query_row("SELECT batches_detail FROM growth_chrome_home_shadow LIMIT 1",
            [], |r| r.get(0)).unwrap();
        assert!(detail.contains("\"parse_failed\":true"), "detail 留 parse_failed 骨架: {}", detail);
        assert_eq!(count_samples(&db), 0, "标记批次零候选不入池");
    }

    #[test]
    fn home_scan_input_deserializes_shadow() {
        // 载荷形状即生产接线形状：shadow 随 home_scan 捎带；旧载荷无 shadow
        // 字段也必须照常反序列化（换装窗口期扩展与服务端版本交错的兼容）。
        let with: super::Input = serde_json::from_value(json!({
            "action": "home_scan", "run": 1, "lease": "x", "viewport": 1,
            "roots": [], "shadow": {"batches": [{"op": "HomeTimeline"}], "template": null},
        })).unwrap();
        if let super::Input::HomeScan { shadow, .. } = with {
            assert!(shadow["batches"].is_array());
        } else { panic!("variant mismatch") }
        let without: super::Input = serde_json::from_value(json!({
            "action": "home_scan", "run": 1, "lease": "x", "viewport": 1, "roots": [],
        })).unwrap();
        if let super::Input::HomeScan { shadow, .. } = without {
            assert!(shadow.is_null());
        } else { panic!("variant mismatch") }
    }

    #[test]
    fn home_opening_passes_forensics_fields_through() {
        // 12-21 forensics 透传重构回归：detail 取证字段（refreshes/grace_ms/
        // census/document_id）必须原样上行不再被六键白名单剥掉；stage/elapsed_ms
        // 校验保留，超限字段截断并如实标注。
        let raw=json!([
            {"stage":"hydration_refresh","elapsed_ms":45200,"route":"x_home","pending":"none",
             "document":"target","status":"loading","refresh":1,"of":4,"timed_out":"load_cap"},
            {"stage":"hydration_retries_exhausted","elapsed_ms":130523,"route":"x_home",
             "pending":"none","document":"none","status":"complete",
             "refreshes":3,"grace_ms":30000,
             "census":{"articles":0,"mains":1,"navAnchors":14,"testids":0,"identity":{"verdict":"confirmed"}}},
            {"stage":"bogus_stage","elapsed_ms":1},
            {"stage":"probe","elapsed_ms":999999},
            {"stage":"probe","elapsed_ms":100,"big":"x".repeat(5000)}
        ]);
        let out=super::home_opening(&raw);
        assert_eq!(out.len(),3,"stage/elapsed_ms 校验仍过滤非法事件");
        assert_eq!(out[0]["stage"],"hydration_refresh");
        assert_eq!(out[0]["refresh"],1);
        assert_eq!(out[0]["timed_out"],"load_cap");
        assert_eq!(out[1]["refreshes"],3);
        assert_eq!(out[1]["grace_ms"],30000);
        assert_eq!(out[1]["census"]["articles"],0);
        assert_eq!(out[1]["census"]["identity"]["verdict"],"confirmed");
        // 透传不再做 route/document/status 枚举过滤——原样上行
        assert_eq!(out[0]["document"],"target");
        assert_eq!(out[0]["status"],"loading");
        // 超限字段截断+如实标注
        let big=out[2]["big"].as_str().unwrap();
        assert!(big.contains("[truncated"),"超限字符串应截断标注: {:.60}",big);
        assert_eq!(out[2]["_truncated_fields"],json!(["big"]));
    }

    #[test]
    fn hot_growth_queries_use_index_search_without_table_scan_or_sort() {
        let db = shadow_db();
        schema(&db).unwrap(); // 幂等：已有索引时不重建
        db.execute_batch("CREATE TABLE relationship_follow_queue(
            task INTEGER PRIMARY KEY, day TEXT NOT NULL, state TEXT NOT NULL, finished_at TEXT);
            CREATE INDEX relationship_follow_day_state
                ON relationship_follow_queue(day,state,task);").unwrap();
        let plans = |sql: &str, args: &[&dyn rusqlite::ToSql]| {
            let mut q = db.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            let rows = q.query_map(args, |r| r.get::<_, String>(3)).unwrap();
            rows.collect::<rusqlite::Result<Vec<_>>>().unwrap().join("\n")
        };
        for phase in ["authorized", "profiles_pending", "thread_pending"] {
            let plan = plans(
                "SELECT id,phase,task_run FROM growth_chrome_samples
                 WHERE day=?1 AND phase=?2 ORDER BY id LIMIT 1",
                &[&"2026-12-23", &phase],
            );
            assert!(plan.contains("SEARCH growth_chrome_samples USING INDEX growth_chrome_samples_day_phase_id"), "{phase}: {plan}");
            assert!(!plan.contains("SCAN growth_chrome_samples"), "{phase}: {plan}");
            assert!(!plan.contains("TEMP B-TREE"), "{phase}: {plan}");
        }
        let busy = plans(
            "SELECT EXISTS(
                SELECT 1 FROM growth_chrome_samples WHERE day=?1 AND phase IN ('authorized','thread_pending','profiles_pending')
                UNION ALL SELECT 1 FROM relationship_follow_queue WHERE day=?1 AND state IN ('queued','leased'))",
            &[&"2026-12-23"],
        );
        assert!(busy.contains("SEARCH growth_chrome_samples USING COVERING INDEX growth_chrome_samples_day_phase_id"), "{busy}");
        assert!(busy.contains("SEARCH relationship_follow_queue USING COVERING INDEX relationship_follow_day_state"), "{busy}");
        assert!(!busy.contains("SCAN growth_chrome_samples"), "{busy}");
        assert!(!busy.contains("SCAN relationship_follow_queue"), "{busy}");
        let last = plans(
            "SELECT json_extract(receipt,'$.finished_at') FROM growth_chrome_samples
             WHERE day=?1 AND task_run=?2",
            &[&"2026-12-23", &151i64],
        );
        assert!(last.contains("SEARCH growth_chrome_samples USING INDEX growth_chrome_samples_day_run"), "{last}");
        assert!(!last.contains("SCAN growth_chrome_samples"), "{last}");
        assert!(!last.contains("TEMP B-TREE"), "{last}");
        let sample_last = plans(
            "SELECT json_extract(receipt,'$.finished_at') FROM growth_chrome_samples
             WHERE day=?1 AND task_run=?2", &[&"2026-12-23", &151i64]);
        assert!(sample_last.contains("SEARCH growth_chrome_samples USING INDEX growth_chrome_samples_day_run"));
        assert!(!sample_last.contains("SCAN growth_chrome_samples"));
        assert!(!sample_last.contains("TEMP B-TREE"));
        let follow_last = plans(
            "SELECT finished_at FROM relationship_follow_queue WHERE day=?1", &[&"2026-12-23"]);
        assert!(follow_last.contains("SEARCH relationship_follow_queue USING INDEX relationship_follow_day_state"));
        assert!(!follow_last.contains("SCAN relationship_follow_queue"));
        assert!(!follow_last.contains("TEMP B-TREE"));
    }

    #[test]
    fn pending_sample_preserves_authorized_priority_then_id_order() {
        let db = shadow_db();
        let insert = |id: i64, phase: &str| {
            db.execute("INSERT INTO growth_chrome_samples
                (id,day,task_run,policy_version,source_id,source_url,authorizer,approval_reference,authorized_at,phase)
                VALUES(?1,'2026-12-23',151,1,?2,'https://x.com/a/status/'||?2,'a','b','t',?3)",
                rusqlite::params![id, format!("source-{id}"), phase]).unwrap();
        };
        insert(1, "thread_pending");
        insert(4, "profiles_pending");
        assert_eq!(super::pending_sample(&db, "2026-12-23").unwrap().unwrap().0, 1,
            "非 authorized 两档仍按最小 id");
        insert(8, "authorized");
        let chosen = super::pending_sample(&db, "2026-12-23").unwrap().unwrap();
        assert_eq!((chosen.0, chosen.1.as_str()), (8, "authorized"),
            "authorized 始终优先于更小 id 的其他档");
    }

    #[test]
    fn next_polling_and_writes_share_real_pools_without_lock_or_duplicate_claim() {
        use rusqlite::params;
        use std::path::PathBuf;
        use std::sync::Arc;
        use std::time::Instant;
        let suffix = format!("{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos());
        let dir = std::env::temp_dir().join(format!("ym-growthtx-{suffix}"));
        let reader = dir.join("reader");
        std::fs::create_dir_all(reader.join(".scratch")).unwrap();
        let db = dir.join("ops.sqlite3");
        let setup = Connection::open(&db).unwrap();
        setup.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        crate::work_handoffs::schema(&setup).unwrap();
        crate::browser_work::schema(&setup).unwrap();
        crate::relationship::schema(&setup).unwrap();
        crate::browser_routing::schema(&setup).unwrap();
        crate::task_admin::schema(&setup).unwrap();
        crate::task_parameters::schema(&setup).unwrap();
        crate::growth_policy::schema(&setup).unwrap();
        super::super::schema(&setup).unwrap();
        let day = super::local_now().date_naive().to_string();
        let now = super::local_now().to_rfc3339();
        setup.execute_batch("CREATE TABLE probe_writes(v INTEGER NOT NULL); INSERT INTO probe_writes VALUES(0);").unwrap();
        setup.execute(
            "INSERT INTO task_configs(task,enabled,at,version,effective_at) VALUES('relationship_follow',1,?1,1,?1)",
            [&now],
        ).unwrap();
        setup.execute(
            "INSERT INTO task_runs(id,task,slot_day,business_day,due,version,enabled,status,started,finished,reason,body)
             VALUES(7001,'relationship_follow',?1,?1,?1,1,1,'success',?2,?2,'test','{\"strategy_version\":1}')",
            params![day, now],
        ).unwrap();
        setup.execute_batch(&format!(
            "INSERT INTO desktop_browser_preferences VALUES('x-follow','chrome','{now}');
             INSERT INTO desktop_browser_identities VALUES('x-follow','test-instance','test-profile',
                 'isolated://chrome/managed-profile','yangmao-ops','{now}');
             INSERT INTO growth_chrome_home(day,task_run,policy_version,phase,lease,started_at,receipt)
                 VALUES('{day}',7001,1,'authorized',NULL,'{now}','{{}}');"
        )).unwrap();
        drop(setup);
        let app = Arc::new(crate::App {
            db: db.clone(), assets: PathBuf::from("assets"), docs: PathBuf::from("docs"),
            reader: reader.clone(), port: 8774, daily: true, host_control: None,
            task_clock: false, video_clock: false, video_bili_chrome: false,
            video_x_live: false, video_creator_live: false, growth_observer: false,
            relationship_legacy_baseline: false, x_dispatch_fixture: false,
            x_short_live: false, w1: crate::morning_w1::Execution::Disabled,
            w1_busy: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            forum_w2_native: false,
            round_source_busy: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            firefox_observer: None,
            observed_firefox: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shared_metrics: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            observation_clock: None, plugin_root: PathBuf::from("plugins"),
            plugin_runtime: Default::default(), isolated_api: false, installed: None,
            reader_bundle: None, updater: None,
        });
        let next_samples = Arc::new(std::sync::Mutex::new(Vec::<f64>::new()));
        let write_samples = Arc::new(std::sync::Mutex::new(Vec::<f64>::new()));
        std::thread::scope(|scope| {
            for _ in 0..16 {
                let app = app.clone();
                let day = day.clone();
                let next_samples = next_samples.clone();
                let write_samples = write_samples.clone();
                let db = db.clone();
                scope.spawn(move || {
                    crate::pool::enter_write_role();
                    for i in 0..30 {
                        let started = Instant::now();
                        let value = super::apply(&app, &day, "采集", super::Input::Next { home_refill: false })
                            .unwrap_or_else(|e| panic!("Next failed: {e:?}"));
                        next_samples.lock().unwrap().push(started.elapsed().as_secs_f64() * 1000.);
                        assert_eq!(value["status"], "growth_dispatch");
                        if i % 3 == 0 {
                            let started = Instant::now();
                            let mut c = crate::connection(&db).unwrap();
                            let tx = c.transaction().unwrap();
                            tx.execute("UPDATE probe_writes SET v=v+1", []).unwrap();
                            tx.commit().unwrap();
                            write_samples.lock().unwrap().push(started.elapsed().as_secs_f64() * 1000.);
                        }
                    }
                });
            }
        });
        let c = crate::connection(&db).unwrap();
        let dispatch_rows: i64 = c.query_row("SELECT COUNT(*) FROM growth_home_dispatch", [], |r| r.get(0)).unwrap();
        let writes: i64 = c.query_row("SELECT v FROM probe_writes", [], |r| r.get(0)).unwrap();
        c.execute(
            "INSERT INTO growth_chrome_samples
             (id,day,task_run,policy_version,source_id,source_url,authorizer,approval_reference,authorized_at,phase)
             VALUES(8101,?1,7001,1,'source-8101','https://x.com/a/status/1234567890123456','a','b',?2,'authorized')",
            params![day, now],
        ).unwrap();
        drop(c);
        let claim_results = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        std::thread::scope(|scope| {
            for _ in 0..16 {
                let app = app.clone();
                let day = day.clone();
                let results = claim_results.clone();
                scope.spawn(move || {
                    crate::pool::enter_write_role();
                    let result = super::apply(&app, &day, "采集", super::Input::Claim { id: 8101 });
                    results.lock().unwrap().push(match result {
                        Ok(v) => v,
                        Err(e) => json!({"error": format!("{e:?}")}),
                    });
                });
            }
        });
        let results = claim_results.lock().unwrap();
        assert_eq!(results.iter().filter(|v| v["status"] == "thread_pending").count(), 1, "{results:?}");
        assert_eq!(results.iter().filter(|v| v["status"] == "observation_already_claimed").count(), 15, "{results:?}");
        assert_eq!(dispatch_rows, 1);
        assert_eq!(writes, 16 * 10);
        let after = crate::pool::health();
        assert_eq!(after["write_fallbacks"], 0);
        let mut lat = next_samples.lock().unwrap().clone();
        lat.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let p = |v: &[f64], q: f64| v[((v.len() - 1) as f64 * q).round() as usize];
        let mut wlat = write_samples.lock().unwrap().clone();
        wlat.sort_by(|a, b| a.partial_cmp(b).unwrap());
        eprintln!("growthtx stress Next n={} p50={:.3}ms p95={:.3}ms max={:.3}ms writes={} write_p50={:.3}ms write_p95={:.3}ms write_max={:.3}ms overload={}",
            lat.len(), p(&lat, 0.50), p(&lat, 0.95), p(&lat, 1.0), writes,
            p(&wlat, 0.50), p(&wlat, 0.95), p(&wlat, 1.0), after["write_overloads"]);
    }

    #[test]
    fn home_refill_offer_ignores_exhausted_follow_daily_budget() {
        let nonce=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root=std::env::temp_dir().join(format!("ym-growth-budget-{}-{nonce}",std::process::id()));
        let db=root.join("ops.sqlite3");
        let reader=root.join("reader");
        std::fs::create_dir_all(reader.join(".scratch")).unwrap();
        drop(crate::connection(&db).unwrap());
        {
            let legacy=Connection::open(reader.join(".scratch/x_executor.sqlite3")).unwrap();
            legacy.execute_batch(
                "CREATE TABLE follow_action(id INTEGER PRIMARY KEY,verdict TEXT,button_id TEXT,
                    handle TEXT,pressed_at REAL);").unwrap();
        }
        let now=super::local_now();
        let day=now.date_naive().to_string();
        let at=now.to_rfc3339();
        let started=(now-chrono::Duration::minutes(10)).to_rfc3339();
        let finished=(now-chrono::Duration::minutes(5)).to_rfc3339();
        let spent_at=(now-chrono::Duration::seconds(30)).to_rfc3339();
        {
            let c=crate::connection(&db).unwrap();
            c.execute(
                "INSERT INTO task_configs(task,enabled,at,version,effective_at)
                 VALUES('relationship_follow',1,?1,3,?1)",[&at]).unwrap();
            c.execute(
                "INSERT INTO task_parameter_versions(task,version,saved_at,actor,reason,body)
                 VALUES('relationship_follow',7,?1,'CEO','test',?2)",
                rusqlite::params![at,json!({"daily_limit":1,"rolling_hour_limit":1,
                    "empty_discovery_min_seconds":55,"empty_discovery_max_seconds":90,
                    "manual_gap_min_seconds":1,"manual_gap_max_seconds":1}).to_string()]).unwrap();
            c.execute(
                "INSERT INTO task_runs(id,task,slot_day,business_day,due,version,enabled,status,started,finished,reason,body)
                 VALUES(7001,'relationship_follow',?1,?1,?1,1,1,'success',?2,?2,'test','{\"strategy_version\":1}')",
                rusqlite::params![day,at]).unwrap();
            c.execute_batch(&format!(
                "INSERT INTO desktop_browser_preferences VALUES('x-follow','chrome','{at}');
                 INSERT INTO desktop_browser_identities VALUES('x-follow','test-instance','test-profile',
                     'isolated://chrome/managed-profile','yangmao-ops','{at}');"
            )).unwrap();
            c.execute(
                "INSERT INTO role_work(id,day,request_key,kind,title,brief,dispatcher,assignee,recipient,state,created_at)
                 VALUES(9709,?1,'r9709','relationship','已用额度','测试','工作台日历','采集','采集','received',?2)",
                rusqlite::params![day,at]).unwrap();
            c.execute(
                "INSERT INTO relationship_manual_actions(task,account,target,intent,actor,uid,prepared_at,before_state,decision_evidence,confirmed_at)
                 VALUES(9709,?1,'spenttarget','follow_candidate','采集','555555',?2,'{}','{}',?2)",
                rusqlite::params![crate::relationship::ACCOUNT,spent_at]).unwrap();
        }
        let c=crate::connection(&db).unwrap();
        assert!(!crate::relationship::follow_queue::discovery_budget_available(
            &c,&reader,now.with_timezone(&Utc)).unwrap(),
            "fixture must really sit at the exhausted daily-follow budget");
        let mut fixture=(*crate::finish_entry_tests::test_app()).clone();
        fixture.db=db.clone();
        fixture.reader=reader;
        let app=fixture;
        let home=("completed".to_string(),None,1,started.clone(),json!({
            "batch":131,"started_at":started,"finished_at":finished,
            "empty_discovery_wait_seconds":55,"source":super::HOME_URL
        }));
        let decision=super::next_home_batch(&c,&app,&day,7001,Some(&home),true,now).unwrap();
        assert!(matches!(decision,Some(super::HomeDecision::Offer(132))),
            "follow execution budget must not freeze independent home discovery refills");
    }

    #[test]
    fn publish_hold_with_authorized_sample_is_observable_and_recovers_after_clearance() {
        let nonce=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root=std::env::temp_dir().join(format!("ym-growth-publish-hold-{}-{nonce}",std::process::id()));
        let db=root.join("ops.sqlite3");
        let reader=root.join("reader");
        std::fs::create_dir_all(reader.join(".scratch")).unwrap();
        let setup=Connection::open(&db).unwrap();
        setup.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        crate::work_handoffs::schema(&setup).unwrap();
        crate::browser_work::schema(&setup).unwrap();
        crate::relationship::schema(&setup).unwrap();
        crate::browser_routing::schema(&setup).unwrap();
        crate::task_admin::schema(&setup).unwrap();
        crate::task_parameters::schema(&setup).unwrap();
        crate::growth_policy::schema(&setup).unwrap();
        super::super::schema(&setup).unwrap();
        let now=super::local_now();
        let day=now.date_naive().to_string();
        let at=now.to_rfc3339();
        let started=(now-chrono::Duration::minutes(10)).to_rfc3339();
        let finished=(now-chrono::Duration::minutes(5)).to_rfc3339();
        setup.execute(
            "INSERT INTO task_configs(task,enabled,at,version,effective_at)
             VALUES('relationship_follow',1,?1,1,?1)",[&at]).unwrap();
        setup.execute(
            "INSERT INTO task_runs(id,task,slot_day,business_day,due,version,enabled,status,started,finished,reason,body)
             VALUES(7001,'relationship_follow',?1,?1,?1,1,1,'success',?2,?2,'test','{\"strategy_version\":1}')",
            params![day,at]).unwrap();
        setup.execute_batch(&format!(
            "INSERT INTO desktop_browser_preferences VALUES('x-follow','chrome','{at}');
             INSERT INTO desktop_browser_identities VALUES('x-follow','test-instance','test-profile',
                 'isolated://chrome/managed-profile','yangmao-ops','{at}');
             INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at)
                 VALUES('x-follow','chrome','test-instance','test-profile','{at}');"
        )).unwrap();
        setup.execute(
            "INSERT INTO growth_chrome_home(day,task_run,policy_version,phase,lease,started_at,receipt)
             VALUES(?1,7001,1,'completed',NULL,?2,?3)",
            params![day,started,json!({"batch":1,"started_at":started,"finished_at":finished,
                "empty_discovery_wait_seconds":55,"source":super::HOME_URL}).to_string()]).unwrap();
        setup.execute(
            "INSERT INTO growth_chrome_samples(id,day,task_run,policy_version,source_id,source_url,
                authorizer,approval_reference,authorized_at,phase)
             VALUES(13845,?1,7001,1,'source-13845','https://x.com/a/status/1234567890123456',
                'tester','approval',?2,'authorized')",
            params![day,at]).unwrap();
        setup.execute_batch("CREATE TABLE browser_extension_jobs(id INTEGER PRIMARY KEY,day TEXT,purpose TEXT,state TEXT,
            package TEXT,due_at TEXT,deadline TEXT,claimed_at TEXT,lease TEXT,intent_at TEXT,receipt TEXT);
            CREATE TABLE browser_extension_runtime(engine TEXT,last_seen_at TEXT,diagnostics TEXT);").unwrap();
        setup.execute(
            "INSERT INTO browser_extension_jobs(id,day,purpose,state,package,deadline,claimed_at)
             VALUES(687,?1,'publish','preparing','{}',?2,?3)",
            params![day,(now+chrono::Duration::minutes(30)).to_rfc3339(),started]).unwrap();
        drop(setup);

        let mut fixture=(*crate::finish_entry_tests::test_app()).clone();
        fixture.db=db.clone();
        fixture.reader=reader;
        let app=std::sync::Arc::new(fixture);

        let held=super::apply(&app,&day,"采集",super::Input::Next{home_refill:true}).unwrap();
        assert!(held["job"].is_null(),"live publish occupancy must withhold the authorized sample: {held}");
        assert!(held["home"].is_null(),"the authorized sample still correctly suppresses a home refill: {held}");
        assert_eq!(held["thread_withheld"]["reason"],json!("publish_lane_active"),
            "withholding must carry its operational reason instead of looking like an empty queue: {held}");
        assert_eq!(held["thread_withheld"]["detail"]["job_id"],json!(687));
        let c=crate::connection(&db).unwrap();
        let home_reason:String=c.query_row(
            "SELECT reason FROM growth_home_dispatch WHERE day=?1 AND task_run=7001",
            [&day],|r|r.get(0)).unwrap();
        assert_eq!(home_reason,"downstream_busy");
        c.execute("UPDATE browser_extension_jobs SET state='not_submitted' WHERE id=687",[]).unwrap();
        drop(c);

        let recovered=super::apply(&app,&day,"采集",super::Input::Next{home_refill:true}).unwrap();
        assert_eq!(recovered["job"]["id"],json!(13845),
            "once publish occupancy clears canonically the authorized sample must dispatch again: {recovered}");
        assert!(recovered["thread_withheld"].is_null(), "{recovered}");
    }

    fn growth_access_fixture(label: &str) -> (std::path::PathBuf, std::path::PathBuf, String, chrono::DateTime<FixedOffset>) {
        let nonce=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root=std::env::temp_dir().join(format!("ym-growth-access-{label}-{}-{nonce}",std::process::id()));
        let db=root.join("ops.sqlite3");
        let reader=root.join("reader");
        std::fs::create_dir_all(reader.join(".scratch")).unwrap();
        let setup=Connection::open(&db).unwrap();
        setup.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        crate::work_handoffs::schema(&setup).unwrap();
        crate::browser_work::schema(&setup).unwrap();
        crate::relationship::schema(&setup).unwrap();
        crate::browser_routing::schema(&setup).unwrap();
        crate::task_admin::schema(&setup).unwrap();
        crate::task_parameters::schema(&setup).unwrap();
        crate::growth_policy::schema(&setup).unwrap();
        super::super::schema(&setup).unwrap();
        let now=super::local_now();
        let day=now.date_naive().to_string();
        let at=now.to_rfc3339();
        setup.execute(
            "INSERT INTO task_configs(task,enabled,at,version,effective_at)
             VALUES('relationship_follow',1,?1,1,?1)",[&at]).unwrap();
        setup.execute(
            "INSERT INTO task_runs(id,task,slot_day,business_day,due,version,enabled,status,started,finished,reason,body)
             VALUES(7001,'relationship_follow',?1,?1,?1,1,1,'success',?2,?2,'test','{\"strategy_version\":1}')",
            params![day,at]).unwrap();
        setup.execute_batch(&format!(
            "INSERT INTO desktop_browser_preferences VALUES('x-follow','chrome','{at}');
             INSERT INTO desktop_browser_identities VALUES('x-follow','test-instance','test-profile',
                 'isolated://chrome/managed-profile','yangmao-ops','{at}');
             INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at)
                 VALUES('x-follow','chrome','test-instance','test-profile','{at}');"
        )).unwrap();
        drop(setup);
        (db,reader,day,now)
    }

    fn growth_test_app(db:std::path::PathBuf,reader:std::path::PathBuf)->std::sync::Arc<crate::App>{
        let mut fixture=(*crate::finish_entry_tests::test_app()).clone();
        fixture.db=db;
        fixture.reader=reader;
        std::sync::Arc::new(fixture)
    }

    #[test]
    fn wrong_account_home_terminal_creates_reviewable_access_stop_with_evidence_and_alert() {
        let (db,reader,day,now)=growth_access_fixture("terminal");
        let terminal_at=now-chrono::Duration::minutes(3);
        let started_at=(terminal_at-chrono::Duration::minutes(1)).to_rfc3339();
        let initial=json!({"batch":61,"business_day":day,"parent_run":7001,"policy_version":1,
            "source":super::HOME_URL,"started_at":started_at,"viewports":0,"seen":[],"roots":[],
            "platform_actions":0,"parameter_version":0});
        let proof=json!({"verdict":"wrong","exact_url":true,"dialogs":0,"hits":2,"contradictions":1,
            "wrong_handle":"@recommended","evidence":[
                {"signal":"account_row_href","state":"contradiction","href":"/recommended",
                 "handle":"@recommended","selector":"test recommendation row"}
            ]});
        let raw=json!({"reason":"wrong_account","surface":"home","identity_proof":proof});
        let c=crate::connection(&db).unwrap();
        c.execute(
            "INSERT INTO growth_chrome_home(day,task_run,policy_version,phase,lease,started_at,receipt)
             VALUES(?1,7001,1,'observing','lease',?2,?3)",
            params![day,started_at,initial.to_string()]).unwrap();
        let receipt=super::home_terminal(&c,&day,7001,1,initial,"wrong_account",terminal_at,&raw,&[]).unwrap();
        assert_eq!(receipt["status"],json!("access_stop"),
            "wrong_account is account-scope access evidence, not an unrecoverable plain stopped batch: {receipt}");
        assert_eq!(receipt["end_scope"],json!("access"));
        let stop_id=receipt["stop_id"].as_i64().expect("wrong_account must link its canonical account stop");
        assert_eq!(receipt["identity_proof"]["evidence"][0]["href"],json!("/recommended"),
            "the home receipt must carry the identity contradiction detail for review: {receipt}");
        let network:String=c.query_row("SELECT body FROM firefox_account_stop_network WHERE number=?1",
            [stop_id],|r|r.get(0)).unwrap();
        assert!(network.contains("x_growth_home")&&network.contains("recommended"),
            "the canonical stop itself must be reviewable without guessing from prose: {network}");
        let alert:Option<(String,String)>=c.query_row(
            "SELECT kind,detail FROM growth_home_alerts WHERE day=?1 AND task_run=7001 AND resolved_at IS NULL",
            [&day],|r|Ok((r.get(0)?,r.get(1)?))).optional().unwrap();
        let (kind,detail)=alert.expect("wrong_account access stops must be visible without waiting for the 2h precheck");
        assert_eq!(kind,"access_stop");
        assert!(detail.contains("wrong_account")&&detail.contains("\"batch\":61"),"{detail}");

        crate::browser_work::acknowledge(&c,stop_id,"复核：同窗口发布回执均为 @ymtuanlive，错号证据不成立").unwrap();
        let home=super::home_row(&c,&day,7001).unwrap().unwrap();
        assert_eq!(super::cleared_home_stop(&c,&day,7001,&home.4).unwrap(),Some(stop_id));
        let app=growth_test_app(db.clone(),reader);
        let decision=super::next_home_batch(&c,&app,&day,7001,Some(&home),true,now).unwrap();
        assert!(matches!(decision,Some(super::HomeDecision::Offer(62))),
            "a reviewed and cleared wrong_account stop must resume the next home batch");
    }

    #[test]
    fn zero_read_access_failures_become_reviewable_access_stops_without_blocking_partial_reads() {
        for (label,reason,viewports,expect_access) in [
            ("rate-unconfirmed","rate_limit_unconfirmed",0,true),
            ("subrequest-zero","subrequest_limited",0,true),
            ("subrequest-partial","subrequest_limited",2,false),
        ] {
            let (db,_reader,day,now)=growth_access_fixture(label);
            let terminal_at=now-chrono::Duration::minutes(3);
            let raw=if reason=="rate_limit_unconfirmed" { json!({}) } else { json!({
                "http_status":429,"surface":"home","network":{
                    "observed_at":(terminal_at-chrono::Duration::seconds(20)).to_rfc3339(),
                    "request_type":"page_api"}
            }) };
            let started_at=(terminal_at-chrono::Duration::minutes(1)).to_rfc3339();
            let initial=json!({"batch":61,"business_day":day,"parent_run":7001,"policy_version":1,
                "source":super::HOME_URL,"started_at":started_at,"viewports":viewports,"seen":[],"roots":[],
                "platform_actions":0,"parameter_version":0});
            let c=crate::connection(&db).unwrap();
            c.execute(
                "INSERT INTO growth_chrome_home(day,task_run,policy_version,phase,lease,started_at,receipt)
                 VALUES(?1,7001,1,'observing','lease',?2,?3)",
                params![day,started_at,initial.to_string()]).unwrap();
            let receipt=super::home_terminal(&c,&day,7001,1,initial,reason,terminal_at,&raw,&[]).unwrap();
            if expect_access {
                assert_eq!(receipt["status"],json!("access_stop"),"{label}: {receipt}");
                assert!(receipt["stop_id"].as_i64().is_some(),"{label}: access terminal must link a canonical stop: {receipt}");
                let alert_open:bool=c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM growth_home_alerts WHERE kind='access_stop' AND resolved_at IS NULL)",
                    [],|r|r.get(0)).unwrap();
                assert!(alert_open,"{label}: access terminal must open an immediate review alert");
            } else {
                assert_eq!(receipt["status"],json!("completed"),
                    "a subrequest limit after real viewport reads remains a completed partial read, not a new access stop: {receipt}");
                assert!(receipt["stop_id"].is_null(),"{receipt}");
            }
        }
    }

    #[test]
    fn legacy_wrong_account_home_is_repaired_by_next_dispatch_and_resumes_after_review() {
        let (db,reader,day,now)=growth_access_fixture("legacy");
        let finished=(now-chrono::Duration::minutes(4)).to_rfc3339();
        let started=(now-chrono::Duration::minutes(5)).to_rfc3339();
        let legacy=json!({"batch":61,"business_day":day,"parent_run":7001,"policy_version":1,
            "source":super::HOME_URL,"started_at":started,"finished_at":finished,"status":"stopped",
            "reason":"wrong_account","end_scope":"access","viewports":0,"seen":[],"roots":[],
            "queued_sources":0,"platform_actions":0});
        {
            let c=crate::connection(&db).unwrap();
            c.execute(
                "INSERT INTO growth_chrome_home(day,task_run,policy_version,phase,lease,started_at,receipt)
                 VALUES(?1,7001,1,'stopped',NULL,?2,?3)",
                params![day,started,legacy.to_string()]).unwrap();
        }
        let app=growth_test_app(db.clone(),reader);
        let first=super::apply(&app,&day,"采集",super::Input::Next{home_refill:true}).unwrap();
        assert_eq!(first["stop"]["stop"]["reason"],json!("wrong_account"),
            "the legacy stopped+access batch must be canonicalized into a visible account stop: {first}");
        assert!(first["home"].is_null()&&first["job"].is_null(),"{first}");
        let c=crate::connection(&db).unwrap();
        let (phase,raw):(String,String)=c.query_row(
            "SELECT phase,receipt FROM growth_chrome_home WHERE day=?1 AND task_run=7001",
            [&day],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(phase,"access_stop");
        let receipt:Value=serde_json::from_str(&raw).unwrap();
        let stop_id=receipt["stop_id"].as_i64().expect("legacy repair must link the new canonical stop");
        let open_alert:bool=c.query_row(
            "SELECT EXISTS(SELECT 1 FROM growth_home_alerts WHERE kind='access_stop' AND resolved_at IS NULL)",
            [],|r|r.get(0)).unwrap();
        assert!(open_alert,"legacy repair must open the same auditable access alert");

        crate::browser_work::acknowledge(&c,stop_id,"复核：同窗口发布回执均为 @ymtuanlive，解除错号停点").unwrap();
        drop(c);
        let resumed=super::apply(&app,&day,"采集",super::Input::Next{home_refill:true}).unwrap();
        assert_eq!(resumed["home"]["batch"],json!(62),
            "after formal stop review the same batch-61 lane must offer batch 62 without SQL repair: {resumed}");
    }

    #[test]
    fn wrong_account_sample_stop_creates_reviewable_access_stop_with_identity_evidence() {
        let (db,reader,day,now)=growth_access_fixture("sample");
        let at=now.to_rfc3339();
        {
            let c=crate::connection(&db).unwrap();
            c.execute(
                "INSERT INTO growth_chrome_samples(id,day,task_run,policy_version,source_id,source_url,
                    authorizer,approval_reference,authorized_at,phase,lease)
                 VALUES(13846,?1,7001,1,'source-13846','https://x.com/a/status/1234567890123457',
                    'tester','approval',?2,'thread_pending','lease')",
                params![day,at]).unwrap();
        }
        let proof=json!({"verdict":"wrong","exact_url":true,"dialogs":0,"hits":2,"contradictions":1,
            "wrong_handle":"@recommended","evidence":[
                {"signal":"account_row_href","state":"contradiction","href":"/recommended",
                 "handles":["@recommended"],"selector":"test recommendation row"}
            ]});
        let evidence=json!({"reason":"wrong_account","surface":"thread","identity_proof":proof});
        let app=growth_test_app(db.clone(),reader);
        let receipt=super::stop_command(&app,&day,"采集",13846,"lease","wrong_account".into(),
            Map::new(),json!({}),evidence,Value::Null,Vec::new()).unwrap();
        assert_eq!(receipt["status"],json!("access_stop"));
        let stop_id=receipt["stop_id"].as_i64().expect("sample wrong_account receipt must link its canonical stop");
        assert_eq!(receipt["identity_proof"]["evidence"][0]["href"],json!("/recommended"),"{receipt}");
        let c=crate::connection(&db).unwrap();
        let (reason,category,body):(String,String,String)=c.query_row(
            "SELECT s.reason,json_extract(n.body,'$.request_category'),n.body
             FROM firefox_effective_stops s JOIN firefox_account_stop_network n ON n.number=s.number
             WHERE s.number=?1",
            [stop_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(reason,"wrong_account");
        assert_eq!(category,"x_growth_thread");
        assert!(body.contains("/recommended"),"{body}");
        crate::browser_work::acknowledge(&c,stop_id,"复核：错号证据不成立").unwrap();
        assert!(crate::browser_work::held_for(&c,crate::relationship::ACCOUNT,"x-follow").unwrap().is_none(),
            "formal review must clear the guard created by wrong_account");
    }

}
