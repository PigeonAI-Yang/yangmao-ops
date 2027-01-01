use anyhow::Result;
use chrono::{DateTime, FixedOffset, SecondsFormat, Utc};
use rusqlite::{params_from_iter, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

const CHUNK: usize = 400;
const BODY_MARKER_NOTE: &str = "publication evidence intentionally contains no draft or receipt body";

#[derive(Clone, Copy, Debug)]
pub(crate) struct Observation {
    pub at: DateTime<Utc>,
    pub replay: bool,
}

impl Observation {
    pub fn live() -> Self {
        Self {
            at: Utc::now(),
            replay: false,
        }
    }

    pub fn fixed(at: DateTime<Utc>) -> Self {
        Self { at, replay: true }
    }
}

fn parse_time(raw: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|v| v.with_timezone(&Utc))
}

/* 该时刻的事实在观测时刻是否已经发生。回放时，晚于观测时刻的一律不成立；
 * 实时模式（replay=false）不按时间过滤，全部视为已发生。 */
pub(crate) fn visible_at(raw: &str, obs: Observation) -> bool {
    if !obs.replay {
        return true;
    }
    parse_time(raw).is_none_or(|at| at <= obs.at)
}

fn beijing_at(dt: DateTime<Utc>) -> String {
    let offset = FixedOffset::east_opt(8 * 3600).expect("valid Beijing offset");
    dt.with_timezone(&offset)
        .to_rfc3339_opts(SecondsFormat::AutoSi, false)
}

fn beijing(raw: Option<&str>) -> Option<String> {
    raw.and_then(parse_time).map(beijing_at)
}

fn placeholders(n: usize) -> String {
    std::iter::repeat("?").take(n).collect::<Vec<_>>().join(",")
}

fn db_err(e: rusqlite::Error) -> anyhow::Error {
    anyhow::Error::from(e)
}

fn visible_event(raw: Option<&str>, obs: Observation) -> Option<(String, DateTime<Utc>)> {
    let raw = raw?;
    let at = parse_time(raw)?;
    (at <= obs.at).then(|| (raw.to_owned(), at))
}

fn status_label(status: &str) -> &'static str {
    match status {
        "not_due" => "未到期",
        "waiting_claim" => "到期，等待领取",
        "in_flight" => "已领取，执行中",
        "intent_pending" => "已有提交意图，结果待核实",
        "not_submitted" => "明确未提交",
        "cancelled" => "已取消",
        "superseded" => "已被新版替代",
        "confirmed" => "已确认发布",
        "conflict" => "证据冲突，待核对",
        "unknown" => "状态未知，待核对",
        "no_due" => "无到期记录",
        "delivery_pending" => "交付包已交未收",
        "authorized_unqueued" => "已放行，尚未入队",
        "not_scheduled" => "未找到执行关联",
        _ => "未知",
    }
}

fn group_label(group: &str) -> &'static str {
    match group {
        "actionable" => "可办理",
        "waiting_external" => "等待外部",
        "needs_review" => "需核对",
        "no_action" => "无需动作",
        _ => "需核对",
    }
}

fn reason_label(reason: &str) -> String {
    match reason {
        "schedule_withdrawn" => "排期已撤销".into(),
        "writeoff_not_on_platform" => "已在平台核实未发出并销账".into(),
        "expired_before_claim" | "expired_after_claim" | "expired_without_submit_intent" => {
            "已过截止且未产生提交意图".into()
        }
        "home_account_unconfirmed" => "账号身份未确认".into(),
        "profile_post_not_verified" => "平台主页未核实到原帖".into(),
        "profile_reload_incomplete" => "平台回读未完成".into(),
        "execute_interrupted" => "执行中断，结果待核".into(),
        "intent_response_uncertain" => "提交响应不确定，结果待核".into(),
        "ordered_preview_not_proven" => "有序预览未证实，未提交".into(),
        "composer_unconfirmed" => "编辑框未确认，未提交".into(),
        "composer_text_corrupted" => "编辑框文字校验未通过，未提交".into(),
        "input_debugger_unavailable" => "输入调试不可用，未提交".into(),
        "composer_document_changed" => "编辑页面已变化，未提交".into(),
        "intent_refused" => "提交意图被拒，未提交".into(),
        "business_tab_no_longer_active" => "业务标签已失效，未提交".into(),
        "unexpected_home_or_modal" => "页面出现意外弹层，未提交".into(),
        "typed_body_mismatch" | "text_not_landing" => "正文未按预期落位，未提交".into(),
        "editor_focus_lost" => "编辑焦点丢失，未提交".into(),
        "extension_interrupted" => "扩展中断，未提交".into(),
        "wrong_composer" => "打开的不是目标编辑框，未提交".into(),
        "access_stop" => "账号或配置停点导致未提交".into(),
        "preparing_stall_never_submitted" | "not_submitted_after_preparing_stall" => {
            "准备阶段停滞，明确未提交".into()
        }
        other => format!("原因代码：{other}"),
    }
}

fn channel_label(channel: &str) -> &str {
    match channel {
        "x" => "X",
        "x_article" => "X 长文",
        crate::x_thread::CHANNEL => "X 串帖",
        "web" => "网站",
        other => other,
    }
}

fn http_link(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| s.starts_with("https://") || s.starts_with("http://"))
        .map(str::to_owned)
}

fn valid_x_status_link(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("https://x.com/ymtuanlive/status/") else {
        return false;
    };
    let id = rest.split(['?', '#']).next().unwrap_or("");
    (15..=22).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}

fn valid_website_blog_link(value: &str) -> bool {
    let slug = value
        .strip_prefix(crate::website_blog::ZH_PREFIX)
        .or_else(|| value.strip_prefix(crate::website_blog::EN_PREFIX));
    slug.is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 200
            && !s.ends_with('/')
            && !s.contains(['/', '?', '#', '\\'])
            && !s.bytes().any(|b| b <= 32)
    })
}

fn valid_publication_link(value: &str) -> bool {
    valid_x_status_link(value) || valid_website_blog_link(value)
}

#[derive(Clone, Debug)]
struct TaskMeta {
    id: i64,
    day: String,
    fact: Option<String>,
    state: String,
    assignee: String,
    recipient: String,
}

#[derive(Clone, Debug)]
struct PackageRow {
    task_id: i64,
    seq: i64,
    day: String,
    fact: String,
    channel: String,
    rev: i64,
    delivered_at: String,
    received_by: Option<String>,
    received_at: Option<String>,
}

#[derive(Clone, Debug)]
struct TaskRow {
    id: i64,
    day: String,
    kind: String,
    state: String,
    fact: Option<String>,
    assignee: String,
    recipient: String,
}

#[derive(Clone, Debug)]
struct ReceiptFields {
    present: bool,
    valid_json: bool,
    state: Option<String>,
    reason: Option<String>,
    permalink: Option<String>,
    published_at: Option<String>,
    settled_at: Option<String>,
    settled_by: Option<String>,
    writeoff_at: Option<String>,
    prior_intent_at: Option<String>,
    at: Option<String>,
    finished_at: Option<String>,
    confirmed_at: Option<String>,
}

impl ReceiptFields {
    fn confirmation_time(&self) -> Option<(DateTime<Utc>, &'static str)> {
        if let Some(at) = self.settled_at.as_deref().and_then(parse_time) {
            return Some((at, "settled_at"));
        }
        if let Some(at) = self.confirmed_at.as_deref().and_then(parse_time) {
            return Some((at, "confirmed_at"));
        }
        if let Some(at) = self.finished_at.as_deref().and_then(parse_time) {
            return Some((at, "finished_at"));
        }
        // Legacy receipts from before settled_at was stored carry published_at only.
        // It is used as an explicit fallback and labelled accordingly in evidence.
        self.published_at
            .as_deref()
            .and_then(parse_time)
            .map(|at| (at, "published_at_legacy_fallback"))
    }

    fn terminal_time(&self) -> Option<DateTime<Utc>> {
        [
            self.writeoff_at.as_deref(),
            self.settled_at.as_deref(),
            self.finished_at.as_deref(),
            self.at.as_deref(),
            self.confirmed_at.as_deref(),
        ]
        .into_iter()
        .flatten()
        .filter_map(parse_time)
        .max()
    }
}

#[derive(Clone, Debug)]
struct JobRow {
    id: i64,
    day: String,
    task: i64,
    actor: String,
    rev: i64,
    engine: String,
    state: String,
    granted_at: String,
    due_at: Option<String>,
    deadline: String,
    claimed_at: Option<String>,
    intent_at: Option<String>,
    package_present: bool,
    package_valid: bool,
    package_fact: Option<String>,
    package_revision: Option<i64>,
    source_task: Option<i64>,
    source_seq: Option<i64>,
    fingerprint: Option<String>,
    package_channel: Option<String>,
    package_schema: Option<String>,
    receipt: ReceiptFields,
}

#[derive(Clone, Debug)]
struct RegrantRow {
    id: i64,
    job: i64,
    granted_at: String,
    prior_deadline: String,
    deadline: String,
    prior_state: String,
    prior_receipt: ReceiptFields,
}

#[derive(Clone, Debug)]
struct PrepEventRow {
    id: i64,
    job: i64,
    kind: String,
    claimed_at: String,
    at: String,
    reschedule_due_at: Option<String>,
    withdrawal_at: Option<String>,
}

#[derive(Clone, Debug)]
struct AuthRow {
    day: String,
    fact: String,
    rev: i64,
    digest: String,
    role_task: i64,
    target_at: String,
    actor: String,
    authorized_at: String,
    state: String,
    platform_url: Option<String>,
}

#[derive(Clone, Debug)]
struct DraftRow {
    day: String,
    fact: String,
    channel: String,
    rev: i64,
    saved_at: String,
    decision: Option<String>,
    reviewed_at: Option<String>,
}

#[derive(Clone, Debug)]
struct PlanLinkRow {
    day: String,
    plan_item_id: String,
    link_version: i64,
    fact: String,
    channel: String,
    revision: i64,
    linked_at: String,
}

#[derive(Clone, Debug)]
struct PlanVersionRow {
    plan_item_id: String,
    version: i64,
    event: String,
    changed_at: String,
    withdrawn: bool,
    superseded_by: Option<String>,
}

#[derive(Clone, Debug)]
struct ManualRow {
    day: String,
    fact: String,
    channel: String,
    rev: i64,
    prepared_at: String,
    planned_at: Option<String>,
    post_id: Option<String>,
    url: Option<String>,
    reported_at: Option<String>,
    observed_at: Option<String>,
    published_at: Option<String>,
}

#[derive(Clone, Debug)]
struct AttemptResult {
    job_id: Option<i64>,
    revision: i64,
    attempt: usize,
    current: bool,
    status: String,
    detail: Option<String>,
    reason: Option<String>,
    blocked_reason: Option<String>,
    granted_at: Option<String>,
    due_at: Option<String>,
    deadline_at: Option<String>,
    claimed_at: Option<String>,
    intent_at: Option<String>,
    published_at: Option<String>,
    confirmed_at: Option<String>,
    confirmation_source: Option<String>,
    permalink: Option<String>,
    superseded_by_revision: Option<i64>,
    execution_source: String,
    /// 执行单在观测时刻的原始状态（queued/preparing/unknown/confirmed/not_submitted…）。
    /// 用于区分「仍未收尾的在途单」与「已被结算的终态历史单」。
    observed_status: Option<String>,
    evidence: Vec<Value>,
}

impl AttemptResult {
    fn is_confirmed(&self) -> bool {
        self.status == "confirmed"
    }

    fn is_unresolved(&self) -> bool {
        matches!(self.status.as_str(), "intent_pending" | "unknown")
    }

    fn is_active(&self) -> bool {
        matches!(
            self.status.as_str(),
            "not_due" | "waiting_claim" | "in_flight"
        )
    }

    fn to_json(&self, obs: Observation) -> Value {
        let times = json!({
            "granted_at": self.granted_at,
            "due_at": self.due_at,
            "deadline_at": self.deadline_at,
            "claimed_at": self.claimed_at,
            "intent_at": self.intent_at,
            "published_at": self.published_at,
            "confirmed_at": self.confirmed_at,
        });
        json!({
            "job_id": self.job_id,
            "revision": self.revision,
            "attempt": self.attempt,
            "current": self.current,
            "status": self.status,
            "actual_result": status_label(&self.status),
            "detail": self.detail,
            "reason": self.reason,
            "blocked_reason": self.blocked_reason,
            "execution_source": self.execution_source,
            "observed_status": self.observed_status,
            "superseded_by_revision": self.superseded_by_revision,
            "times": times,
            "times_beijing": json!({
                "granted_at": beijing(self.granted_at.as_deref()),
                "due_at": beijing(self.due_at.as_deref()),
                "deadline_at": beijing(self.deadline_at.as_deref()),
                "claimed_at": beijing(self.claimed_at.as_deref()),
                "intent_at": beijing(self.intent_at.as_deref()),
                "published_at": beijing(self.published_at.as_deref()),
                "confirmed_at": beijing(self.confirmed_at.as_deref()),
            }),
            "confirmation_time_source": self.confirmation_source,
            "permalink": self.permalink,
            "evidence": self.evidence,
            "observed_at": obs.at.to_rfc3339(),
        })
    }
}

struct Context {
    obs: Observation,
    own_packages: HashMap<i64, Vec<PackageRow>>,
    source_packages: HashMap<(i64, i64), PackageRow>,
    source_tasks: HashMap<i64, TaskRow>,
    task_events: HashMap<i64, Vec<(String, String)>>,
    auths: HashMap<(String, String, i64), AuthRow>,
    auths_by_day_fact: HashMap<(String, String), Vec<AuthRow>>,
    drafts: HashMap<(String, String, String, i64), DraftRow>,
    drafts_by_day_fact: HashMap<(String, String), Vec<DraftRow>>,
    plan_links: HashMap<(String, String), Vec<PlanLinkRow>>,
    plan_versions: HashMap<String, Vec<PlanVersionRow>>,
    manuals: HashMap<(String, String), Vec<ManualRow>>,
    jobs_by_task: HashMap<i64, Vec<JobRow>>,
    regrants: HashMap<i64, Vec<RegrantRow>>,
    prep_events: HashMap<i64, Vec<PrepEventRow>>,
    /// 按业务日与稿号索引的全部交付包，用于没有执行单的老单。
    packages_by_day_fact: HashMap<(String, String), Vec<PackageRow>>,
    /// 发布单自身的基本信息，供回退解析定位同业务日同稿号的来源包。
    publish_meta: HashMap<i64, TaskMeta>,
}

impl Context {
    /// 发布单实际冻结包指向的来源交付包（取自执行单冻结包的 source_task 与
    /// package 序号），以及该来源单的接收人。没有执行单就没有来源包。
    ///
    /// 判据只用冻结包的精确联接：来源包、稿号、版本三者必须与执行单一致，
    /// 且按观测时刻之前的状态判断是否已签收。来源单后来又交新版、或旧版
    /// 未签收，都不构成这张发布单的待交接。
    fn source_package_for(
        &self,
        publish_task: i64,
    ) -> Option<(PackageRow, Option<String>)> {
        let jobs = self.jobs_by_task.get(&publish_task);
        let mut best: Option<&JobRow> = None;
        for job in jobs.into_iter().flatten() {
            let visible = !self.obs.replay
                || parse_time(&job.granted_at).is_some_and(|at| at <= self.obs.at);
            if !visible {
                continue;
            }
            let newer = best
                .map(|b| (job.rev, job.id) > (b.rev, b.id))
                .unwrap_or(true);
            if newer {
                best = Some(job);
            }
        }
        if let Some(job) = best {
            let (source_task, source_seq) = (job.source_task?, job.source_seq?);
            let pkg = self.source_packages.get(&(source_task, source_seq))?;
            if pkg.fact != job.package_fact.as_deref().unwrap_or_default() {
                return None;
            }
            if pkg.rev != job.rev {
                return None;
            }
            let recipient = self
                .source_tasks
                .get(&source_task)
                .map(|t| t.recipient.clone());
            return Some((pkg.clone(), recipient));
        }

        // 没有可见执行单的老单：按同业务日同稿号取最新的来源交付包。
        // 取「版本最高且已签收」的那一包；旧版本未签收不算欠交接，
        // 因为发布单要的是当前稿版。
        None.or_else(|| self.fallback_source_package(publish_task))
    }

    /// 没有执行单时的来源包回退：按同业务日同稿号找最新一包，
    /// 优先取已签收的当前版本。
    fn fallback_source_package(&self, publish_task: i64) -> Option<(PackageRow, Option<String>)> {
        let meta_day = self
            .publish_meta
            .get(&publish_task)
            .map(|m| m.day.clone())?;
        let fact = self
            .publish_meta
            .get(&publish_task)
            .and_then(|m| m.fact.clone())?;
        let packages = self.packages_by_day_fact.get(&(meta_day.clone(), fact.clone()))?;
        let visible: Vec<&PackageRow> = packages
            .iter()
            .filter(|p| {
                parse_time(&p.delivered_at).is_none_or(|at| at <= self.obs.at)
            })
            .collect();
        let received: Vec<&PackageRow> = visible
            .iter()
            .copied()
            .filter(|p| {
                p.received_at
                    .as_deref()
                    .and_then(parse_time)
                    .is_some_and(|at| at <= self.obs.at)
            })
            .collect();
        let mut chosen: Option<&PackageRow> = None;
        for pkg in received.iter().copied().chain(visible.iter().copied()) {
            let better = match chosen {
                None => true,
                Some(current) => {
                    (pkg.rev, pkg.task_id, pkg.seq) > (current.rev, current.task_id, current.seq)
                }
            };
            if better {
                chosen = Some(pkg);
            }
        }
        let chosen = chosen?;
        let recipient = self
            .source_tasks
            .get(&chosen.task_id)
            .map(|t| t.recipient.clone());
        Some((chosen.clone(), recipient))
    }
}

fn load_packages(c: &Connection, task_ids: &[i64]) -> Result<Vec<PackageRow>> {
    let mut out = Vec::new();
    for chunk in task_ids.chunks(CHUNK) {
        let sql = format!(
            "SELECT task_id,seq,day,fact,channel,rev,delivered_at,received_by,received_at
             FROM role_work_packages WHERE task_id IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok(PackageRow {
                    task_id: r.get(0)?,
                    seq: r.get(1)?,
                    day: r.get(2)?,
                    fact: r.get(3)?,
                    channel: r.get(4)?,
                    rev: r.get(5)?,
                    delivered_at: r.get(6)?,
                    received_by: r.get(7)?,
                    received_at: r.get(8)?,
                })
            })
            .map_err(db_err)?;
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
    }
    Ok(out)
}

/// 按业务日与稿号取全部交付包（不限来源任务）。用于没有扩展执行单的老单：
/// 它们的交接状态只能从交付包本身读，不能从发布工单的 claimed 推断。
fn load_packages_by_day_fact(
    c: &Connection,
    days: &[String],
    facts: &HashSet<String>,
) -> Result<Vec<PackageRow>> {
    let mut out = Vec::new();
    for chunk in days.chunks(CHUNK) {
        let sql = format!(
            "SELECT task_id,seq,day,fact,channel,rev,delivered_at,received_by,received_at
             FROM role_work_packages WHERE day IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok(PackageRow {
                    task_id: r.get(0)?,
                    seq: r.get(1)?,
                    day: r.get(2)?,
                    fact: r.get(3)?,
                    channel: r.get(4)?,
                    rev: r.get(5)?,
                    delivered_at: r.get(6)?,
                    received_by: r.get(7)?,
                    received_at: r.get(8)?,
                })
            })
            .map_err(db_err)?;
        for row in rows {
            let row = row.map_err(db_err)?;
            if facts.contains(&row.fact) {
                out.push(row);
            }
        }
    }
    Ok(out)
}

fn load_tasks(c: &Connection, ids: &[i64]) -> Result<HashMap<i64, TaskRow>> {
    let mut out = HashMap::new();
    for chunk in ids.chunks(CHUNK) {
        let sql = format!(
            "SELECT id,day,kind,state,fact,assignee,recipient FROM role_work
             WHERE id IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok(TaskRow {
                    id: r.get(0)?,
                    day: r.get(1)?,
                    kind: r.get(2)?,
                    state: r.get(3)?,
                    fact: r.get(4)?,
                    assignee: r.get(5)?,
                    recipient: r.get(6)?,
                })
            })
            .map_err(db_err)?;
        for row in rows {
            let row = row.map_err(db_err)?;
            out.insert(row.id, row);
        }
    }
    Ok(out)
}

fn load_task_events(c: &Connection, ids: &[i64]) -> Result<HashMap<i64, Vec<(String, String)>>> {
    let mut out: HashMap<i64, Vec<(String, String)>> = HashMap::new();
    for chunk in ids.chunks(CHUNK) {
        let sql = format!(
            "SELECT task_id,action,at FROM role_work_events WHERE task_id IN ({}) ORDER BY at,action",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
            })
            .map_err(db_err)?;
        for row in rows {
            let (task, action, at) = row.map_err(db_err)?;
            out.entry(task).or_default().push((action, at));
        }
    }
    Ok(out)
}

fn load_jobs(c: &Connection, task_ids: &[i64]) -> Result<Vec<JobRow>> {
    let mut out = Vec::new();
    for chunk in task_ids.chunks(CHUNK) {
        let sql = format!(
            "SELECT id,day,task,actor,rev,engine,state,granted_at,due_at,deadline,claimed_at,intent_at,
                    package IS NOT NULL,COALESCE(json_valid(package),0),
                    CASE WHEN json_valid(package)=1 THEN json_extract(package,'$.fact') END,
                    CASE WHEN json_valid(package)=1 THEN json_extract(package,'$.revision') END,
                    CASE WHEN json_valid(package)=1 THEN json_extract(package,'$.source_task') END,
                    CASE WHEN json_valid(package)=1 THEN json_extract(package,'$.package') END,
                    CASE WHEN json_valid(package)=1 THEN json_extract(package,'$.fingerprint') END,
                    CASE WHEN json_valid(package)=1 THEN json_extract(package,'$.channel') END,
                    CASE WHEN json_valid(package)=1 THEN json_extract(package,'$.schema') END,
                    receipt IS NOT NULL,COALESCE(json_valid(receipt),0),
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.state') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.reason') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.permalink') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.published_at') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.settled_at') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.settled_by') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.writeoff_at') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.prior_intent_at') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.at') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.finished_at') END,
                    CASE WHEN json_valid(receipt)=1 THEN json_extract(receipt,'$.confirmed_at') END
             FROM browser_extension_jobs
             WHERE purpose='publish' AND task IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok(JobRow {
                    id: r.get(0)?,
                    day: r.get(1)?,
                    task: r.get(2)?,
                    actor: r.get(3)?,
                    rev: r.get(4)?,
                    engine: r.get(5)?,
                    state: r.get(6)?,
                    granted_at: r.get(7)?,
                    due_at: r.get(8)?,
                    deadline: r.get(9)?,
                    claimed_at: r.get(10)?,
                    intent_at: r.get(11)?,
                    package_present: r.get(12)?,
                    package_valid: r.get(13)?,
                    package_fact: r.get(14)?,
                    package_revision: r.get(15)?,
                    source_task: r.get(16)?,
                    source_seq: r.get(17)?,
                    fingerprint: r.get(18)?,
                    package_channel: r.get(19)?,
                    package_schema: r.get(20)?,
                    receipt: ReceiptFields {
                        present: r.get(21)?,
                        valid_json: r.get(22)?,
                        state: r.get(23)?,
                        reason: r.get(24)?,
                        permalink: r.get(25)?,
                        published_at: r.get(26)?,
                        settled_at: r.get(27)?,
                        settled_by: r.get(28)?,
                        writeoff_at: r.get(29)?,
                        prior_intent_at: r.get(30)?,
                        at: r.get(31)?,
                        finished_at: r.get(32)?,
                        confirmed_at: r.get(33)?,
                    },
                })
            })
            .map_err(db_err)?;
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
    }
    Ok(out)
}

fn load_regrants(c: &Connection, job_ids: &[i64]) -> Result<HashMap<i64, Vec<RegrantRow>>> {
    let mut out: HashMap<i64, Vec<RegrantRow>> = HashMap::new();
    for chunk in job_ids.chunks(CHUNK) {
        let sql = format!(
            "SELECT id,job,granted_at,prior_deadline,deadline,prior_state,
                    prior_receipt IS NOT NULL,COALESCE(json_valid(prior_receipt),0),
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.state') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.reason') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.permalink') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.published_at') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.settled_at') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.settled_by') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.writeoff_at') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.prior_intent_at') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.at') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.finished_at') END,
                    CASE WHEN json_valid(prior_receipt)=1 THEN json_extract(prior_receipt,'$.confirmed_at') END
             FROM browser_extension_regrants WHERE job IN ({}) ORDER BY id",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok(RegrantRow {
                    id: r.get(0)?,
                    job: r.get(1)?,
                    granted_at: r.get(2)?,
                    prior_deadline: r.get(3)?,
                    deadline: r.get(4)?,
                    prior_state: r.get(5)?,
                    prior_receipt: ReceiptFields {
                        present: r.get(6)?,
                        valid_json: r.get(7)?,
                        state: r.get(8)?,
                        reason: r.get(9)?,
                        permalink: r.get(10)?,
                        published_at: r.get(11)?,
                        settled_at: r.get(12)?,
                        settled_by: r.get(13)?,
                        writeoff_at: r.get(14)?,
                        prior_intent_at: r.get(15)?,
                        at: r.get(16)?,
                        finished_at: r.get(17)?,
                        confirmed_at: r.get(18)?,
                    },
                })
            })
            .map_err(db_err)?;
        for row in rows {
            let row = row.map_err(db_err)?;
            out.entry(row.job).or_default().push(row);
        }
    }
    Ok(out)
}

fn load_prep_events(c: &Connection, job_ids: &[i64]) -> Result<HashMap<i64, Vec<PrepEventRow>>> {
    let mut out: HashMap<i64, Vec<PrepEventRow>> = HashMap::new();
    for chunk in job_ids.chunks(CHUNK) {
        let sql = format!(
            "SELECT id,job,kind,claimed_at,at,
                    CASE WHEN kind='reschedule' AND json_valid(body)=1 THEN json_extract(body,'$.due_at') END,
                    CASE WHEN kind='schedule_withdrawn' AND json_valid(body)=1 THEN json_extract(body,'$.at') END
             FROM browser_extension_preparation_events WHERE job IN ({}) ORDER BY at,id",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter().copied()), |r| {
                Ok(PrepEventRow {
                    id: r.get(0)?,
                    job: r.get(1)?,
                    kind: r.get(2)?,
                    claimed_at: r.get(3)?,
                    at: r.get(4)?,
                    reschedule_due_at: r.get(5)?,
                    withdrawal_at: r.get(6)?,
                })
            })
            .map_err(db_err)?;
        for row in rows {
            let row = row.map_err(db_err)?;
            out.entry(row.job).or_default().push(row);
        }
    }
    Ok(out)
}

fn load_auths(c: &Connection, days: &[String]) -> Result<Vec<AuthRow>> {
    let mut out = Vec::new();
    for chunk in days.chunks(CHUNK) {
        let sql = format!(
            "SELECT day,fact,rev,digest,role_task,target_at,actor,authorized_at,state,
                    CASE WHEN platform_evidence LIKE 'https://x.com/ymtuanlive/status/%'
                         THEN platform_evidence ELSE NULL END
             FROM short_schedule_authorizations WHERE day IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok(AuthRow {
                    day: r.get(0)?,
                    fact: r.get(1)?,
                    rev: r.get(2)?,
                    digest: r.get(3)?,
                    role_task: r.get(4)?,
                    target_at: r.get(5)?,
                    actor: r.get(6)?,
                    authorized_at: r.get(7)?,
                    state: r.get(8)?,
                    platform_url: r.get(9)?,
                })
            })
            .map_err(db_err)?;
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
    }
    Ok(out)
}

fn load_drafts(c: &Connection, days: &[String]) -> Result<Vec<DraftRow>> {
    let mut out = Vec::new();
    for chunk in days.chunks(CHUNK) {
        let sql = format!(
            "SELECT v.day,v.fact,v.channel,v.rev,v.saved_at,r.decision,r.reviewed_at
             FROM draft_versions v
             LEFT JOIN draft_reviews r ON r.day=v.day AND r.fact=v.fact AND r.channel=v.channel AND r.rev=v.rev
             WHERE v.day IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok(DraftRow {
                    day: r.get(0)?,
                    fact: r.get(1)?,
                    channel: r.get(2)?,
                    rev: r.get(3)?,
                    saved_at: r.get(4)?,
                    decision: r.get(5)?,
                    reviewed_at: r.get(6)?,
                })
            })
            .map_err(db_err)?;
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
    }
    Ok(out)
}

fn load_plans(c: &Connection, days: &[String]) -> Result<(Vec<PlanLinkRow>, Vec<PlanVersionRow>)> {
    let mut links = Vec::new();
    let mut versions = Vec::new();
    let mut seen_items = HashSet::new();
    for chunk in days.chunks(CHUNK) {
        let sql = format!(
            "SELECT l.business_day,l.plan_item_id,l.plan_item_version,l.fact,l.channel,l.revision,l.linked_at
             FROM plan_item_links l WHERE l.business_day IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok(PlanLinkRow {
                    day: r.get(0)?,
                    plan_item_id: r.get(1)?,
                    link_version: r.get(2)?,
                    fact: r.get(3)?,
                    channel: r.get(4)?,
                    revision: r.get(5)?,
                    linked_at: r.get(6)?,
                })
            })
            .map_err(db_err)?;
        for row in rows {
            let row = row.map_err(db_err)?;
            if seen_items.insert(row.plan_item_id.clone()) {
                // version rows are loaded below for all distinct plan items
            }
            links.push(row);
        }
    }
    let item_ids: Vec<String> = seen_items.into_iter().collect();
    for chunk in item_ids.chunks(CHUNK) {
        let sql = format!(
            "SELECT plan_item_id,version,event,changed_at,
                    CASE WHEN json_valid(snapshot)=1 THEN COALESCE(json_extract(snapshot,'$.withdrawn'),0) ELSE 0 END,
                    CASE WHEN json_valid(snapshot)=1 THEN json_extract(snapshot,'$.superseded_by') END
             FROM plan_item_versions WHERE plan_item_id IN ({}) ORDER BY plan_item_id,version",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok(PlanVersionRow {
                    plan_item_id: r.get(0)?,
                    version: r.get(1)?,
                    event: r.get(2)?,
                    changed_at: r.get(3)?,
                    withdrawn: r.get::<_, i64>(4)? != 0,
                    superseded_by: r.get(5)?,
                })
            })
            .map_err(db_err)?;
        for row in rows {
            versions.push(row.map_err(db_err)?);
        }
    }
    Ok((links, versions))
}

fn load_manuals(c: &Connection, days: &[String]) -> Result<Vec<ManualRow>> {
    let mut out = Vec::new();
    for chunk in days.chunks(CHUNK) {
        let sql = format!(
            "SELECT day,fact,channel,rev,prepared_at,planned_at,post_id,url,reported_at,observed_at,published_at
             FROM manual_x_handoffs WHERE day IN ({})",
            placeholders(chunk.len())
        );
        let mut stmt = c.prepare(&sql).map_err(db_err)?;
        let rows = stmt
            .query_map(params_from_iter(chunk.iter()), |r| {
                Ok(ManualRow {
                    day: r.get(0)?,
                    fact: r.get(1)?,
                    channel: r.get(2)?,
                    rev: r.get(3)?,
                    prepared_at: r.get(4)?,
                    planned_at: r.get(5)?,
                    post_id: r.get(6)?,
                    url: r.get(7)?,
                    reported_at: r.get(8)?,
                    observed_at: r.get(9)?,
                    published_at: r.get(10)?,
                })
            })
            .map_err(db_err)?;
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
    }
    Ok(out)
}

fn load_context(c: &Connection, metas: &[TaskMeta], obs: Observation) -> Result<Context> {
    let task_ids: Vec<i64> = metas.iter().map(|m| m.id).collect();
    let days: Vec<String> = metas
        .iter()
        .map(|m| m.day.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let fact_set: HashSet<String> = metas
        .iter()
        .filter_map(|m| m.fact.clone())
        .collect();

    let own_packages = load_packages(c, &task_ids)?;
    let task_events = load_task_events(c, &task_ids)?;
    let jobs = load_jobs(c, &task_ids)?;
    let mut job_ids: Vec<i64> = jobs.iter().map(|j| j.id).collect();
    job_ids.sort_unstable();
    job_ids.dedup();
    let mut source_ids: Vec<i64> = jobs.iter().filter_map(|j| j.source_task).collect();
    source_ids.sort_unstable();
    source_ids.dedup();
    let source_packages_rows = load_packages(c, &source_ids)?;
    let source_packages: HashMap<(i64, i64), PackageRow> = source_packages_rows
        .into_iter()
        .map(|p| ((p.task_id, p.seq), p))
        .collect();
    let source_tasks = load_tasks(c, &source_ids)?;
    let regrants = load_regrants(c, &job_ids)?;
    let prep_events = load_prep_events(c, &job_ids)?;
    // 没有执行单的老单要靠同业务日同稿号的交付包定位来源，
    // 因此按业务日与稿号取全部交付包，并把相关来源单一并读入。
    let packages_by_day_fact_rows = load_packages_by_day_fact(c, &days, &fact_set)?;
    let mut all_source_ids: Vec<i64> = source_ids.clone();
    all_source_ids.extend(packages_by_day_fact_rows.iter().map(|p| p.task_id));
    all_source_ids.sort_unstable();
    all_source_ids.dedup();
    let source_tasks = load_tasks(c, &all_source_ids)?;
    let publish_meta: HashMap<i64, TaskMeta> = metas
        .iter()
        .map(|m| (m.id, m.clone()))
        .collect();
    let mut packages_by_day_fact: HashMap<(String, String), Vec<PackageRow>> = HashMap::new();
    for pkg in packages_by_day_fact_rows {
        packages_by_day_fact
            .entry((pkg.day.clone(), pkg.fact.clone()))
            .or_default()
            .push(pkg);
    }
    for packages in packages_by_day_fact.values_mut() {
        packages.sort_by_key(|p| (p.rev, p.seq));
    }

    let mut all_facts = fact_set;
    for job in &jobs {
        if let Some(f) = job.package_fact.as_ref() {
            all_facts.insert(f.clone());
        }
    }
    for pkg in source_packages.values() {
        all_facts.insert(pkg.fact.clone());
    }

    let auths_vec = load_auths(c, &days)?;
    let mut auths = HashMap::new();
    let mut auths_by_day_fact: HashMap<(String, String), Vec<AuthRow>> = HashMap::new();
    for auth in auths_vec {
        if all_facts.contains(&auth.fact) {
            auths.insert((auth.day.clone(), auth.fact.clone(), auth.rev), auth.clone());
            auths_by_day_fact
                .entry((auth.day.clone(), auth.fact.clone()))
                .or_default()
                .push(auth);
        }
    }

    let drafts_vec = load_drafts(c, &days)?;
    let mut drafts = HashMap::new();
    let mut drafts_by_day_fact: HashMap<(String, String), Vec<DraftRow>> = HashMap::new();
    for draft in drafts_vec {
        if all_facts.contains(&draft.fact) {
            drafts.insert(
                (
                    draft.day.clone(),
                    draft.fact.clone(),
                    draft.channel.clone(),
                    draft.rev,
                ),
                draft.clone(),
            );
            drafts_by_day_fact
                .entry((draft.day.clone(), draft.fact.clone()))
                .or_default()
                .push(draft);
        }
    }

    let (plan_links_vec, plan_versions_vec) = load_plans(c, &days)?;
    let mut plan_links: HashMap<(String, String), Vec<PlanLinkRow>> = HashMap::new();
    for link in plan_links_vec {
        if all_facts.contains(&link.fact)
            && parse_time(&link.linked_at).is_none_or(|at| at <= obs.at)
        {
            plan_links
                .entry((link.day.clone(), link.fact.clone()))
                .or_default()
                .push(link);
        }
    }
    let mut plan_versions: HashMap<String, Vec<PlanVersionRow>> = HashMap::new();
    for version in plan_versions_vec {
        if parse_time(&version.changed_at).is_none_or(|at| at <= obs.at) {
            plan_versions
                .entry(version.plan_item_id.clone())
                .or_default()
                .push(version);
        }
    }
    for versions in plan_versions.values_mut() {
        versions.sort_by_key(|v| v.version);
    }

    let manuals_vec = load_manuals(c, &days)?;
    let mut manuals: HashMap<(String, String), Vec<ManualRow>> = HashMap::new();
    for manual in manuals_vec {
        if all_facts.contains(&manual.fact) {
            manuals
                .entry((manual.day.clone(), manual.fact.clone()))
                .or_default()
                .push(manual);
        }
    }

    let mut jobs_by_task: HashMap<i64, Vec<JobRow>> = HashMap::new();
    for job in jobs {
        jobs_by_task.entry(job.task).or_default().push(job);
    }
    for jobs in jobs_by_task.values_mut() {
        jobs.sort_by_key(|j| (j.rev, j.id));
    }

    Ok(Context {
        obs,
        own_packages: group_packages(own_packages),
        source_packages,
        source_tasks,
        task_events,
        auths,
        auths_by_day_fact,
        drafts,
        drafts_by_day_fact,
        plan_links,
        plan_versions,
        manuals,
        jobs_by_task,
        regrants,
        prep_events,
        packages_by_day_fact,
        publish_meta,
    })
}

fn group_packages(rows: Vec<PackageRow>) -> HashMap<i64, Vec<PackageRow>> {
    let mut out: HashMap<i64, Vec<PackageRow>> = HashMap::new();
    for row in rows {
        out.entry(row.task_id).or_default().push(row);
    }
    for packages in out.values_mut() {
        packages.sort_by_key(|p| p.seq);
    }
    out
}

fn push_conflict(conflicts: &mut Vec<Value>, code: &str, message: impl Into<String>, evidence: Value) {
    conflicts.push(json!({
        "code": code,
        "message": message.into(),
        "evidence": evidence,
    }));
}

fn evidence(kind: &str, detail: Value) -> Value {
    json!({"kind": kind, "detail": detail})
}

fn receipt_evidence_time(
    receipt: &ReceiptFields,
    prep: Option<DateTime<Utc>>,
) -> Option<DateTime<Utc>> {
    receipt.terminal_time().into_iter().chain(prep).max()
}

fn confirmation_visible(
    receipt: &ReceiptFields,
    obs: Observation,
) -> Option<(DateTime<Utc>, &'static str)> {
    match receipt.confirmation_time() {
        Some((at, source)) if at <= obs.at => Some((at, source)),
        Some(_) => None,
        None if !obs.replay && receipt.present && receipt.valid_json => {
            Some((obs.at, "stored_receipt_without_settlement_timestamp"))
        }
        None => None,
    }
}

fn history_attempt(
    job: &JobRow,
    revision: i64,
    attempt: usize,
    regrant: &RegrantRow,
    obs: Observation,
    evidence_list: &mut Vec<Value>,
) -> AttemptResult {
    let receipt = &regrant.prior_receipt;
    let prior_granted = parse_time(&regrant.granted_at).filter(|at| *at <= obs.at);
    let published = visible_event(receipt.published_at.as_deref(), obs);
    let confirmed_time = confirmation_visible(receipt, obs);
    let permalink = if receipt.permalink.as_deref().is_some_and(valid_publication_link)
        && confirmed_time.is_some()
    {
        receipt.permalink.clone()
    } else {
        None
    };
    let mut result = classify_terminal(
        job.id,
        revision,
        attempt,
        false,
        &regrant.prior_state,
        receipt,
        Some(&regrant.prior_deadline),
        prior_granted.map(|d| d.to_rfc3339()).as_deref(),
        None,
        None,
        Some(&regrant.prior_deadline),
        obs,
        true,
        None,
    );
    result.published_at = published.map(|(raw, _)| raw);
    result.confirmed_at = confirmed_time.map(|(at, _)| at.to_rfc3339());
    result.confirmation_source = confirmed_time.map(|(_, source)| source.to_owned());
    result.permalink = permalink;
    result.execution_source = "extension_prior_attempt".into();
    evidence_list.push(evidence(
        "browser_extension_regrants",
        json!({
            "id": regrant.id,
            "job_id": regrant.job,
            "prior_state": regrant.prior_state,
            "prior_deadline": regrant.prior_deadline,
            "next_deadline": regrant.deadline,
            "next_granted_at": regrant.granted_at,
        }),
    ));
    result.evidence.push(evidence(
        "browser_extension_regrants",
        json!({
            "id": regrant.id,
            "job_id": regrant.job,
            "prior_state": regrant.prior_state,
            "next_granted_at": regrant.granted_at,
        }),
    ));
    result
}

#[allow(clippy::too_many_arguments)]
fn classify_terminal(
    job_id: i64,
    revision: i64,
    attempt: usize,
    current: bool,
    raw_state: &str,
    receipt: &ReceiptFields,
    due_at: Option<&str>,
    granted_at: Option<&str>,
    claimed_at: Option<&str>,
    intent_at: Option<&str>,
    deadline: Option<&str>,
    obs: Observation,
    terminal_visible: bool,
    prep_terminal_at: Option<DateTime<Utc>>,
) -> AttemptResult {
    let confirmed_time = confirmation_visible(receipt, obs);
    let permalink_raw = receipt.permalink.as_deref();
    let permalink_valid = permalink_raw.is_some_and(valid_publication_link);
    let published = visible_event(receipt.published_at.as_deref(), obs)
        .filter(|_| confirmed_time.is_some());
    let mut result = AttemptResult {
        job_id: Some(job_id),
        revision,
        attempt,
        current,
        status: "unknown".into(),
        detail: None,
        reason: receipt.reason.clone(),
        blocked_reason: None,
        granted_at: granted_at.map(str::to_owned),
        due_at: due_at.map(str::to_owned),
        deadline_at: deadline.map(str::to_owned),
        claimed_at: claimed_at.map(str::to_owned),
        intent_at: intent_at.map(str::to_owned),
        published_at: published.map(|(raw, _)| raw),
        confirmed_at: confirmed_time.map(|(at, _)| at.to_rfc3339()),
        confirmation_source: confirmed_time.map(|(_, source)| source.to_owned()),
        permalink: if permalink_valid && confirmed_time.is_some() {
            permalink_raw.map(str::to_owned)
        } else {
            None
        },
        superseded_by_revision: None,
        execution_source: "extension".into(),
        observed_status: Some(raw_state.to_owned()),
        evidence: Vec::new(),
    };

    if raw_state == "confirmed" && confirmed_time.is_some() {
        if !permalink_valid {
            result.status = "conflict".into();
            result.detail = Some("回执标记已确认，但缺少有效原帖链接".into());
            result.blocked_reason = Some("确认回执缺原帖链接".into());
        } else {
            result.status = "confirmed".into();
            result.detail = Some("已取得确认回执与原帖链接".into());
            if let Some(by) = receipt.settled_by.as_deref() {
                result.evidence.push(evidence(
                    "receipt_confirmation_source",
                    json!({"settled_by": by, "receipt_state": receipt.state}),
                ));
            }
            if let Some((_, source)) = confirmed_time {
                if source == "published_at_legacy_fallback" {
                    result.evidence.push(evidence(
                        "receipt_confirmation_time",
                        json!({"source": source, "note": "旧回执无 settled_at，按 published_at 作为确认时刻"}),
                    ));
                }
            }
        }
        return result;
    }

    if raw_state == "published_deleted" && (terminal_visible || !obs.replay) {
        result.status = "cancelled".into();
        result.detail = Some("原帖已发布后删除；保留既有结果，不重发".into());
        result.blocked_reason = Some("原帖已删除".into());
        return result;
    }
    if raw_state == "published_unverified_delete_failed" && (terminal_visible || !obs.replay) {
        result.status = "conflict".into();
        result.detail = Some("原帖删除未获证实，可能仍在外网，需核对".into());
        result.blocked_reason = Some("删除结果未核实".into());
        return result;
    }

    let prepared_terminal_time = receipt_evidence_time(receipt, prep_terminal_at);
    let deadline_dt = deadline.and_then(parse_time);
    let intent_dt = intent_at.and_then(parse_time).filter(|at| *at <= obs.at);
    let claimed_dt = claimed_at.and_then(parse_time).filter(|at| *at <= obs.at);
    let due_dt = due_at.and_then(parse_time);

    let terminal_now = terminal_visible
        || !obs.replay
        || prepared_terminal_time.is_some_and(|at| at <= obs.at)
        // not_submitted 是已被时钟结算的终态，但收尾事实必须能证明它在观测时刻
        // 已经成立，否则就是提前报出未来结果。凭据只有两种：
        //  1. 回执里带不晚于观测时刻的收尾时间戳（结算、销账、完成等）；
        //  2. 截止已过且没有提交意图（时钟结算本身留下的结论）。
        // 只有原因码、没有时间戳的终态行，必须等截止真的到了才算收尾，
        // 否则观测时刻还没到点的单会被提前判成「明确未提交」。
        || (raw_state == "not_submitted"
            && (receipt.terminal_time().is_some_and(|at| at <= obs.at)
                || (intent_dt.is_none()
                    && deadline_dt.is_some_and(|at| at <= obs.at))))
        || (matches!(raw_state, "preparing" | "queued")
            && intent_dt.is_none()
            && deadline_dt.is_some_and(|at| at <= obs.at));

    if matches!(raw_state, "cancelled" | "withdrawn")
        && (terminal_now || receipt.reason.as_deref() == Some("schedule_withdrawn"))
    {
        result.status = "cancelled".into();
        result.detail = Some("原排期已取消".into());
        result.blocked_reason = Some("已取消".into());
        return result;
    }

    if raw_state == "not_submitted" && terminal_now {
        let reason = receipt.reason.as_deref().unwrap_or("");
        if reason == "schedule_withdrawn" {
            result.status = "cancelled".into();
            result.detail = Some("排期已撤销，未提交".into());
            result.blocked_reason = Some(reason_label(reason));
        } else {
            result.status = "not_submitted".into();
            let label = if reason.is_empty() {
                "明确未提交".to_owned()
            } else {
                reason_label(reason)
            };
            result.detail = Some(format!("明确未提交：{label}"));
            result.blocked_reason = Some(label);
        }
        return result;
    }

    if raw_state == "access_stop" && intent_dt.is_none() && terminal_now {
        result.status = "not_submitted".into();
        result.detail = Some("账号或配置停点导致未提交".into());
        result.blocked_reason = Some(reason_label("access_stop"));
        return result;
    }

    // unknown 是执行端明确交回的「结果未决」，不是排队或过窗状态：
    // 只要该状态在观测时刻已经成立（回执或意图时刻不晚于观测点），
    // 就按待核处理，不因 replay 模式而跳过。
    let unknown_visible = terminal_visible
        || !obs.replay
        || receipt.terminal_time().is_some_and(|at| at <= obs.at)
        || intent_dt.is_some();
    if raw_state == "unknown" && unknown_visible {
        if intent_dt.is_some() {
            result.status = "intent_pending".into();
            let reason = receipt.reason.clone();
            result.blocked_reason = reason.as_deref().map(reason_label);
            result.detail = Some(match reason.as_deref() {
                Some(r) => format!("已有提交意图，结果待核实（{}）", reason_label(r)),
                None => "已有提交意图，尚未取得确认回执".into(),
            });
        } else {
            result.status = "unknown".into();
            let reason = receipt.reason.clone();
            result.blocked_reason = reason.as_deref().map(reason_label);
            result.detail = Some("执行结局未知，只核对原帖，不重发".into());
        }
        return result;
    }

    if raw_state == "failed" && terminal_now {
        result.status = "unknown".into();
        result.detail = Some("执行返回失败，需核对平台原帖与原因".into());
        result.blocked_reason = receipt.reason.as_deref().map(reason_label);
        return result;
    }

    // 有提交意图但未确认：无论队列行还显示 queued/preparing，都优先按待核处理。
    if intent_dt.is_some() {
        result.status = "intent_pending".into();
        result.detail = Some("已有提交意图，尚未取得确认回执".into());
        result.blocked_reason = Some("提交意图已写，结局待核".into());
        return result;
    }

    // 与既有 settle_expired 规则一致：只有截止已到且无提交意图，才能按明确未提交收口。
    if matches!(raw_state, "queued" | "preparing")
        && deadline_dt.is_some_and(|at| at <= obs.at)
    {
        result.status = "not_submitted".into();
        let reason = if claimed_dt.is_some() {
            "expired_after_claim"
        } else {
            "expired_before_claim"
        };
        result.reason = Some(reason.into());
        result.blocked_reason = Some(reason_label(reason));
        result.detail = Some(format!("已过截止且无提交意图：{}", reason_label(reason)));
        return result;
    }

    if claimed_dt.is_some() {
        result.status = "in_flight".into();
        result.detail = Some(if deadline_dt.is_none() {
            "执行端已领取，等待提交与回执；未登记截止时间，不按领取时长判超时".into()
        } else {
            "执行端已领取，等待提交与回执".into()
        });
        return result;
    }

    if let Some(due) = due_dt {
        if due > obs.at {
            result.status = "not_due".into();
            result.detail = Some(format!(
                "排期 {} 到点，当前尚未到点",
                beijing(due_at).unwrap_or_else(|| due_at.unwrap_or("").to_owned())
            ));
        } else {
            result.status = "waiting_claim".into();
            result.detail = Some(if deadline_dt.is_none() {
                "已到目标时刻，正常等待领取；未登记截止时间，不据此报警".into()
            } else {
                "已到目标时刻，正常等待执行端领取".into()
            });
        }
        return result;
    }

    result.status = "no_due".into();
    result.detail = Some(if deadline_dt.is_none() {
        "缺少到期与截止记录；不按上次领取时间判超时".into()
    } else {
        "缺少到期时刻记录；只按已有截止规则判断，不按领取时长推断超时".into()
    });
    result
}

fn scope_state(ctx: &Context, meta: &TaskMeta, channel: Option<&str>) -> (&'static str, Option<Value>) {
    let Some(fact) = meta.fact.as_deref() else {
        return ("active", None);
    };
    let Some(links) = ctx.plan_links.get(&(meta.day.clone(), fact.to_owned())) else {
        return ("active", None);
    };
    let mut candidates: Vec<&PlanLinkRow> = links
        .iter()
        .filter(|l| channel.is_none_or(|c| l.channel == c))
        .collect();
    if candidates.is_empty() {
        candidates = links.iter().collect();
    }
    let mut status = "active";
    let mut evidence_out = None;
    for link in candidates {
        let Some(versions) = ctx.plan_versions.get(&link.plan_item_id) else {
            continue;
        };
        let Some(current) = versions.last() else {
            continue;
        };
        let withdrawn = current.withdrawn || current.event == "withdraw";
        let superseded = current.superseded_by.as_deref().is_some_and(|v| !v.is_empty());
        evidence_out = Some(json!({
            "plan_item_id": link.plan_item_id,
            "plan_item_version": current.version,
            "link_version": link.link_version,
            "fact": link.fact,
            "channel": link.channel,
            "revision": link.revision,
            "withdrawn": withdrawn,
            "superseded_by": current.superseded_by,
        }));
        if superseded {
            status = "superseded";
            break;
        }
        if withdrawn {
            status = "cancelled";
        }
    }
    (status, evidence_out)
}

fn job_attempts(ctx: &Context, job: &JobRow) -> Result<Vec<AttemptResult>> {
    let mut attempts = Vec::new();
    let mut evidence_list = Vec::new();
    let regrants = ctx.regrants.get(&job.id).cloned().unwrap_or_default();
    let prep = ctx.prep_events.get(&job.id).cloned().unwrap_or_default();

    let mut visible_regrants = Vec::new();
    for regrant in &regrants {
        if parse_time(&regrant.granted_at).is_some_and(|at| at <= ctx.obs.at) {
            visible_regrants.push(regrant.clone());
        }
    }
    for (idx, regrant) in visible_regrants.iter().enumerate() {
        attempts.push(history_attempt(
            job,
            job.rev,
            idx + 1,
            regrant,
            ctx.obs,
            &mut evidence_list,
        ));
    }

    let current_grant = parse_time(&job.granted_at);
    let current_visible = !ctx.obs.replay
        || current_grant.is_some_and(|at| at <= ctx.obs.at);
    let future_regrant = regrants
        .iter()
        .find(|r| parse_time(&r.granted_at).is_some_and(|at| at > ctx.obs.at));

    if current_visible {
        let claimed = visible_event(job.claimed_at.as_deref(), ctx.obs).map(|(s, _)| s);
        let intent = visible_event(job.intent_at.as_deref(), ctx.obs).map(|(s, _)| s);
        let prep_terminal = prep
            .iter()
            .filter(|e| matches!(e.kind.as_str(), "writeoff" | "schedule_withdrawn"))
            .filter_map(|e| parse_time(&e.at))
            .filter(|at| *at <= ctx.obs.at)
            .max();
        let terminal_visible = !ctx.obs.replay
            && !matches!(job.state.as_str(), "queued" | "preparing");
        let mut current = classify_terminal(
            job.id,
            job.rev,
            attempts.len() + 1,
            true,
            &job.state,
            &job.receipt,
            job.due_at.as_deref(),
            Some(&job.granted_at),
            claimed.as_deref(),
            intent.as_deref(),
            Some(&job.deadline),
            ctx.obs,
            terminal_visible,
            prep_terminal,
        );
        current.execution_source = "extension".into();
        // Historical regrant rows carry the pre-attempt state; evidence below is current-attempt only.
        current.evidence.push(evidence(
            "browser_extension_jobs",
            json!({
                "id": job.id,
                "task": job.task,
                "revision": job.rev,
                "engine": job.engine,
                "actor": job.actor,
                "observed_status": current.status,
                "due_at": job.due_at,
                "deadline": job.deadline,
                "claimed_at": claimed,
                "intent_at": intent,
            }),
        ));
        if let Some(at) = prep_terminal {
            current.evidence.push(evidence(
                "browser_extension_preparation_events",
                json!({"job_id": job.id, "kind": "terminal", "at": at.to_rfc3339()}),
            ));
        }
        if let Some(prior) = job.receipt.prior_intent_at.as_deref() {
            current.evidence.push(evidence(
                "browser_extension_jobs",
                json!({"id": job.id, "prior_intent_at": prior}),
            ));
        }
        attempts.push(current);
    } else if future_regrant.is_some() {
        // The current row has already been overwritten by a later regrant that did not
        // exist at the observed time. Do not expose any field from that future attempt.
        attempts.push(AttemptResult {
            job_id: Some(job.id),
            revision: job.rev,
            attempt: attempts.len() + 1,
            current: true,
            status: "unknown".into(),
            detail: Some("该次尝试已被后续重排覆盖，无法按观测时刻恢复当时状态".into()),
            reason: None,
            blocked_reason: Some("历史状态不可还原，待核对".into()),
            granted_at: None,
            due_at: None,
            deadline_at: None,
            claimed_at: None,
            intent_at: None,
            published_at: None,
            confirmed_at: None,
            confirmation_source: None,
            permalink: None,
            superseded_by_revision: None,
            execution_source: "extension_overwritten_history".into(),
            observed_status: Some(job.state.clone()),
            evidence: vec![evidence(
                "browser_extension_regrants",
                json!({"job_id": job.id, "note": "后续重排晚于观测时刻，未读取其内容"}),
            )],
        });
    }

    // Add visible prep events as evidence, without bodies or future rows.
    for event in prep
        .iter()
        .filter(|e| parse_time(&e.at).is_some_and(|at| at <= ctx.obs.at))
    {
        evidence_list.push(evidence(
            "browser_extension_preparation_events",
            json!({
                "id": event.id,
                "job_id": event.job,
                "kind": event.kind,
                "at": event.at,
                "claimed_at": event.claimed_at,
                "reschedule_due_at": event.reschedule_due_at,
                "withdrawal_at": event.withdrawal_at,
            }),
        ));
    }
    if let Some(last) = attempts.last_mut() {
        last.evidence.splice(0..0, evidence_list);
    }
    Ok(attempts)
}

fn validate_job(
    ctx: &Context,
    meta: &TaskMeta,
    job: &JobRow,
    conflicts: &mut Vec<Value>,
    evidence_list: &mut Vec<Value>,
) -> Option<(String, i64, PackageRow)> {
    let pkg_evidence = json!({
        "job_id": job.id,
        "revision": job.rev,
        "fact": job.package_fact,
        "source_task": job.source_task,
        "source_seq": job.source_seq,
        "channel": job.package_channel,
        "schema": job.package_schema,
    });
    if !job.package_present || !job.package_valid {
        push_conflict(
            conflicts,
            "job_package_invalid",
            format!("发布任务 #{} 的执行单 #{} 冻结包缺失或 JSON 无法解析", meta.id, job.id),
            pkg_evidence,
        );
        return None;
    }
    if job.package_revision != Some(job.rev) {
        push_conflict(
            conflicts,
            "job_revision_mismatch",
            format!(
                "发布任务 #{} 执行单 #{} 的冻结包版本 {:?} 与队列版本 {} 不一致",
                meta.id, job.id, job.package_revision, job.rev
            ),
            pkg_evidence,
        );
        return None;
    }
    let Some(pkg_fact) = job.package_fact.as_deref() else {
        push_conflict(
            conflicts,
            "job_fact_missing",
            format!("发布任务 #{} 执行单 #{} 的冻结包缺稿号", meta.id, job.id),
            pkg_evidence,
        );
        return None;
    };
    if meta.fact.as_deref() != Some(pkg_fact) {
        push_conflict(
            conflicts,
            "job_fact_mismatch",
            format!(
                "发布任务 #{} 的稿号 {:?} 与执行单 #{} 冻结包稿号 {} 不一致",
                meta.id, meta.fact, job.id, pkg_fact
            ),
            pkg_evidence,
        );
        return None;
    }
    let Some(source_task) = job.source_task else {
        push_conflict(
            conflicts,
            "source_task_missing",
            format!("执行单 #{} 冻结包缺来源交付任务号", job.id),
            pkg_evidence,
        );
        return None;
    };
    let Some(source_seq) = job.source_seq else {
        push_conflict(
            conflicts,
            "delivery_package_missing",
            format!("执行单 #{} 冻结包缺来源交付包序号", job.id),
            pkg_evidence,
        );
        return None;
    };
    let Some(source_pkg) = ctx.source_packages.get(&(source_task, source_seq)) else {
        push_conflict(
            conflicts,
            "delivery_package_missing",
            format!(
                "执行单 #{} 指向的来源交付包 #{} 第 {} 包不存在",
                job.id, source_task, source_seq
            ),
            pkg_evidence,
        );
        return None;
    };
    let mut mismatch = Vec::new();
    if source_pkg.day != job.day || source_pkg.day != meta.day {
        mismatch.push("业务日");
    }
    if source_pkg.fact != pkg_fact {
        mismatch.push("稿号");
    }
    if source_pkg.rev != job.rev {
        mismatch.push("版本");
    }
    if job
        .package_channel
        .as_deref()
        .is_some_and(|c| c != source_pkg.channel)
    {
        mismatch.push("渠道");
    }
    if !mismatch.is_empty() {
        push_conflict(
            conflicts,
            "delivery_package_mismatch",
            format!(
                "执行单 #{} 与来源交付包 #{} 第 {} 包的{}不一致",
                job.id,
                source_task,
                source_seq,
                mismatch.join("、")
            ),
            json!({
                "job_id": job.id,
                "source_task": source_task,
                "source_seq": source_seq,
                "job_day": job.day,
                "job_fact": pkg_fact,
                "job_revision": job.rev,
                "package_day": source_pkg.day,
                "package_fact": source_pkg.fact,
                "package_revision": source_pkg.rev,
                "package_channel": source_pkg.channel,
            }),
        );
        return None;
    }
    let Some(source_row) = ctx.source_tasks.get(&source_task) else {
        push_conflict(
            conflicts,
            "source_task_missing",
            format!("执行单 #{} 的来源交付任务 #{} 不存在", job.id, source_task),
            pkg_evidence,
        );
        return None;
    };
    if source_row.day != job.day || source_row.fact.as_deref() != Some(pkg_fact) {
        push_conflict(
            conflicts,
            "source_task_mismatch",
            format!("执行单 #{} 的来源任务 #{} 业务日或稿号不一致", job.id, source_task),
            pkg_evidence,
        );
        return None;
    }
    let Some(fingerprint) = job.fingerprint.as_deref().filter(|s| !s.is_empty()) else {
        push_conflict(
            conflicts,
            "fingerprint_missing",
            format!("执行单 #{} 冻结包缺审定指纹", job.id),
            pkg_evidence,
        );
        return None;
    };
    if source_pkg.channel == "x" {
        let auth = ctx
            .auths
            .get(&(job.day.clone(), pkg_fact.to_owned(), job.rev));
        let Some(auth) = auth else {
            push_conflict(
                conflicts,
                "authorization_missing",
                format!(
                    "执行单 #{} 缺少对应短帖排期授权（{} {} r{}）",
                    job.id, job.day, pkg_fact, job.rev
                ),
                pkg_evidence,
            );
            return None;
        };
        if auth.role_task != source_task || auth.digest != fingerprint {
            push_conflict(
                conflicts,
                "authorization_mismatch",
                format!(
                    "执行单 #{} 与短帖排期授权的来源任务或审定指纹不一致",
                    job.id
                ),
                json!({
                    "job_id": job.id,
                    "source_task": source_task,
                    "fingerprint": fingerprint,
                    "auth_role_task": auth.role_task,
                    "auth_digest": auth.digest,
                }),
            );
            return None;
        }
        evidence_list.push(evidence(
            "short_schedule_authorizations",
            json!({
                "day": auth.day,
                "fact": auth.fact,
                "revision": auth.rev,
                "role_task": auth.role_task,
                "target_at": auth.target_at,
                "authorized_at": auth.authorized_at,
                "actor": auth.actor,
            }),
        ));
    }
    let draft_key = (
        job.day.clone(),
        pkg_fact.to_owned(),
        source_pkg.channel.clone(),
        job.rev,
    );
    let draft_visible = ctx
        .drafts
        .get(&draft_key)
        .filter(|d| parse_time(&d.saved_at).is_none_or(|at| !ctx.obs.replay || at <= ctx.obs.at));
    if draft_visible.is_none() {
        push_conflict(
            conflicts,
            "draft_version_missing",
            format!(
                "执行单 #{} 对应的稿版 {} {} r{} 不存在或晚于观测时刻",
                job.id, job.day, pkg_fact, job.rev
            ),
            pkg_evidence,
        );
        return None;
    }
    evidence_list.push(evidence(
        "role_work_packages",
        json!({
            "task_id": source_pkg.task_id,
            "sequence": source_pkg.seq,
            "day": source_pkg.day,
            "fact": source_pkg.fact,
            "channel": source_pkg.channel,
            "revision": source_pkg.rev,
            "delivered_at": source_pkg.delivered_at,
            "received_at": visible_event(source_pkg.received_at.as_deref(), ctx.obs).map(|(raw, _)| raw),
        }),
    ));
    evidence_list.push(evidence(
        "source_task",
        json!({
            "id": source_row.id,
            "kind": source_row.kind,
            "day": source_row.day,
            "fact": source_row.fact,
            "state": source_row.state,
            "assignee": source_row.assignee,
            "recipient": source_row.recipient,
        }),
    ));
    if let Some(draft) = draft_visible {
        evidence_list.push(evidence(
            "draft_versions",
            json!({
                "day": draft.day,
                "fact": draft.fact,
                "channel": draft.channel,
                "revision": draft.rev,
                "saved_at": draft.saved_at,
                "review": draft.decision,
                "reviewed_at": visible_event(draft.reviewed_at.as_deref(), ctx.obs).map(|(raw, _)| raw),
            }),
        ));
    }
    Some((source_pkg.channel.clone(), source_pkg.rev, source_pkg.clone()))
}

fn handoff_view(
    meta: &TaskMeta,
    own_packages: &[PackageRow],
    events: &[(String, String)],
    obs: Observation,
    source_package: Option<&PackageRow>,
    source_task_state: Option<&str>,
) -> (String, String, Option<String>, Option<Value>) {
    let latest = own_packages.last();
    let received_event = events
        .iter()
        .filter(|(action, _)| action == "receive")
        .filter_map(|(_, at)| visible_event(Some(at), obs))
        .max_by_key(|(_, at)| *at);
    let package_json = latest.map(|p| {
        json!({
            "task_id": p.task_id,
            "sequence": p.seq,
            "day": p.day,
            "fact": p.fact,
            "channel": p.channel,
            "revision": p.rev,
            "delivered_at": p.delivered_at,
            "received_by": visible_event(p.received_at.as_deref(), obs).and(p.received_by.clone()),
            "received_at": visible_event(p.received_at.as_deref(), obs).map(|(raw, _)| raw),
        })
    });
    // 发布单的交接义务由「它实际冻结包指向的那个来源交付包」决定，不由发布工单
    // 自身的 claimed 决定。生产实测：291 张 publish 单只有 2 张真做过交付
    // （都是手工造的重复单），claimed 是发布单被派的常态，不代表欠交付。
    // 真正的判据是来源包是否已签收、版本是否与发布单一致。
    if let Some(pkg) = source_package {
        let received = pkg
            .received_at
            .as_deref()
            .and_then(parse_time)
            .is_some_and(|at| at <= obs.at);
        if received {
            return (
                "received".into(),
                format!(
                    "来源交付包 {} 第 {} 包（r{}）已签收",
                    pkg.task_id, pkg.seq, pkg.rev
                ),
                None,
                package_json,
            );
        }
        // 来源包已交未收：这是真实待交接，责任在来源单的接收人。
        return (
            "pending_receipt".into(),
            format!(
                "来源交付包 {} 第 {} 包（r{}）已交未收",
                pkg.task_id, pkg.seq, pkg.rev
            ),
            source_task_state.map(str::to_owned),
            package_json,
        );
    }

    // 没有可核对的来源包时，只能如实说明「尚无可核对的来源交付包」，
    // 不得按发布工单的 claimed 推断欠交付：生产实测 291 张 publish 单只有
    // 2 张真做过交付，claimed 是发布单被派的常态。
    match meta.state.as_str() {
        "received" => ("received".into(), "原单已签收".into(), None, package_json),
        "delivered" => {
            let received = latest
                .and_then(|p| visible_event(p.received_at.as_deref(), obs))
                .is_some()
                || (latest.is_none() && received_event.is_some());
            if received {
                (
                    "received".into(),
                    "原单交付包已签收".into(),
                    None,
                    package_json,
                )
            } else if let Some(pkg) = latest {
                (
                    "pending_receipt".into(),
                    format!("原单交付包 {} 第 {} 包已交未收", pkg.task_id, pkg.seq),
                    Some(meta.recipient.clone()),
                    package_json,
                )
            } else {
                (
                    "pending_receipt".into(),
                    "原单已登记交付，接收人尚未签收".into(),
                    Some(meta.recipient.clone()),
                    package_json,
                )
            }
        }
        "claimed" => (
            "no_source_package".into(),
            "尚无可核对的来源交付包（发布单已被领取，但来源稿交付记录不在可核范围）".into(),
            None,
            package_json,
        ),
        "assigned" => (
            "pending_claim".into(),
            "原单尚未领取".into(),
            Some(meta.assignee.clone()),
            package_json,
        ),
        other => (
            "unknown".into(),
            format!("原单状态 {other} 未识别"),
            Some(meta.assignee.clone()),
            package_json,
        ),
    }
}

/// 已确认发布时的交接结论。发布事实成立，发布本身不再有剩余动作；
/// 是否还欠交接，只看来源交付包是否已签收，不看发布工单自身的 claimed。
fn confirmed_handoff(
    ctx: &Context,
    meta: &TaskMeta,
) -> (String, String, Option<String>, Option<String>, String, bool) {
    let own_packages = ctx.own_packages.get(&meta.id).cloned().unwrap_or_default();
    let events = ctx
        .task_events
        .get(&meta.id)
        .cloned()
        .unwrap_or_default();
    let source_binding = ctx.source_package_for(meta.id);
    let source_recipient = source_binding
        .as_ref()
        .and_then(|(_, r)| r.clone())
        .unwrap_or_else(|| meta.recipient.clone());
    let (handoff, handoff_label, handoff_owner, _) = handoff_view(
        meta,
        &own_packages,
        &events,
        ctx.obs,
        source_binding.as_ref().map(|(p, _)| p),
        Some(&source_recipient),
    );
    if handoff == "received" {
        return (
            "no_action".into(),
            "no_action".into(),
            None,
            Some(handoff_label),
            "已发布且有原帖链接，不再建议发布；来源交付包已签收，原单交接已完成，回采按每日流程".to_owned(),
            true,
        );
    }
    let owner = handoff_owner.clone().unwrap_or_else(|| meta.recipient.clone());
    (
        "no_action".into(),
        "no_action".into(),
        Some(owner.clone()),
        Some(handoff_label.clone()),
        format!(
            "已发布且有原帖链接，不再建议发布；仅剩交接未完成：{handoff_label}，由 {owner} 处理"
        ),
        false,
    )
}

fn build_publication(
    ctx: &Context,
    meta: &TaskMeta,
    draft: Option<Value>,
    times_attempt: Option<&AttemptResult>,
    attempts: &[AttemptResult],
    evidence_list: Vec<Value>,
    conflicts: Vec<Value>,
    mut group: String,
    status: &str,
    detail: Option<String>,
    next_action: &str,
    next_step: String,
    owner: Option<String>,
    owner_role: Option<String>,
    blocked_reason: Option<String>,
    permalink: Option<String>,
    scope: &str,
    scope_evidence: Option<Value>,
) -> Value {
    let own_packages = ctx.own_packages.get(&meta.id).cloned().unwrap_or_default();
    let events = ctx
        .task_events
        .get(&meta.id)
        .cloned()
        .unwrap_or_default();
    let source_binding = ctx.source_package_for(meta.id);
    let source_package = source_binding.as_ref().map(|(p, _)| p);
    let source_recipient = source_binding
        .as_ref()
        .and_then(|(_, r)| r.clone())
        .unwrap_or_else(|| meta.recipient.clone());
    let (handoff, handoff_label, handoff_owner, delivery_package) =
        handoff_view(
            meta,
            &own_packages,
            &events,
            ctx.obs,
            source_package,
            Some(&source_recipient),
        );
    if conflicts.is_empty() && group.is_empty() {
        group = match status {
            "confirmed" => "no_action".into(),
            "not_due" | "waiting_claim" | "in_flight" => "waiting_external".into(),
            "not_submitted" | "delivery_pending" | "authorized_unqueued" => "actionable".into(),
            "cancelled" | "superseded" => "no_action".into(),
            _ => "needs_review".into(),
        };
    }
    let times = times_attempt.map(|a| {
        json!({
            "granted_at": a.granted_at,
            "due_at": a.due_at,
            "deadline_at": a.deadline_at,
            "claimed_at": a.claimed_at,
            "intent_at": a.intent_at,
            "published_at": a.published_at,
            "confirmed_at": a.confirmed_at,
        })
    }).unwrap_or_else(|| json!({
        "granted_at": null,
        "due_at": null,
        "deadline_at": null,
        "claimed_at": null,
        "intent_at": null,
        "published_at": null,
        "confirmed_at": null,
    }));
    let times_beijing = json!({
        "granted_at": beijing(times["granted_at"].as_str()),
        "due_at": beijing(times["due_at"].as_str()),
        "deadline_at": beijing(times["deadline_at"].as_str()),
        "claimed_at": beijing(times["claimed_at"].as_str()),
        "intent_at": beijing(times["intent_at"].as_str()),
        "published_at": beijing(times["published_at"].as_str()),
        "confirmed_at": beijing(times["confirmed_at"].as_str()),
    });
    let actual_status = if !conflicts.is_empty() {
        "conflict"
    } else {
        status
    };
    let actual_label = status_label(actual_status);
    // 只有明确的交接未完成才算待办。no_source_package 是缺证据，不是待办：
    // 证据不足不得报成需要谁处理。
    let handoff_pending = matches!(
        handoff.as_str(),
        "pending_receipt" | "pending_delivery" | "pending_claim"
    );
    // 已确认发布但来源交付包确实待签收：发布事实成立，仍有一件真实待办，
    // 归入可办理；交接已完成则保持无需动作。两者的发布结论都不变。
    if actual_status == "confirmed" && handoff_pending {
        group = "actionable".into();
    }
    let mut evidence_out = evidence_list;
    if let Some(scope_ev) = scope_evidence {
        evidence_out.push(evidence("plan_items", scope_ev));
    }
    let attempt_json: Vec<Value> = attempts.iter().map(|a| a.to_json(ctx.obs)).collect();
    json!({
        "schema": "role_work_publication_v1",
        "note": BODY_MARKER_NOTE,
        "observed_at": ctx.obs.at.to_rfc3339(),
        "observed_at_beijing": beijing_at(ctx.obs.at),
        "group": group,
        "group_label": group_label(&group),
        "status": actual_status,
        "actual_result": actual_label,
        "detail": detail,
        "next_action": next_action,
        "next_step": next_step,
        "owner": owner,
        "owner_role": owner_role,
        "blocked_reason": blocked_reason,
        "scope": scope,
        "draft": draft,
        "times": times,
        "times_beijing": times_beijing,
        "permalink": permalink,
        "work_order": {
            "id": meta.id,
            "state": meta.state,
            "assignee": meta.assignee,
            "recipient": meta.recipient,
            "handoff": handoff,
            "handoff_label": handoff_label,
            "handoff_owner": handoff_owner,
            "delivery_package": delivery_package,
            "preserved_legacy_state": true,
            "source_package": source_package.map(|p| {
                json!({
                    "task_id": p.task_id,
                    "sequence": p.seq,
                    "day": p.day,
                    "fact": p.fact,
                    "channel": p.channel,
                    "revision": p.rev,
                    "delivered_at": p.delivered_at,
                    "received_by": visible_event(p.received_at.as_deref(), ctx.obs)
                        .and(p.received_by.clone()),
                    "received_at": visible_event(p.received_at.as_deref(), ctx.obs)
                        .map(|(raw, _)| raw),
                })
            }),
        },
        "pending_handoff": handoff_pending,
        "pending_handoff_label": handoff_label,
        "pending_handoff_owner": handoff_owner,
        "reason": times_attempt.and_then(|a| a.reason.clone()),
        "execution_count": attempts.len(),
        "attempts": attempt_json,
        "conflicts": conflicts,
        "evidence": evidence_out,
    })
}

fn derive_task(ctx: &Context, meta: &TaskMeta) -> Result<Value> {
    let obs = ctx.obs;
    let mut conflicts = Vec::new();
    let mut evidence_list = Vec::new();
    let mut job_models: Vec<(JobRow, Vec<AttemptResult>, Option<PackageRow>)> = Vec::new();
    let mut channel_hint: Option<String> = None;
    let mut revision_hint: Option<i64> = None;

    let mut jobs = ctx.jobs_by_task.get(&meta.id).cloned().unwrap_or_default();
    jobs.sort_by_key(|j| (j.rev, j.id));
    for job in &jobs {
        let prep = ctx.prep_events.get(&job.id).cloned().unwrap_or_default();
        let regrants = ctx.regrants.get(&job.id).cloned().unwrap_or_default();
        let mut first_times: Vec<DateTime<Utc>> = Vec::new();
        if let Some(at) = parse_time(&job.granted_at) {
            first_times.push(at);
        }
        first_times.extend(regrants.iter().filter_map(|r| parse_time(&r.granted_at)));
        first_times.extend(
            prep.iter()
                .filter(|e| matches!(e.kind.as_str(), "atomic_release" | "reschedule"))
                .filter_map(|e| parse_time(&e.at)),
        );
        let first_at = first_times.into_iter().min();
        if obs.replay && first_at.is_some_and(|at| at > obs.at) {
            continue;
        }
        if revision_hint.is_none() {
            revision_hint = Some(job.rev);
        }
        revision_hint = Some(revision_hint.unwrap_or(job.rev).max(job.rev));

        if let Some((channel, rev, pkg)) =
            validate_job(ctx, meta, job, &mut conflicts, &mut evidence_list)
        {
            if channel_hint.is_none() {
                channel_hint = Some(channel.clone());
            }
            revision_hint = Some(revision_hint.unwrap_or(rev).max(rev));
            if pkg
                .received_at
                .as_deref()
                .and_then(parse_time)
                .is_none_or(|at| at > obs.at)
            {
                // Keep mapping info for conflict/precondition handling below.
                job_models.push((job.clone(), job_attempts(ctx, job)?, Some(pkg)));
                continue;
            }
            let attempts = job_attempts(ctx, job)?;
            job_models.push((job.clone(), attempts, Some(pkg)));
        } else {
            job_models.push((job.clone(), job_attempts(ctx, job)?, None));
        }
    }

    // Mark older negative attempts as superseded once a newer revision exists.
    let max_rev = job_models
        .iter()
        .flat_map(|(_, attempts, _)| attempts.iter().map(|a| a.revision))
        .max();
    let mut all_attempts: Vec<AttemptResult> = Vec::new();
    for (_, attempts, _) in job_models.iter_mut() {
        for attempt in attempts.iter_mut() {
            if max_rev.is_some_and(|max| attempt.revision < max)
                && matches!(
                    attempt.status.as_str(),
                    "not_submitted" | "cancelled" | "superseded"
                )
            {
                let prior_status = attempt.status.clone();
                attempt.status = "superseded".into();
                attempt.superseded_by_revision = max_rev;
                attempt.detail = Some(format!(
                    "旧版{}；已被新版 r{} 接替，仅保留历史",
                    status_label(&prior_status),
                    max_rev.unwrap_or_default()
                ));
            }
            all_attempts.push(attempt.clone());
        }
    }
    all_attempts.sort_by_key(|a| (a.revision, a.job_id.unwrap_or(0), a.attempt));
    // current 只标每个执行单的最后一次尝试：旧版本与同单的更早尝试都不是当前状态。
    {
        let mut last_index: HashMap<(i64, i64), usize> = HashMap::new();
        for (idx, attempt) in all_attempts.iter().enumerate() {
            last_index.insert(
                (attempt.revision, attempt.job_id.unwrap_or_default()),
                idx,
            );
        }
        for (idx, attempt) in all_attempts.iter_mut().enumerate() {
            attempt.current = last_index
                .get(&(attempt.revision, attempt.job_id.unwrap_or_default()))
                == Some(&idx);
            if attempt.status == "superseded" {
                // 已被新版替代的版本不是当前状态，只是历史记录。
                attempt.current = false;
            }
        }
    }

    let plan_scope = scope_state(ctx, meta, channel_hint.as_deref());
    let scope = plan_scope.0;
    let scope_evidence = plan_scope.1.clone();

    // Pick a visible draft for display even when no job exists.
    let selected_draft = if let Some(channel) = channel_hint.as_deref() {
        revision_hint.and_then(|rev| {
            ctx.drafts
                .get(&(meta.day.clone(), meta.fact.clone().unwrap_or_default(), channel.to_owned(), rev))
                .filter(|d| parse_time(&d.saved_at).is_none_or(|at| !obs.replay || at <= obs.at))
                .map(|d| (d.channel.clone(), d.rev, d.decision.clone()))
        })
    } else {
        None
    };
    let draft_value = selected_draft.map(|(channel, rev, review)| {
        json!({
            "fact": meta.fact,
            "channel": channel,
            "channel_label": channel_label(&channel),
            "revision": rev,
            "review": review,
        })
    });

    // Confirmed attempts and unresolved intents dominate the whole publication order.
    let confirmed: Vec<&AttemptResult> = all_attempts.iter().filter(|a| a.is_confirmed()).collect();
    let unresolved: Vec<&AttemptResult> = all_attempts.iter().filter(|a| a.is_unresolved()).collect();
    let active: Vec<&AttemptResult> = all_attempts.iter().filter(|a| a.is_active()).collect();
    let source_unreceived: Option<(PackageRow, String)> = job_models
        .iter()
        .filter_map(|(_, _, pkg)| pkg.as_ref())
        .find(|pkg| {
            pkg.received_at
                .as_deref()
                .and_then(parse_time)
                .is_none_or(|at| at > obs.at)
        })
        .map(|pkg| {
            let recipient = ctx
                .source_tasks
                .get(&pkg.task_id)
                .map(|t| t.recipient.clone())
                .unwrap_or_else(|| meta.recipient.clone());
            (pkg.clone(), recipient)
        });

    if confirmed.len() > 1 {
        push_conflict(
            &mut conflicts,
            "multiple_confirmed_attempts",
            "同一发布任务存在多个已确认版本，不能按其中一次成功判整单完成",
            json!({"jobs": confirmed.iter().map(|a| a.job_id).collect::<Vec<_>>()}),
        );
    }
    if !confirmed.is_empty() && !unresolved.is_empty() {
        push_conflict(
            &mut conflicts,
            "confirmed_with_unresolved_intent",
            "已有版本确认发布，但仍有提交意图或未知结局待核清",
            json!({
                "confirmed_jobs": confirmed.iter().map(|a| a.job_id).collect::<Vec<_>>(),
                "unresolved_jobs": unresolved.iter().map(|a| a.job_id).collect::<Vec<_>>(),
            }),
        );
    }
    if !confirmed.is_empty() && !active.is_empty() {
        push_conflict(
            &mut conflicts,
            "confirmed_with_active_attempt",
            "已有版本确认发布，但另有版本仍在排队或执行，存在重复外发风险",
            json!({"active_jobs": active.iter().map(|a| a.job_id).collect::<Vec<_>>()}),
        );
    }
    // Prefer the latest attempt as the time/evidence anchor.
    let primary = all_attempts
        .iter()
        .rev()
        .find(|a| a.current)
        .or_else(|| all_attempts.last())
        .or_else(|| confirmed.first().copied())
        .or_else(|| unresolved.first().copied());
    let permalink = if confirmed.len() == 1 {
        confirmed[0].permalink.clone()
    } else {
        None
    };

    if !conflicts.is_empty() {
        let has_unresolved = !unresolved.is_empty();
        let next_step = if has_unresolved {
            "只核对未决版本的原帖并按对账入口登记；其他版本已成功也不能消除该异常，未核清前不得重排重发".to_owned()
        } else {
            "回读原单与关联记录，先核清冲突；未核清前不给发布建议，不得重排重发".to_owned()
        };
        return Ok(build_publication(
            ctx,
            meta,
            draft_value,
            primary,
            &all_attempts,
            evidence_list,
            conflicts,
            "needs_review".into(),
            "conflict",
            Some("执行记录、交付包、授权、稿版或确认证据之间存在未消除冲突".into()),
            "review_conflict",
            next_step,
            Some("经办人".into()),
            Some("经办人".into()),
            Some("证据冲突，未核清前不得重发".into()),
            permalink,
            scope,
            scope_evidence,
        ));
    }

    if confirmed.len() == 1 {
        let attempt = confirmed[0];
        // 发布事实成立：发布本身不再有剩余动作。原单是否还欠交接，由
        // pending_handoff 字段单独表达，不与发布动作混为一谈。
        let (group, next_action, owner, _handoff_label, next_step, _handoff_done) =
            confirmed_handoff(ctx, meta);
        let detail = if scope != "active" {
            format!(
                "发布已确认；原清单后续状态为{}，保留既有发布结果",
                if scope == "superseded" { "已替代" } else { "已取消/暂停" }
            )
        } else {
            "已取得确认回执与原帖链接；原工单状态保持不变".to_owned()
        };
        return Ok(build_publication(
            ctx,
            meta,
            draft_value,
            Some(attempt),
            &all_attempts,
            evidence_list,
            conflicts,
            group,
            "confirmed",
            Some(detail),
            &next_action,
            next_step,
            owner.clone(),
            // 没有待处理人时不填角色，避免界面把「无需动作」读成一个岗位。
            owner.as_ref().map(|_| "原单相应岗位".to_owned()),
            None,
            attempt.permalink.clone(),
            scope,
            scope_evidence,
        ));
    }

    if let Some((pkg, recipient)) = source_unreceived {
        let attempt = primary.cloned();
        return Ok(build_publication(
            ctx,
            meta,
            draft_value.or_else(|| {
                Some(json!({
                    "fact": meta.fact,
                    "channel": pkg.channel,
                    "channel_label": channel_label(&pkg.channel),
                    "revision": pkg.rev,
                    "review": null,
                }))
            }),
            attempt.as_ref(),
            &all_attempts,
            evidence_list,
            conflicts,
            "actionable".into(),
            "delivery_pending",
            Some(format!(
                "来源交付包 #{} 第 {} 包已交未收，不能推定已发布",
                pkg.task_id, pkg.seq
            )),
            "sign_source_package",
            format!(
                "先由 {recipient} 签收来源交付包 #{} 第 {} 包；未签收前不推定已发，也不继续排期",
                pkg.task_id, pkg.seq
            ),
            Some(recipient),
            Some("原接收人".into()),
            Some("来源交付包待签收".into()),
            None,
            scope,
            scope_evidence,
        ));
    }

    if !unresolved.is_empty() {
        let attempt = unresolved
            .iter()
            .max_by_key(|a| (a.revision, a.job_id.unwrap_or(0), a.attempt))
            .copied()
            .unwrap_or_else(|| unresolved[0]);
        let status = attempt.status.as_str();
        return Ok(build_publication(
            ctx,
            meta,
            draft_value,
            Some(attempt),
            &all_attempts,
            evidence_list,
            conflicts,
            "needs_review".into(),
            status,
            attempt.detail.clone().or_else(|| Some("结局未核实，不得重发".into())),
            "verify_original_post",
            "只核对平台原帖并按对账入口登记；未核实前不得重排重发".into(),
            Some(meta.assignee.clone()),
            Some("发布负责人".into()),
            attempt
                .blocked_reason
                .clone()
                .or_else(|| Some("平台结局待核，严禁重发".into())),
            None,
            scope,
            scope_evidence,
        ));
    }

    if scope == "superseded" {
        return Ok(build_publication(
            ctx,
            meta,
            draft_value,
            primary,
            &all_attempts,
            evidence_list,
            conflicts,
            "no_action".into(),
            "superseded",
            Some("原范围已被替代，保留既有结果".into()),
            "no_action",
            "本单不再发布；由替代范围继续办理".into(),
            Some(meta.assignee.clone()),
            Some("原负责人".into()),
            Some("已被替代".into()),
            None,
            scope,
            scope_evidence,
        ));
    }
    if scope == "cancelled" {
        return Ok(build_publication(
            ctx,
            meta,
            draft_value,
            primary,
            &all_attempts,
            evidence_list,
            conflicts,
            "no_action".into(),
            "cancelled",
            Some("原范围已取消或暂停，保留既有结果".into()),
            "no_action",
            "停该范围；如需恢复，须由原负责人给出明确新指令".into(),
            Some(meta.assignee.clone()),
            Some("原负责人".into()),
            Some("原范围已取消或暂停".into()),
            None,
            scope,
            scope_evidence,
        ));
    }

    if let Some(attempt) = primary {
        match attempt.status.as_str() {
            "not_due" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    Some(attempt),
                    &all_attempts,
                    evidence_list,
                    conflicts,
                    "waiting_external".into(),
                    "not_due",
                    attempt.detail.clone(),
                    "wait_until_due",
                    "未到期，等待到点由扩展自动领取提交；无需人工动作".into(),
                    Some("扩展自动".into()),
                    Some("原执行岗".into()),
                    None,
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            "waiting_claim" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    Some(attempt),
                    &all_attempts,
                    evidence_list,
                    conflicts,
                    "waiting_external".into(),
                    "waiting_claim",
                    attempt.detail.clone(),
                    "wait_for_claim",
                    "已到目标时刻，正常等待扩展在截止前领取；无需人工动作".into(),
                    Some("扩展自动".into()),
                    Some("原执行岗".into()),
                    None,
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            "in_flight" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    Some(attempt),
                    &all_attempts,
                    evidence_list,
                    conflicts,
                    "waiting_external".into(),
                    "in_flight",
                    attempt.detail.clone(),
                    "wait_for_execution_result",
                    "执行端已领取，等待提交结果与回执，不重复派单".into(),
                    Some("扩展自动".into()),
                    Some("原执行岗".into()),
                    None,
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            "not_submitted" => {
                let reason = attempt.reason.as_deref().unwrap_or("");
                let timeout = reason.starts_with("expired_");
                let next_step = if timeout {
                    "窗口已过且无提交意图；核对授权与缺件，如需重试须明确重新排期，系统不自动重投".into()
                } else {
                    format!(
                        "明确未提交；由发布负责人核对原因与授权后决定是否重新办理，不自动补发（{}）",
                        attempt
                            .blocked_reason
                            .clone()
                            .unwrap_or_else(|| reason_label(reason))
                    )
                };
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    Some(attempt),
                    &all_attempts,
                    evidence_list,
                    conflicts,
                    "actionable".into(),
                    "not_submitted",
                    attempt.detail.clone(),
                    "review_not_submitted",
                    next_step,
                    Some(meta.assignee.clone()),
                    Some("发布负责人".into()),
                    attempt.blocked_reason.clone(),
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            "cancelled" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    Some(attempt),
                    &all_attempts,
                    evidence_list,
                    conflicts,
                    "no_action".into(),
                    "cancelled",
                    attempt.detail.clone(),
                    "no_action",
                    format!(
                        "原排期已取消；无待办人。如需恢复，须由原负责人 {} 明确重新授权入队，不自动重投",
                        meta.assignee
                    ),
                    // 已取消的单没有待处理人：owner 留空，原经办人另列在 work_order。
                    None,
                    None,
                    attempt.blocked_reason.clone(),
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            "no_due" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    Some(attempt),
                    &all_attempts,
                    evidence_list,
                    conflicts,
                    "needs_review".into(),
                    "no_due",
                    attempt.detail.clone(),
                    "review_schedule",
                    "缺少到期/截止记录，先核对原排期；不得按上次领取时间判超时".into(),
                    Some(meta.assignee.clone()),
                    Some("发布负责人".into()),
                    Some("排期缺少到期/截止记录".into()),
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            "unknown" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    Some(attempt),
                    &all_attempts,
                    evidence_list,
                    conflicts,
                    "needs_review".into(),
                    "unknown",
                    attempt.detail.clone(),
                    "verify_original_post",
                    "状态未知，只核对平台原帖并按对账入口登记；未核实前不得重排重发".into(),
                    Some(meta.assignee.clone()),
                    Some("发布负责人".into()),
                    attempt.blocked_reason.clone(),
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            _ => {}
        }
    }

    derive_no_visible_jobs(
        ctx,
        meta,
        draft_value,
        evidence_list,
        conflicts,
        scope,
        scope_evidence,
    )
}

fn derive_no_visible_jobs(
    ctx: &Context,
    meta: &TaskMeta,
    mut draft_value: Option<Value>,
    mut evidence_list: Vec<Value>,
    conflicts: Vec<Value>,
    scope: &str,
    scope_evidence: Option<Value>,
) -> Result<Value> {
    let obs = ctx.obs;
    let fact = meta.fact.clone().unwrap_or_default();
    let key = (meta.day.clone(), fact.clone());
    let manuals = ctx.manuals.get(&key).cloned().unwrap_or_default();
    let chosen_channel = draft_value
        .as_ref()
        .and_then(|d| d["channel"].as_str())
        .map(str::to_owned);
    let manual = manuals
        .iter()
        .filter(|m| chosen_channel.as_deref().is_none_or(|c| m.channel == c))
        .max_by_key(|m| m.rev)
        .or_else(|| manuals.iter().max_by_key(|m| m.rev));

    let manual_known = manual.and_then(|m| {
        let known_at = m
            .observed_at
            .as_deref()
            .or(m.reported_at.as_deref())
            .and_then(parse_time);
        Some((m, known_at))
    });
    if let Some((m, known_at)) = manual_known {
        let post_url = http_link(m.url.as_deref())
            .or_else(|| m.post_id.as_deref().map(|id| format!("https://x.com/ymtuanlive/status/{id}")));
        let known_visible = !obs.replay || known_at.is_some_and(|at| at <= obs.at);
        if known_visible && post_url.is_some() && m.post_id.is_some() {
            let permalink = post_url.clone();
            let confirmed_at = known_at.filter(|at| *at <= obs.at).map(|at| at.to_rfc3339());
            let published_at = visible_event(m.published_at.as_deref(), obs).map(|(raw, _)| raw);
            let manual_attempt = AttemptResult {
                job_id: None,
                revision: m.rev,
                attempt: 1,
                current: true,
                status: "confirmed".into(),
                detail: Some("人工渠道已确认原帖".into()),
                reason: None,
                blocked_reason: None,
                granted_at: None,
                due_at: m.planned_at.clone(),
                deadline_at: None,
                claimed_at: None,
                intent_at: None,
                published_at,
                confirmed_at,
                confirmation_source: Some("manual_x_handoffs.observed_at".into()),
                permalink: permalink.clone(),
                superseded_by_revision: None,
                execution_source: "manual_x_handoff".into(),
                observed_status: Some("manual".into()),
                evidence: vec![evidence(
                    "manual_x_handoffs",
                    json!({
                        "day": m.day,
                        "fact": m.fact,
                        "channel": m.channel,
                        "revision": m.rev,
                        "post_id": m.post_id,
                        "published_at": m.published_at,
                        "observed_at": m.observed_at,
                    }),
                )],
            };
            let attempts = vec![manual_attempt.clone()];
            evidence_list.push(evidence(
                "manual_x_handoffs",
                json!({
                    "day": m.day,
                    "fact": m.fact,
                    "channel": m.channel,
                    "revision": m.rev,
                    "post_id": m.post_id,
                    "url": m.url,
                    "published_at": m.published_at,
                    "observed_at": m.observed_at,
                }),
            ));
            if draft_value.is_none() {
                draft_value = Some(json!({
                    "fact": m.fact,
                    "channel": m.channel,
                    "channel_label": channel_label(&m.channel),
                    "revision": m.rev,
                    "review": null,
                }));
            }
            let (group, next_action, owner, _handoff_label, next_step, _handoff_done) =
                confirmed_handoff(ctx, meta);
            return Ok(build_publication(
                ctx,
                meta,
                draft_value,
                Some(&manual_attempt),
                &attempts,
                evidence_list,
                conflicts,
                group,
                "confirmed",
                Some("人工渠道已取得原帖证据".into()),
                &next_action,
                next_step,
                owner,
                Some("原单相应岗位".into()),
                None,
                permalink,
                scope,
                scope_evidence,
            ));
        }
        let planned = visible_event(m.planned_at.as_deref(), obs);
        if planned.is_some() {
            evidence_list.push(evidence(
                "manual_x_handoffs",
                json!({
                    "day": m.day,
                    "fact": m.fact,
                    "channel": m.channel,
                    "revision": m.rev,
                    "planned_at": m.planned_at,
                }),
            ));
            return Ok(build_publication(
                ctx,
                meta,
                draft_value.or_else(|| {
                    Some(json!({
                        "fact": m.fact,
                        "channel": m.channel,
                        "channel_label": channel_label(&m.channel),
                        "revision": m.rev,
                        "review": null,
                    }))
                }),
                None,
                &[],
                evidence_list,
                conflicts,
                "waiting_external".into(),
                "manual_scheduled",
                Some("人工渠道已登记平台排期，尚无公开原帖回执".into()),
                "verify_manual_post",
                "核对平台原帖；未确认前不重复排期或重发".into(),
                Some(meta.assignee.clone()),
                Some("发布负责人".into()),
                Some("人工渠道已排期，待原帖确认".into()),
                None,
                scope,
                scope_evidence,
            ));
        }
        let prepared = visible_event(Some(&m.prepared_at), obs);
        if prepared.is_some() {
            evidence_list.push(evidence(
                "manual_x_handoffs",
                json!({
                    "day": m.day,
                    "fact": m.fact,
                    "channel": m.channel,
                    "revision": m.rev,
                    "prepared_at": m.prepared_at,
                }),
            ));
        }
    }

    if scope == "superseded" {
        return Ok(build_publication(
            ctx,
            meta,
            draft_value,
            None,
            &[],
            evidence_list,
            conflicts,
            "no_action".into(),
            "superseded",
            Some("原范围已被替代，无待执行发布".into()),
            "no_action",
            "本单不再发布，无待处理人；由替代范围继续办理".into(),
            // 已被替代的单没有待处理人：owner 留空，原经办人另列在 work_order。
            None,
            None,
            Some("已被替代".into()),
            None,
            scope,
            scope_evidence,
        ));
    }
    if scope == "cancelled" {
        return Ok(build_publication(
            ctx,
            meta,
            draft_value,
            None,
            &[],
            evidence_list,
            conflicts,
            "no_action".into(),
            "cancelled",
            Some("原范围已取消或暂停，无待执行发布".into()),
            "no_action",
            format!(
                "停该范围，无待处理人；如需恢复，须由原负责人 {} 给出明确新指令",
                meta.assignee
            ),
            // 已取消或暂停的范围没有待处理人：owner 留空，原经办人另列在 work_order。
            None,
            None,
            Some("原范围已取消或暂停".into()),
            None,
            scope,
            scope_evidence,
        ));
    }

    let mut auth_list = ctx
        .auths_by_day_fact
        .get(&key)
        .cloned()
        .unwrap_or_default();
    auth_list.retain(|a| parse_time(&a.authorized_at).is_none_or(|at| !obs.replay || at <= obs.at));
    auth_list.sort_by_key(|a| a.rev);
    let auth = auth_list.last();
    if let Some(auth) = auth {
        if draft_value.is_none() {
            draft_value = Some(json!({
                "fact": auth.fact,
                "channel": "x",
                "channel_label": "X",
                "revision": auth.rev,
                "review": null,
            }));
        }
        evidence_list.push(evidence(
            "short_schedule_authorizations",
            json!({
                "day": auth.day,
                "fact": auth.fact,
                "revision": auth.rev,
                "role_task": auth.role_task,
                "target_at": auth.target_at,
                "authorized_at": auth.authorized_at,
                "actor": auth.actor,
                "platform_url": if !obs.replay { auth.platform_url.clone() } else { None },
            }),
        ));
        let target_dt = parse_time(&auth.target_at);
        if !obs.replay && auth.state == "confirmed" && auth.platform_url.is_some() {
            let permalink = auth.platform_url.clone();
            let manual_attempt = AttemptResult {
                job_id: None,
                revision: auth.rev,
                attempt: 1,
                current: true,
                status: "confirmed".into(),
                detail: Some("授权表已记录确认原帖，无扩展队列单".into()),
                reason: None,
                blocked_reason: None,
                granted_at: None,
                due_at: Some(auth.target_at.clone()),
                deadline_at: None,
                claimed_at: None,
                intent_at: None,
                published_at: None,
                confirmed_at: None,
                confirmation_source: Some("short_schedule_authorizations.platform_evidence".into()),
                permalink: permalink.clone(),
                superseded_by_revision: None,
                execution_source: "manual_authorization".into(),
                observed_status: Some("manual".into()),
                evidence: Vec::new(),
            };
            let attempts = vec![manual_attempt.clone()];
            let (group, next_action, owner, _handoff_label, next_step, _handoff_done) =
                confirmed_handoff(ctx, meta);
            return Ok(build_publication(
                ctx,
                meta,
                draft_value,
                Some(&manual_attempt),
                &attempts,
                evidence_list,
                conflicts,
                group,
                "confirmed",
                Some("授权表已记录确认原帖".into()),
                &next_action,
                next_step,
                owner,
                Some("原单相应岗位".into()),
                None,
                permalink,
                scope,
                scope_evidence,
            ));
        }
        match auth.state.as_str() {
            "withdrawn" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    None,
                    &[],
                    evidence_list,
                    conflicts,
                    "no_action".into(),
                    "cancelled",
                    Some("授权已撤回，没有执行队列单".into()),
                    "no_action",
                    "原排期已取消；无待办，如需恢复须由原负责人明确重新授权入队，不自动重投".into(),
                    Some(meta.assignee.clone()),
                    Some("原负责人".into()),
                    Some("授权已撤回".into()),
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            "submitting" | "outcome_unknown" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    None,
                    &[],
                    evidence_list,
                    conflicts,
                    "needs_review".into(),
                    "intent_pending",
                    Some("授权已进入提交或结果未知状态，但没有可核对的执行单".into()),
                    "verify_original_post",
                    "只核对平台原帖并按对账入口登记；未核实前不得重排重发".into(),
                    Some(meta.assignee.clone()),
                    Some("发布负责人".into()),
                    Some("授权结果未知，外发状态待核".into()),
                    if !obs.replay { auth.platform_url.clone() } else { None },
                    scope,
                    scope_evidence,
                ));
            }
            "extension_dispatch" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    None,
                    &[],
                    evidence_list,
                    conflicts,
                    "needs_review".into(),
                    "conflict",
                    Some("授权已消费为扩展派发，但全库找不到对应执行单".into()),
                    "review_conflict",
                    "先核对授权消费与执行队列记录，不推定已发，也不自动重投".into(),
                    Some("经办人".into()),
                    Some("经办人".into()),
                    Some("授权已派发但无执行单".into()),
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            "confirmed" => {
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    None,
                    &[],
                    evidence_list,
                    conflicts,
                    "needs_review".into(),
                    "unknown",
                    Some("授权标记已确认，但缺少可核对的执行单或有效原帖链接".into()),
                    "verify_original_post",
                    "核对原帖与执行单关联；未核实前不推定已发，也不重发".into(),
                    Some(meta.assignee.clone()),
                    Some("发布负责人".into()),
                    Some("授权确认缺执行证据".into()),
                    if !obs.replay { auth.platform_url.clone() } else { None },
                    scope,
                    scope_evidence,
                ));
            }
            "authorized" => {
                let elapsed = target_dt.is_some_and(|at| at <= obs.at);
                let next_step = if elapsed {
                    "已放行但未入队且目标时刻已过：核对后重新办理入队，或明确不再发布；系统不自动重投".into()
                } else {
                    "已放行但未找到队列执行单：核对入队链路，目标时刻前不得推定已执行".into()
                };
                return Ok(build_publication(
                    ctx,
                    meta,
                    draft_value,
                    None,
                    &[],
                    evidence_list,
                    conflicts,
                    "actionable".into(),
                    "authorized_unqueued",
                    Some(if elapsed {
                        "授权已放行，但目标时刻已过仍无执行单".into()
                    } else {
                        "授权已放行，但尚未发现队列执行单".into()
                    }),
                    "check_unqueued_authorization",
                    next_step,
                    Some(meta.assignee.clone()),
                    Some("发布负责人".into()),
                    Some("已放行未入队".into()),
                    None,
                    scope,
                    scope_evidence,
                ));
            }
            _ => {}
        }
    }

    // No execution association: keep the original recipient accountable for verifying it.
    if draft_value.is_none() {
        let mut latest: Option<&DraftRow> = None;
        if let Some(rows) = ctx.drafts_by_day_fact.get(&key) {
            for row in rows {
                if parse_time(&row.saved_at).is_some_and(|at| obs.replay && at > obs.at) {
                    continue;
                }
                if latest.is_none_or(|cur| {
                    row.rev > cur.rev
                        || (row.rev == cur.rev && row.channel == "x" && cur.channel != "x")
                }) {
                    latest = Some(row);
                }
            }
        }
        if let Some(d) = latest {
            draft_value = Some(json!({
                "fact": d.fact,
                "channel": d.channel,
                "channel_label": channel_label(&d.channel),
                "revision": d.rev,
                "review": d.decision,
            }));
            evidence_list.push(evidence(
                "draft_versions",
                json!({
                    "day": d.day,
                    "fact": d.fact,
                    "channel": d.channel,
                    "revision": d.rev,
                    "saved_at": d.saved_at,
                }),
            ));
        }
    }
    Ok(build_publication(
        ctx,
        meta,
        draft_value,
        None,
        &[],
        evidence_list,
        conflicts,
        "needs_review".into(),
        "not_scheduled",
        Some("未找到扩展队列、人工发布确认或有效授权关联".into()),
        "check_execution_link",
        "请原接收人核对原单：区分未排期、手动发布、历史渠道或缺记录；未核实前不推定已发，也不建议重发".into(),
        Some(meta.recipient.clone()),
        Some("原接收人".into()),
        Some("无执行关联".into()),
        None,
        scope,
        scope_evidence,
    ))
}

fn derive_website_publication(c: &Connection, task_id: i64, obs: Observation) -> Result<Option<Value>> {
    let row: Option<(
        String, String, String, String, Option<i64>, Option<String>, Option<String>, Option<String>,
        Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>,
    )> = c
        .query_row(
            "SELECT w.day,w.state,w.assignee,w.recipient,p.id,p.status,p.slug,p.zh_url,p.en_url,
                    p.zh_published_at,p.en_published_at,p.updated_at,p.source_kind,p.title,p.x_post_url
             FROM role_work w
             LEFT JOIN website_publications p ON p.role_work_id=w.id
             WHERE w.id=?1",
            [task_id],
            |r| {
                Ok((
                    r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?,
                    r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?, r.get(12)?, r.get(13)?, r.get(14)?,
                ))
            },
        )
        .optional()?;
    let Some((
        day, work_state, assignee, recipient, pub_id, ledger_status, slug, zh_url, en_url,
        zh_at, en_at, updated_at, source_kind, title, x_post_url,
    )) = row else {
        return Ok(None);
    };
    if obs.replay && updated_at.as_deref().is_some_and(|at| !visible_at(at, obs)) {
        return Ok(None);
    }
    let ledger_status = ledger_status.unwrap_or_else(|| "missing".to_owned());
    let (status, group, detail, next_step) = match ledger_status.as_str() {
        "published" => (
            "confirmed",
            "no_action",
            "官网中英双语公开 URL 已登记并闭环".to_owned(),
            "无需动作；如需更正链接请走官网博客台账".to_owned(),
        ),
        "zh_published" => (
            "in_flight",
            "actionable",
            "中文官网已上线，待补英文译本".to_owned(),
            "登记同 slug 的 https://ymtuan.live/en/blog/ 公开链接".to_owned(),
        ),
        "pending_sync" => (
            "not_submitted",
            "actionable",
            "官网博客待同步：尚未登记中文公开 URL".to_owned(),
            "登记 https://ymtuan.live/blog/ 中文公开链接，随后补英文译本".to_owned(),
        ),
        _ => (
            "not_scheduled",
            "needs_review",
            "官网任务缺少 website_publications 台账联接".to_owned(),
            "先扫描/回填官网台账，再登记公开 URL".to_owned(),
        ),
    };
    let permalink = zh_url.as_deref().filter(|u| valid_website_blog_link(u)).map(str::to_owned);
    let confirmed_at = if ledger_status == "published" { en_at.clone().or(zh_at.clone()) } else { None };
    let times = json!({
        "granted_at": null,
        "due_at": null,
        "deadline_at": null,
        "claimed_at": null,
        "intent_at": null,
        "published_at": zh_at.clone(),
        "confirmed_at": confirmed_at.clone(),
    });
    let handoff = match work_state.as_str() {
        "assigned" => "pending_claim",
        "claimed" => "pending_delivery",
        "delivered" => "pending_receipt",
        _ => "complete",
    };
    let owner = if status == "confirmed" { Value::Null } else { json!(assignee) };
    let evidence_list = vec![evidence(
        "website_publications",
        json!({
            "id": pub_id,
            "source_kind": source_kind,
            "status": ledger_status,
            "slug": slug,
            "zh_url": zh_url,
            "en_url": en_url,
            "updated_at": updated_at,
        }),
    )];
    Ok(Some(json!({
        "schema": "role_work_publication_v1",
        "note": BODY_MARKER_NOTE,
        "observed_at": obs.at.to_rfc3339(),
        "observed_at_beijing": beijing_at(obs.at),
        "group": group,
        "group_label": group_label(group),
        "status": status,
        "actual_result": status_label(status),
        "detail": detail,
        "next_action": if status == "confirmed" { "none" } else { "record_website_urls" },
        "next_step": next_step,
        "owner": owner,
        "owner_role": if status == "confirmed" { Value::Null } else { json!("网站同步负责人") },
        "blocked_reason": null,
        "scope": "website_publication",
        "draft": null,
        "times": times,
        "times_beijing": {
            "granted_at": null,
            "due_at": null,
            "deadline_at": null,
            "claimed_at": null,
            "intent_at": null,
            "published_at": beijing(zh_at.as_deref()),
            "confirmed_at": beijing(confirmed_at.as_deref()),
        },
        "permalink": permalink,
        "website": {
            "publication_id": pub_id,
            "source_kind": source_kind,
            "title": title,
            "status": ledger_status,
            "slug": slug,
            "zh_url": zh_url,
            "en_url": en_url,
            "x_post_url": x_post_url,
        },
        "work_order": {
            "id": task_id,
            "day": day,
            "state": work_state,
            "assignee": assignee,
            "recipient": recipient,
            "handoff": handoff,
            "handoff_label": handoff,
            "handoff_owner": assignee,
            "delivery_package": null,
            "preserved_legacy_state": true,
            "source_package": null,
        },
        "pending_handoff": handoff != "complete",
        "pending_handoff_label": handoff,
        "pending_handoff_owner": assignee,
        "reason": null,
        "execution_count": 0,
        "attempts": [],
        "conflicts": [],
        "evidence": evidence_list,
    })))
}

pub(crate) fn attach_publication(
    c: &Connection,
    tasks: &mut [Value],
    obs: Observation,
    day: Option<&str>,
) -> Result<()> {
    let metas: Vec<TaskMeta> = tasks
        .iter()
        .filter(|t| t["kind"].as_str() == Some("publish"))
        .filter_map(|t| {
            Some(TaskMeta {
                id: t["id"].as_i64()?,
                // 日列表的任务对象不带 day 字段（由端点路径给出），这里允许外部补齐。
                day: day
                    .map(str::to_owned)
                    .or_else(|| t["day"].as_str().map(str::to_owned))?,
                fact: t["fact"].as_str().map(str::to_owned),
                state: t["state"].as_str().unwrap_or("unknown").to_owned(),
                assignee: t["assignee"].as_str().unwrap_or("").to_owned(),
                recipient: t["recipient"].as_str().unwrap_or("").to_owned(),
            })
        })
        .collect();
    let has_website_tasks = tasks
        .iter()
        .any(|t| matches!(t["kind"].as_str(), Some("website_publish" | "website_sync")));
    if metas.is_empty() && !has_website_tasks {
        return Ok(());
    }
    let mut views = BTreeMap::new();
    if !metas.is_empty() {
        let ctx = load_context(c, &metas, obs)?;
        for meta in &metas {
            views.insert(meta.id, derive_task(&ctx, meta)?);
        }
    }
    for task in tasks.iter_mut() {
        if task["kind"].as_str() == Some("publish") {
            if let Some(id) = task["id"].as_i64() {
                if let Some(view) = views.get(&id) {
                    task["publication"] = view.clone();
                }
            }
        } else if matches!(task["kind"].as_str(), Some("website_publish" | "website_sync")) {
            if let Some(id) = task["id"].as_i64() {
                if let Some(view) = derive_website_publication(c, id, obs)? {
                    task["publication"] = view;
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn summary(rows: &[Value], obs: Observation) -> Value {
    let mut publish_tasks = 0usize;
    let mut execution_attempts = 0usize;
    let mut groups = BTreeMap::<String, usize>::new();
    let mut statuses = BTreeMap::<String, usize>::new();
    // 到期未领的当前有效单：只认「当前这一次尝试仍待领取」，
    // 不把已确认发布、已提交待核与已收尾的失败混进来。
    let mut due_unclaimed = 0usize;
    let mut due_unclaimed_in_window = 0usize;
    let mut due_unclaimed_overdue = 0usize;
    let mut due_unclaimed_without_due_record = 0usize;
    let mut not_yet_due = 0usize;
    // 当前逾期待领的工单号，便于直接定位到具体单。
    let mut overdue_unclaimed_tasks: Vec<Value> = Vec::new();
    // 历史已终结的未领过期单：已收尾、单列，不与当前业务混算。
    let mut historical_expired_unclaimed = 0usize;
    let mut historical_expired_unclaimed_tasks: Vec<Value> = Vec::new();
    for row in rows {
        if let Some(pubv) = row.get("publication") {
            publish_tasks += 1;
            execution_attempts += pubv["execution_count"].as_u64().unwrap_or(0) as usize;
            if let Some(group) = pubv["group"].as_str() {
                *groups.entry(group.to_owned()).or_default() += 1;
            }
            let status = pubv["status"].as_str().unwrap_or("unknown").to_owned();
            *statuses.entry(status.clone()).or_default() += 1;
            match status.as_str() {
                "waiting_claim" => {
                    // 当前这次尝试已到点、还没人领、也还没过截止：正常等待领取。
                    due_unclaimed += 1;
                    due_unclaimed_in_window += 1;
                }
                "not_due" => not_yet_due += 1,
                "no_due" => {
                    // 没有到期记录：既不算正常等待，也不判超期，只如实报缺记录。
                    due_unclaimed_without_due_record += 1;
                }
                "not_submitted" => {
                    // 明确未提交是已被时钟结算过的终态，属于已收尾的历史，
                    // 不是「当前待领」。要算当前逾期待领，必须同时满足：
                    //  1. 这次尝试确实没被领过（有 claimed_at 就是领过了，绝不算未领）；
                    //  2. 这次尝试到观测时刻仍未收尾（执行单仍是 queued/preparing 形态，
                    //     说明只是刚过截止、还没被结算）；
                    //  3. 这次尝试就是当前有效尝试（未被新版接替）。
                    // 已被结算成 not_submitted 的历史单只单列，不与当前业务混算。
                    let claimed = pubv["times"]["claimed_at"].as_str().is_some_and(|v| !v.is_empty());
                    let deadline_passed = pubv["times"]["deadline_at"]
                        .as_str()
                        .and_then(parse_time)
                        .is_some_and(|at| at <= obs.at);
                    // 当前有效尝试：未被新版接替的那一次。旧版被替代只是历史，
                    // 不能用来排除当前这次真实到期未领的超期。
                    let current_attempt = pubv["attempts"].as_array().and_then(|list| {
                        list.iter()
                            .find(|a| {
                                a["current"] == json!(true) && a["status"] != json!("superseded")
                            })
                    });
                    // 当前这次尝试仍未收尾（执行单还是 queued/preparing），
                    // 只是刚过截止、还没被时钟结算。
                    let still_open = current_attempt.is_some_and(|a| {
                        matches!(
                            a["observed_status"].as_str(),
                            Some("queued") | Some("preparing")
                        )
                    });
                    // 当前这次尝试自身被新版接替：它不是当前有效尝试。
                    let current_superseded = pubv["attempts"].as_array().is_some_and(|list| {
                        list.iter()
                            .any(|a| a["current"] == json!(true) && a["status"] == json!("superseded"))
                    });
                    if !claimed && deadline_passed && !current_superseded {
                        if still_open {
                            // 当前这次尝试仍未收尾，只是刚过截止：当前逾期待领异常。
                            due_unclaimed += 1;
                            due_unclaimed_overdue += 1;
                            overdue_unclaimed_tasks.push(
                                pubv["work_order"]["id"].clone(),
                            );
                        } else {
                            // 已被时钟结算过的终态。只有收尾原因确实是过期类，
                            // 才算「未领就过期」；因其他原因失败的终态单
                            // （撤销、销账、账号未确认等）不是未领过期，不计。
                            let reason = pubv["reason"].as_str().unwrap_or("");
                            if reason.starts_with("expired_") {
                                historical_expired_unclaimed += 1;
                                historical_expired_unclaimed_tasks.push(
                                    pubv["work_order"]["id"].clone(),
                                );
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    for key in ["actionable", "waiting_external", "needs_review", "no_action"] {
        groups.entry(key.to_owned()).or_default();
    }
    json!({
        "observed_at": obs.at.to_rfc3339(),
        "observed_at_beijing": beijing_at(obs.at),
        "open_tasks": rows.len(),
        "publish_tasks": publish_tasks,
        "publish_execution_attempts": execution_attempts,
        "publication_groups": groups,
        "publication_statuses": statuses,
        "due_unclaimed": {
            "note": "只统计当前这次尝试仍待领取的单；已确认发布、已提交待核与已收尾的失败不计入",
            "total": due_unclaimed,
            "waiting_in_window": due_unclaimed_in_window,
            "overdue": due_unclaimed_overdue,
            "not_yet_due": not_yet_due,
            "without_due_record": due_unclaimed_without_due_record,
            "without_due_record_note": "缺少到期记录的单既不计入正常等待，也不判超期；只提示补齐排期记录",
            "overdue_task_ids": overdue_unclaimed_tasks,
            "historical_expired_unclaimed": historical_expired_unclaimed,
            "historical_expired_unclaimed_task_ids": historical_expired_unclaimed_tasks,
            "historical_note": "历史已终结的未领过期单：已被时钟结算，不再是当前待领，单列不与当前业务混算",
        },
        "schedule_readiness": {
            "due_unclaimed_now": due_unclaimed_in_window,
            "due_unclaimed_overdue": due_unclaimed_overdue,
            "not_yet_due": not_yet_due,
            "without_due_record": due_unclaimed_without_due_record,
        },
    })
}

#[cfg(test)]
mod publish_work_tests;
