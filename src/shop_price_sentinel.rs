use crate::{connection, invalid, same_host, ApiResult, App};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Datelike, NaiveDate, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::{Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::Networking::WinHttp::*;

pub(crate) const TASK: &str = "shop_price_sentinel";
const ROUND_BUDGET: Duration = Duration::from_secs(90);
#[cfg(not(test))] const REQUEST_TIMEOUT_MS: u32 = 10_000;
#[cfg(test)] const REQUEST_TIMEOUT_MS: u32 = 700;
const WIRE_MAX: usize = 1024 * 1024;
const MAX_ERROR_CHARS: usize = 500;
const MAX_SUMMARY_CHARS: usize = 180;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Parameters {
    pub enabled: bool,
    pub base_url: String,
    pub interval_minutes: i64,
    pub min_delta_cents: i64,
    pub flagship_keywords: Vec<String>,
}

impl Default for Parameters {
    fn default() -> Self {
        Self {
            enabled: true,
            base_url: "https://shop.ymtuan.live".to_owned(),
            interval_minutes: 60,
            min_delta_cents: 100,
            flagship_keywords: ["GPT Plus", "Claude pro", "Gemini", "Cursor", "Grok"]
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
        }
    }
}

impl Parameters {
    pub(crate) fn valid(&self) -> bool {
        if !(15..=1440).contains(&self.interval_minutes)
            || !(1..=100_000).contains(&self.min_delta_cents)
            || self.flagship_keywords.is_empty()
            || self.flagship_keywords.len() > 10
        {
            return false;
        }
        let mut seen = HashSet::new();
        if !self.flagship_keywords.iter().all(|word| {
            let word = word.trim();
            !word.is_empty()
                && word.chars().count() <= 40
                && !word.chars().any(char::is_control)
                && seen.insert(word.to_lowercase())
        }) {
            return false;
        }
        endpoint(&self.base_url).is_ok()
    }

    pub(crate) fn ranges() -> Value {
        json!({
            "base_url":"https:// 生产域名；仅测试允许 http://127.0.0.1[:port]，不可带路径/查询",
            "interval_minutes":[15,1440],
            "min_delta_cents":[1,100000],
            "flagship_keywords":"1–10 个非空唯一关键词，每个最多 40 字"
        })
    }
}

#[derive(Clone, Debug)]
struct Endpoint {
    host: String,
    port: u16,
    secure: bool,
}

fn endpoint(raw: &str) -> Result<Endpoint> {
    let url = raw.trim().trim_end_matches('/');
    ensure!(
        !url.is_empty()
            && url.len() <= 200
            && url.bytes().all(|b| (33..127).contains(&b))
            && !url.contains(['#', '\\', '@', '?']),
        "商城 base_url 含不允许的字符"
    );
    let (secure, rest) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else {
        anyhow::bail!("商城 base_url 必须使用 https://，测试仅可用 http://127.0.0.1")
    };
    ensure!(!rest.contains('/'), "商城 base_url 不可携带路径");
    let (host, port) = match rest.split_once(':') {
        Some((host, port)) => (host, port.parse::<u16>().context("商城 base_url 端口无效")?),
        None => (rest, if secure { 443 } else { 80 }),
    };
    ensure!(!host.is_empty() && host.len() <= 253, "商城 base_url 主机无效");
    if secure {
        ensure!(
            host.contains('.')
                && host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
                && host.parse::<std::net::IpAddr>().is_err(),
            "生产商城 base_url 仅接受 HTTPS 域名"
        );
    } else {
        ensure!(host == "127.0.0.1", "HTTP base_url 仅允许测试回环 127.0.0.1");
    }
    Ok(Endpoint { host: host.to_ascii_lowercase(), port, secure })
}

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS shop_price_runs(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          started_at TEXT NOT NULL,
          finished_at TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('ok','error','blocked')),
          categories_checked INTEGER NOT NULL DEFAULT 0,
          items_checked INTEGER NOT NULL DEFAULT 0,
          changes_count INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          trigger TEXT NOT NULL CHECK(trigger IN ('scheduled','manual'))
        );
        CREATE INDEX IF NOT EXISTS shop_price_runs_started ON shop_price_runs(started_at,id);
        CREATE TABLE IF NOT EXISTS shop_price_items(
          item_id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          category_id INTEGER NOT NULL,
          category_name TEXT NOT NULL,
          price_cents INTEGER NOT NULL,
          price_text TEXT NOT NULL,
          stock_state INTEGER NOT NULL,
          stock_label TEXT NOT NULL,
          delivery_way INTEGER NOT NULL,
          recommend INTEGER NOT NULL,
          active INTEGER NOT NULL,
          first_seen_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          raw_hash TEXT NOT NULL,
          absent_success_runs INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS shop_price_items_active ON shop_price_items(active,category_id,item_id);
        CREATE TABLE IF NOT EXISTS shop_price_changes(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          day TEXT NOT NULL,
          run_id INTEGER NOT NULL REFERENCES shop_price_runs(id) ON DELETE CASCADE,
          item_id INTEGER NOT NULL,
          item_name TEXT NOT NULL,
          category_name TEXT NOT NULL,
          change_kind TEXT NOT NULL CHECK(change_kind IN ('price_drop','price_rise','new_item','restocked','sold_out','delisted')),
          old_price_cents INTEGER,
          new_price_cents INTEGER,
          delta_cents INTEGER,
          delta_pct_bp INTEGER,
          old_stock_label TEXT,
          new_stock_label TEXT,
          detected_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS shop_price_changes_day ON shop_price_changes(day,id);
        CREATE INDEX IF NOT EXISTS shop_price_changes_item ON shop_price_changes(item_id,detected_at);",
    )?;
    ensure_column(
        c,
        "shop_price_items",
        "absent_success_runs",
        "ALTER TABLE shop_price_items ADD COLUMN absent_success_runs INTEGER NOT NULL DEFAULT 0",
    )?;
    Ok(())
}

fn ensure_column(c: &Connection, table: &str, name: &str, ddl: &str) -> Result<()> {
    let mut q = c.prepare(&format!("PRAGMA table_info({table})"))?;
    let exists = q.query_map([], |r| r.get::<_, String>(1))?.any(|n| n.as_deref() == Ok(name));
    drop(q);
    if !exists {
        c.execute_batch(ddl)?;
    }
    Ok(())
}

fn now_string() -> String {
    Utc::now().to_rfc3339()
}

fn beijing_day(at: DateTime<Utc>) -> String {
    at.with_timezone(&chrono::FixedOffset::east_opt(28800).unwrap())
        .date_naive()
        .to_string()
}

fn beijing_today() -> String {
    beijing_day(Utc::now())
}

#[derive(Clone)]
struct RunningInfo {
    trigger: String,
    started_at: String,
}

fn running_slot() -> &'static Mutex<Option<RunningInfo>> {
    static SLOT: OnceLock<Mutex<Option<RunningInfo>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn running_info() -> Option<RunningInfo> {
    running_slot().lock().ok().and_then(|slot| slot.clone())
}

struct RunningGuard;
impl Drop for RunningGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = running_slot().lock() {
            *slot = None;
        }
    }
}

fn start_check(db: PathBuf, trigger: &str) -> Result<bool> {
    {
        let mut slot = running_slot().lock().unwrap();
        if slot.is_some() {
            return Ok(false);
        }
        *slot = Some(RunningInfo { trigger: trigger.to_owned(), started_at: now_string() });
    }
    let trigger_owned = trigger.to_owned();
    let spawned = thread::Builder::new()
        .name("shop-price-sentinel".to_owned())
        .spawn(move || {
            let _guard = RunningGuard;
            crate::pool::enter_write_role();
            if let Err(error) = run_once(&db, &trigger_owned) {
                eprintln!("商城行情哨兵巡检失败：{error:#}");
            }
        });
    if let Err(error) = spawned {
        if let Ok(mut slot) = running_slot().lock() {
            *slot = None;
        }
        return Err(error).context("商城行情哨兵线程启动失败");
    }
    Ok(true)
}

pub(crate) fn tick(app: &App) -> Result<()> {
    if running_info().is_some() {
        return Ok(());
    }
    let c = connection(&app.db)?;
    let (_, parameters) = crate::task_parameters::shop_price_sentinel(&c)?;
    if !parameters.enabled {
        return Ok(());
    }
    let latest_started: Option<String> = c
        .query_row(
            "SELECT started_at FROM shop_price_runs ORDER BY id DESC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let due = latest_started.as_deref().is_none_or(|raw| {
        DateTime::parse_from_rfc3339(raw)
            .map(|at| at.with_timezone(&Utc) + chrono::Duration::minutes(parameters.interval_minutes) <= Utc::now())
            .unwrap_or(true)
    });
    drop(c);
    if due {
        start_check(app.db.clone(), "scheduled")?;
    }
    Ok(())
}

#[derive(Clone, Debug)]
struct Category {
    id: i64,
    name: String,
}

#[derive(Clone, Debug)]
struct Product {
    item_id: i64,
    name: String,
    category_id: i64,
    category_name: String,
    price_cents: i64,
    price_text: String,
    stock_state: i64,
    stock_label: String,
    delivery_way: i64,
    recommend: i64,
    raw_hash: String,
}

impl Product {
    fn sold_out(&self) -> bool {
        sold_out(self.stock_state, &self.stock_label)
    }
}

#[derive(Debug)]
struct Catalog {
    categories_checked: i64,
    items: Vec<Product>,
}

struct FetchProblem {
    blocked: bool,
    message: String,
    categories_checked: i64,
    items_checked: i64,
}

impl std::fmt::Debug for FetchProblem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FetchProblem")
            .field("blocked", &self.blocked)
            .field("message", &self.message)
            .field("categories_checked", &self.categories_checked)
            .field("items_checked", &self.items_checked)
            .finish()
    }
}

#[derive(Debug)]
struct HttpStatusFailure {
    status: u32,
    blocked: bool,
    detail: String,
}

impl std::fmt::Display for HttpStatusFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "商城公开接口 HTTP {}：{}", self.status, self.detail)
    }
}
impl std::error::Error for HttpStatusFailure {}

fn cents_from_decimal(text: &str) -> Result<(i64, String)> {
    let text = text.trim().trim_start_matches('+');
    ensure!(!text.is_empty() && text.len() <= 32, "商品价格文本无效");
    let (dollars, fraction) = text.split_once('.').unwrap_or((text, ""));
    ensure!(
        !dollars.is_empty()
            && dollars.len() <= 9
            && dollars.bytes().all(|b| b.is_ascii_digit())
            && fraction.len() <= 2
            && fraction.bytes().all(|b| b.is_ascii_digit()),
        "商品价格最多保留两位小数且不得为负"
    );
    let dollars = dollars.parse::<i64>()?;
    let cents = match fraction.len() {
        0 => 0,
        1 => (fraction.as_bytes()[0] - b'0') as i64 * 10,
        _ => fraction.parse::<i64>()?,
    };
    let total = dollars * 100 + cents;
    Ok((total, format!("{}.{:02}", total / 100, total % 100)))
}

fn price_value(value: &Value) -> Result<(i64, String)> {
    match value {
        Value::String(text) => cents_from_decimal(text),
        Value::Number(number) => cents_from_decimal(&number.to_string()),
        _ => anyhow::bail!("商品价格字段不是数字或数字字符串"),
    }
}

fn text_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.trim().to_owned(),
        Value::Number(number) => number.to_string(),
        Value::Bool(flag) => flag.to_string(),
        _ => String::new(),
    }
}

fn integer_value(value: &Value, field: &str) -> Result<i64> {
    match value {
        Value::Number(number) => number.as_i64().context(format!("商品字段 {field} 不是整数")),
        Value::String(text) => text.trim().parse::<i64>().context(format!("商品字段 {field} 不是整数字符串")),
        _ => anyhow::bail!("商品字段 {field} 缺失或类型无效"),
    }
}

fn sold_out(stock_state: i64, stock_label: &str) -> bool {
    stock_state == 0 || (stock_label.contains("售罄") && !stock_label.contains("即将售罄"))
}

fn product_hash(product: &Product) -> String {
    let stable = json!({
        "item_id":product.item_id,
        "name":product.name,
        "category_id":product.category_id,
        "category_name":product.category_name,
        "price_cents":product.price_cents,
        "stock_state":product.stock_state,
        "stock_label":product.stock_label,
        "delivery_way":product.delivery_way,
        "recommend":product.recommend,
    });
    format!("{:x}", Sha256::digest(stable.to_string().as_bytes()))
}

fn parse_category(raw: &Value) -> Result<Option<Category>> {
    let object = raw.as_object().context("商城分类行不是对象")?;
    let id = integer_value(&object["id"], "category.id")?;
    let name = object["name"].as_str().unwrap_or("").trim();
    ensure!(id > 0 && !name.is_empty() && name.chars().count() <= 80, "商城分类 ID 或名称无效");
    let active = object["status"].as_i64().unwrap_or(1) == 1 && object["hide"].as_i64().unwrap_or(0) == 0;
    Ok(active.then(|| Category { id, name: name.to_owned() }))
}

fn parse_product(raw: &Value, fallback: &Category) -> Result<Option<Product>> {
    let object = raw.as_object().context("商城商品行不是对象")?;
    let item_id = integer_value(&object["id"], "id")?;
    ensure!(item_id > 0, "商品 ID 必须为正整数");
    let name = object["name"].as_str().unwrap_or("").trim();
    ensure!(!name.is_empty() && name.chars().count() <= 300, "商品名称无效");
    if object["status"].as_i64().unwrap_or(1) != 1 || object["hide"].as_i64().unwrap_or(0) != 0 {
        return Ok(None);
    }
    let price_source = if object.get("user_price").is_some_and(|v| !v.is_null()) {
        &object["user_price"]
    } else {
        &object["price"]
    };
    let (price_cents, price_text) = price_value(price_source).context("商品价格解析失败")?;
    let stock_state = integer_value(&object["stock_state"], "stock_state")?;
    let stock_label = text_value(&object["stock"]);
    ensure!(stock_label.chars().count() <= 80, "商品库存文本过长");
    let mut category_id = integer_value(&object["category_id"], "category_id").unwrap_or(fallback.id);
    let mut category_name = fallback.name.clone();
    if let Some(category) = object["category"].as_object() {
        if let Some(id) = category["id"].as_i64().filter(|id| *id > 0) {
            category_id = id;
        }
        if let Some(name) = category["name"].as_str().map(str::trim).filter(|name| !name.is_empty()) {
            category_name = name.chars().take(80).collect();
        }
    }
    ensure!(category_id > 0 && !category_name.is_empty(), "商品主分类无效");
    let delivery_way = integer_value(&object["delivery_way"], "delivery_way").unwrap_or(0);
    let recommend = integer_value(&object["recommend"], "recommend").unwrap_or(0);
    let mut product = Product {
        item_id,
        name: name.to_owned(),
        category_id,
        category_name,
        price_cents,
        price_text,
        stock_state,
        stock_label,
        delivery_way,
        recommend,
        raw_hash: String::new(),
    };
    product.raw_hash = product_hash(&product);
    Ok(Some(product))
}

struct HttpResponse {
    status: u32,
    body: String,
}

fn http_get(endpoint: &Endpoint, path: &str, deadline: Instant) -> Result<HttpResponse> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    ensure!(!remaining.is_zero(), "商城巡检整轮时间预算已耗尽");
    let timeout = remaining.as_millis().clamp(1, REQUEST_TIMEOUT_MS as u128) as i32;
    let mode = if endpoint.secure { WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY } else { WINHTTP_ACCESS_TYPE_NO_PROXY };
    let user_agent = crate::public_read::utf16("Yangmao-Ops shop price sentinel");
    let host = crate::public_read::utf16(&endpoint.host);
    let method = crate::public_read::utf16("GET");
    let path = crate::public_read::utf16(path);
    unsafe {
        let session = crate::public_read::Handle::checked(WinHttpOpen(
            user_agent.as_ptr(),
            mode,
            null(),
            null(),
            0,
        ))
        .map_err(anyhow::Error::from)?;
        crate::public_read::ok(WinHttpSetTimeouts(session.0, timeout, timeout, timeout, timeout))?;
        let connect = crate::public_read::Handle::checked(WinHttpConnect(
            session.0,
            host.as_ptr(),
            endpoint.port,
            0,
        ))
        .map_err(anyhow::Error::from)?;
        let request = crate::public_read::Handle::checked(WinHttpOpenRequest(
            connect.0,
            method.as_ptr(),
            path.as_ptr(),
            null(),
            null(),
            null(),
            if endpoint.secure { WINHTTP_FLAG_SECURE } else { 0 },
        ))
        .map_err(anyhow::Error::from)?;
        let headers = crate::public_read::utf16(
            "Accept: application/json\r\nAccept-Encoding: gzip, deflate\r\nCache-Control: no-cache",
        );
        crate::public_read::ok(WinHttpAddRequestHeaders(
            request.0,
            headers.as_ptr(),
            u32::MAX,
            WINHTTP_ADDREQ_FLAG_ADD,
        ))?;
        let flags = WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_AUTHENTICATION | WINHTTP_DISABLE_REDIRECTS;
        crate::public_read::ok(WinHttpSetOption(
            request.0,
            WINHTTP_OPTION_DISABLE_FEATURE,
            (&flags as *const u32).cast(),
            4,
        ))?;
        crate::public_read::ok(WinHttpSendRequest(request.0, null(), 0, null(), 0, 0, 0))?;
        crate::public_read::ok(WinHttpReceiveResponse(request.0, null_mut()))?;
        let mut status = 0u32;
        let mut length = 4;
        crate::public_read::ok(WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null(),
            (&mut status as *mut u32).cast(),
            &mut length,
            null_mut(),
        ))?;
        let encoding = {
            let mut buf = vec![0u16; 128];
            let mut size = (buf.len() * 2) as u32;
            let found = WinHttpQueryHeaders(
                request.0,
                WINHTTP_QUERY_CONTENT_ENCODING,
                null(),
                buf.as_mut_ptr().cast(),
                &mut size,
                null_mut(),
            );
            if found == 0 || size as usize > buf.len() * 2 {
                None
            } else {
                String::from_utf16(&buf[..size as usize / 2])
                    .ok()
                    .map(|v| v.trim_matches('\0').trim().to_ascii_lowercase())
                    .filter(|v| !v.is_empty())
            }
        };
        let mut body = Vec::new();
        let mut data = [0u8; 8192];
        loop {
            if Instant::now() >= deadline {
                anyhow::bail!("商城公开接口读取超过整轮时间预算");
            }
            let mut count = 0;
            crate::public_read::ok(WinHttpReadData(
                request.0,
                data.as_mut_ptr().cast(),
                data.len() as u32,
                &mut count,
            ))?;
            if count == 0 {
                break;
            }
            if body.len() + count as usize > WIRE_MAX {
                anyhow::bail!("商城公开接口响应超过 1 MiB 上限");
            }
            body.extend_from_slice(&data[..count as usize]);
        }
        let body = crate::public_read::w1_text(&body, encoding.as_deref())?.into_owned();
        Ok(HttpResponse { status, body })
    }
}

fn envelope_data(body: &str) -> Result<Vec<Value>> {
    let value: Value = serde_json::from_str(body).context("商城公开接口响应不是有效 JSON")?;
    ensure!(value["code"].as_i64() == Some(200), "商城公开接口业务 code 非 200");
    value["data"].as_array().cloned().context("商城公开接口 data 不是数组")
}

fn looks_like_cloudflare(body: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    lower.contains("cloudflare") || lower.contains("cf-chl") || lower.contains("just a moment") || lower.contains("attention required")
}

fn get_data_array(endpoint: &Endpoint, path: &str, deadline: Instant) -> Result<Vec<Value>> {
    let response = http_get(endpoint, path, deadline)?;
    if response.status != 200 {
        let lower = response.body.to_ascii_lowercase();
        let blocked = matches!(response.status, 401 | 403 | 429) || looks_like_cloudflare(&lower);
        return Err(anyhow::Error::new(HttpStatusFailure {
            status: response.status,
            blocked,
            detail: response.body.chars().take(160).collect(),
        }));
    }
    if looks_like_cloudflare(&response.body) && !response.body.trim_start().starts_with('{') {
        return Err(anyhow::Error::new(HttpStatusFailure {
            status: response.status,
            blocked: true,
            detail: "Cloudflare 挑战页".to_owned(),
        }));
    }
    envelope_data(&response.body)
}

fn fetch_catalog_inner(parameters: &Parameters, categories_checked: &mut i64, items_checked: &mut i64) -> Result<Catalog> {
    let endpoint = endpoint(&parameters.base_url)?;
    let deadline = Instant::now() + ROUND_BUDGET;
    let categories_raw = get_data_array(&endpoint, "/user/api/index/data", deadline)?;
    let mut categories = Vec::new();
    for raw in &categories_raw {
        if let Some(category) = parse_category(raw)? {
            categories.push(category);
        }
    }
    ensure!(!categories.is_empty(), "商城公开接口没有可用分类");
    let mut products = BTreeMap::new();
    for category in &categories {
        let path = format!("/user/api/index/commodity?categoryId={}", category.id);
        let rows = get_data_array(&endpoint, &path, deadline)?;
        *categories_checked += 1;
        for raw in &rows {
            *items_checked += 1;
            if let Some(mut product) = parse_product(raw, category)? {
                if let Some(canonical) = categories.iter().find(|known| known.id == product.category_id) {
                    if product.category_name != canonical.name {
                        product.category_name = canonical.name.clone();
                        product.raw_hash = product_hash(&product);
                    }
                }
                products.entry(product.item_id).or_insert(product);
            }
        }
    }
    Ok(Catalog { categories_checked: *categories_checked, items: products.into_values().collect() })
}

fn fetch_catalog(parameters: &Parameters) -> std::result::Result<Catalog, FetchProblem> {
    let mut categories_checked = 0;
    let mut items_checked = 0;
    match fetch_catalog_inner(parameters, &mut categories_checked, &mut items_checked) {
        Ok(mut catalog) => {
            catalog.items_checked_sort();
            Ok(catalog)
        }
        Err(error) => {
            let blocked = error
                .chain()
                .find_map(|cause| cause.downcast_ref::<HttpStatusFailure>())
                .is_some_and(|failure| failure.blocked);
            Err(FetchProblem {
                blocked,
                message: error.chain().map(|e| e.to_string()).collect::<Vec<_>>().join("：").chars().take(MAX_ERROR_CHARS).collect(),
                categories_checked,
                items_checked,
            })
        }
    }
}

impl Catalog {
    fn items_checked_sort(&mut self) {
        self.items.sort_by_key(|item| item.item_id);
    }
}

#[derive(Clone)]
struct StoredItem {
    item_id: i64,
    name: String,
    category_name: String,
    price_cents: i64,
    stock_state: i64,
    stock_label: String,
    active: i64,
    first_seen_at: String,
    absent_success_runs: i64,
}

impl StoredItem {
    fn sold_out(&self) -> bool {
        sold_out(self.stock_state, &self.stock_label)
    }
}

fn load_items(c: &Connection) -> rusqlite::Result<HashMap<i64, StoredItem>> {
    let mut q = c.prepare(
        "SELECT item_id,name,category_name,price_cents,stock_state,stock_label,active,first_seen_at,absent_success_runs
         FROM shop_price_items",
    )?;
    let rows = q.query_map([], |r| {
        Ok(StoredItem {
            item_id: r.get(0)?,
            name: r.get(1)?,
            category_name: r.get(2)?,
            price_cents: r.get(3)?,
            stock_state: r.get(4)?,
            stock_label: r.get(5)?,
            active: r.get(6)?,
            first_seen_at: r.get(7)?,
            absent_success_runs: r.get(8)?,
        })
    })?;
    let mut out = HashMap::new();
    for row in rows {
        let row = row?;
        out.insert(row.item_id, row);
    }
    Ok(out)
}

struct Change {
    item_id: i64,
    item_name: String,
    category_name: String,
    kind: &'static str,
    old_price_cents: Option<i64>,
    new_price_cents: Option<i64>,
    delta_cents: Option<i64>,
    delta_pct_bp: Option<i64>,
    old_stock_label: Option<String>,
    new_stock_label: Option<String>,
}

fn price_change(kind: &'static str, old: &StoredItem, product: &Product) -> Change {
    let delta = product.price_cents - old.price_cents;
    let bp = (old.price_cents != 0).then(|| ((delta as i128 * 10_000) / old.price_cents as i128) as i64);
    Change {
        item_id: product.item_id,
        item_name: product.name.clone(),
        category_name: product.category_name.clone(),
        kind,
        old_price_cents: Some(old.price_cents),
        new_price_cents: Some(product.price_cents),
        delta_cents: Some(delta),
        delta_pct_bp: bp,
        old_stock_label: None,
        new_stock_label: None,
    }
}

fn simple_change(kind: &'static str, product: &Product, old_label: Option<String>) -> Change {
    Change {
        item_id: product.item_id,
        item_name: product.name.clone(),
        category_name: product.category_name.clone(),
        kind,
        old_price_cents: None,
        new_price_cents: Some(product.price_cents),
        delta_cents: None,
        delta_pct_bp: None,
        old_stock_label: old_label,
        new_stock_label: (kind != "delisted").then(|| product.stock_label.clone()),
    }
}

fn stock_change(kind: &'static str, old: &StoredItem, product: &Product) -> Change {
    Change {
        item_id: product.item_id,
        item_name: product.name.clone(),
        category_name: product.category_name.clone(),
        kind,
        old_price_cents: Some(old.price_cents),
        new_price_cents: Some(product.price_cents),
        delta_cents: None,
        delta_pct_bp: None,
        old_stock_label: Some(old.stock_label.clone()),
        new_stock_label: Some(product.stock_label.clone()),
    }
}

fn upsert_product(c: &Connection, product: &Product, first_seen: &str, seen_at: &str) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO shop_price_items(
          item_id,name,category_id,category_name,price_cents,price_text,stock_state,stock_label,
          delivery_way,recommend,active,first_seen_at,last_seen_at,raw_hash,absent_success_runs)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,1,?11,?12,?13,0)
         ON CONFLICT(item_id) DO UPDATE SET
          name=excluded.name,category_id=excluded.category_id,category_name=excluded.category_name,
          price_cents=excluded.price_cents,price_text=excluded.price_text,
          stock_state=excluded.stock_state,stock_label=excluded.stock_label,
          delivery_way=excluded.delivery_way,recommend=excluded.recommend,active=1,
          last_seen_at=excluded.last_seen_at,raw_hash=excluded.raw_hash,absent_success_runs=0",
        params![
            product.item_id,
            product.name,
            product.category_id,
            product.category_name,
            product.price_cents,
            product.price_text,
            product.stock_state,
            product.stock_label,
            product.delivery_way,
            product.recommend,
            first_seen,
            seen_at,
            product.raw_hash,
        ],
    )?;
    Ok(())
}

fn persist_success(c: &mut Connection, catalog: &Catalog, parameters: &Parameters, trigger: &str, started: DateTime<Utc>) -> Result<i64> {
    let finished = Utc::now();
    let finished_at = finished.to_rfc3339();
    let day = beijing_day(finished);
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let existing = load_items(&tx)?;
    let baseline = existing.is_empty();
    let mut changes = Vec::new();
    let mut current_ids = HashSet::new();
    for product in &catalog.items {
        current_ids.insert(product.item_id);
        if let Some(old) = existing.get(&product.item_id) {
            if old.active == 1 {
                let delta = product.price_cents - old.price_cents;
                if delta.abs() >= parameters.min_delta_cents {
                    changes.push(price_change(if delta < 0 { "price_drop" } else { "price_rise" }, old, product));
                }
                match (old.sold_out(), product.sold_out()) {
                    (false, true) => changes.push(stock_change("sold_out", old, product)),
                    (true, false) => changes.push(stock_change("restocked", old, product)),
                    _ => {}
                }
            } else if !baseline {
                changes.push(simple_change("new_item", product, None));
            }
            upsert_product(&tx, product, &old.first_seen_at, &finished_at)?;
        } else {
            if !baseline {
                changes.push(simple_change("new_item", product, None));
            }
            upsert_product(&tx, product, &finished_at, &finished_at)?;
        }
    }
    let mut missing = existing.values().filter(|old| old.active == 1 && !current_ids.contains(&old.item_id)).collect::<Vec<_>>();
    missing.sort_by_key(|old| old.item_id);
    for old in missing {
        let absent = old.absent_success_runs + 1;
        let delisted = absent >= 2;
        tx.execute(
            "UPDATE shop_price_items SET absent_success_runs=?2,active=?3 WHERE item_id=?1",
            params![old.item_id, absent, if delisted { 0 } else { 1 }],
        )?;
        if delisted {
            changes.push(Change {
                item_id: old.item_id,
                item_name: old.name.clone(),
                category_name: old.category_name.clone(),
                kind: "delisted",
                old_price_cents: Some(old.price_cents),
                new_price_cents: None,
                delta_cents: None,
                delta_pct_bp: None,
                old_stock_label: Some(old.stock_label.clone()),
                new_stock_label: None,
            });
        }
    }
    let changes_count = changes.len() as i64;
    tx.execute(
        "INSERT INTO shop_price_runs(started_at,finished_at,status,categories_checked,items_checked,changes_count,error,trigger)
         VALUES(?1,?2,'ok',?3,?4,?5,NULL,?6)",
        params![
            started.to_rfc3339(),
            finished_at,
            catalog.categories_checked,
            catalog.items.len() as i64,
            changes_count,
            trigger,
        ],
    )?;
    let run_id = tx.last_insert_rowid();
    for change in &changes {
        tx.execute(
            "INSERT INTO shop_price_changes(
              day,run_id,item_id,item_name,category_name,change_kind,old_price_cents,new_price_cents,
              delta_cents,delta_pct_bp,old_stock_label,new_stock_label,detected_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![
                day,
                run_id,
                change.item_id,
                change.item_name,
                change.category_name,
                change.kind,
                change.old_price_cents,
                change.new_price_cents,
                change.delta_cents,
                change.delta_pct_bp,
                change.old_stock_label,
                change.new_stock_label,
                finished_at,
            ],
        )?;
    }
    if !baseline && !changes.is_empty() {
        let top = changes
            .iter()
            .take(8)
            .map(|change| {
                json!({"item_id":change.item_id,"name":change.item_name,"kind":change.kind,
                    "old_price_cents":change.old_price_cents,"new_price_cents":change.new_price_cents,
                    "delta_cents":change.delta_cents})
            })
            .collect::<Vec<_>>();
        crate::workbench_webhooks::emit_tx_keyed(
            &tx,
            "shop.price_changed",
            &day,
            &format!("shop-price-run-{run_id}"),
            &format!("商城行情变动 {} 项", changes.len()),
            "shop",
            "资料员",
            json!({
                "run_id":run_id,
                "day":day,
                "changes_count":changes.len(),
                "changes":top,
                "pull_url":format!("/api/shop-price-sentinel/daily-brief?day={day}"),
            }),
            Some(&format!("shop.price_changed:run:{run_id}")),
        )?;
    }
    tx.commit()?;
    Ok(run_id)
}

fn persist_failure(c: &mut Connection, problem: &FetchProblem, trigger: &str, started: DateTime<Utc>) -> Result<i64> {
    let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO shop_price_runs(started_at,finished_at,status,categories_checked,items_checked,changes_count,error,trigger)
         VALUES(?1,?2,?3,?4,?5,0,?6,?7)",
        params![
            started.to_rfc3339(),
            Utc::now().to_rfc3339(),
            if problem.blocked { "blocked" } else { "error" },
            problem.categories_checked,
            problem.items_checked,
            problem.message,
            trigger,
        ],
    )?;
    let run_id = tx.last_insert_rowid();
    tx.commit()?;
    Ok(run_id)
}

fn run_once(db: &Path, trigger: &str) -> Result<i64> {
    ensure!(matches!(trigger, "scheduled" | "manual"), "商城巡检触发方式无效");
    let (version, parameters) = {
        let c = connection(db)?;
        schema(&c)?;
        crate::task_parameters::shop_price_sentinel(&c)?
    };
    ensure!(parameters.valid(), "商城行情哨兵运行参数无效（版本 {version}）");
    let started = Utc::now();
    let outcome = fetch_catalog(&parameters);
    let mut c = connection(db)?;
    match outcome {
        Ok(catalog) => persist_success(&mut c, &catalog, &parameters, trigger, started),
        Err(problem) => persist_failure(&mut c, &problem, trigger, started),
    }
}

fn run_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id":r.get::<_,i64>(0)?,
        "started_at":r.get::<_,String>(1)?,
        "finished_at":r.get::<_,String>(2)?,
        "status":r.get::<_,String>(3)?,
        "categories_checked":r.get::<_,i64>(4)?,
        "items_checked":r.get::<_,i64>(5)?,
        "changes_count":r.get::<_,i64>(6)?,
        "error":r.get::<_,Option<String>>(7)?,
        "trigger":r.get::<_,String>(8)?,
    }))
}

fn item_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let stock_state = r.get::<_, i64>(6)?;
    let stock_label = r.get::<_, String>(7)?;
    Ok(json!({
        "item_id":r.get::<_,i64>(0)?,
        "name":r.get::<_,String>(1)?,
        "category_id":r.get::<_,i64>(2)?,
        "category_name":r.get::<_,String>(3)?,
        "price_cents":r.get::<_,i64>(4)?,
        "price_text":r.get::<_,String>(5)?,
        "stock_state":stock_state,
        "stock_label":stock_label,
        "sold_out":sold_out(stock_state,&stock_label),
        "delivery_way":r.get::<_,i64>(8)?,
        "recommend":r.get::<_,i64>(9)?,
        "active":r.get::<_,i64>(10)? == 1,
        "first_seen_at":r.get::<_,String>(11)?,
        "last_seen_at":r.get::<_,String>(12)?,
    }))
}

fn change_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id":r.get::<_,i64>(0)?,
        "day":r.get::<_,String>(1)?,
        "run_id":r.get::<_,i64>(2)?,
        "item_id":r.get::<_,i64>(3)?,
        "item_name":r.get::<_,String>(4)?,
        "category_name":r.get::<_,String>(5)?,
        "change_kind":r.get::<_,String>(6)?,
        "old_price_cents":r.get::<_,Option<i64>>(7)?,
        "new_price_cents":r.get::<_,Option<i64>>(8)?,
        "delta_cents":r.get::<_,Option<i64>>(9)?,
        "delta_pct_bp":r.get::<_,Option<i64>>(10)?,
        "old_stock_label":r.get::<_,Option<String>>(11)?,
        "new_stock_label":r.get::<_,Option<String>>(12)?,
        "detected_at":r.get::<_,String>(13)?,
    }))
}

fn status_value(app: &App) -> Result<Value> {
    let c = connection(&app.db)?;
    schema(&c)?;
    let (version, parameters) = crate::task_parameters::shop_price_sentinel(&c)?;
    let latest_run = c
        .query_row(
            "SELECT id,started_at,finished_at,status,categories_checked,items_checked,changes_count,error,trigger
             FROM shop_price_runs ORDER BY id DESC LIMIT 1",
            [],
            run_json,
        )
        .optional()?
        .unwrap_or(Value::Null);
    let active_items: i64 = c.query_row("SELECT COUNT(*) FROM shop_price_items WHERE active=1", [], |r| r.get(0))?;
    let total_items: i64 = c.query_row("SELECT COUNT(*) FROM shop_price_items", [], |r| r.get(0))?;
    let sold_out_items: i64 = c.query_row("SELECT COUNT(*) FROM shop_price_items WHERE active=1 AND (stock_state=0 OR (stock_label LIKE '%售罄%' AND stock_label NOT LIKE '%即将售罄%'))", [], |r| r.get(0))?;
    let cutoff = (Utc::now() - chrono::Duration::days(7)).to_rfc3339();
    let mut q = c.prepare(
        "SELECT id,day,run_id,item_id,item_name,category_name,change_kind,old_price_cents,new_price_cents,
                delta_cents,delta_pct_bp,old_stock_label,new_stock_label,detected_at
         FROM shop_price_changes WHERE detected_at>=?1 ORDER BY id DESC LIMIT 50",
    )?;
    let recent_changes = q
        .query_map([cutoff], change_json)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    let mut q = c.prepare(
        "SELECT item_id,name,category_id,category_name,price_cents,price_text,stock_state,stock_label,
                delivery_way,recommend,active,first_seen_at,last_seen_at
         FROM shop_price_items WHERE active=1 ORDER BY category_id,item_id LIMIT 12",
    )?;
    let snapshot = q
        .query_map([], item_json)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next_due = c
        .query_row("SELECT started_at FROM shop_price_runs ORDER BY id DESC LIMIT 1", [], |r| r.get::<_, String>(0))
        .optional()?
        .and_then(|raw| DateTime::parse_from_rfc3339(&raw).ok())
        .map(|at| (at.with_timezone(&Utc) + chrono::Duration::minutes(parameters.interval_minutes)).to_rfc3339());
    Ok(json!({
        "generated_at":now_string(),
        "running":running_info().is_some(),
        "running_detail":running_info().map(|info|json!({"trigger":info.trigger,"started_at":info.started_at})).unwrap_or(Value::Null),
        "parameters":{"version":version,"values":parameters},
        "schedule":{"enabled":parameters.enabled,"interval_minutes":parameters.interval_minutes,"next_due_at":next_due},
        "latest_run":latest_run,
        "counts":{"active_items":active_items,"total_items":total_items,"sold_out_items":sold_out_items},
        "recent_changes":recent_changes,
        "snapshot":snapshot,
    }))
}

pub(crate) async fn read(State(app): State<Arc<App>>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &headers)?;
    Ok(Json(status_value(&app)?))
}

pub(crate) async fn check(State(app): State<Arc<App>>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &headers)?;
    let already_running = running_info().is_some();
    let started = if already_running { false } else { start_check(app.db.clone(), "manual")? };
    let mut status = status_value(&app)?;
    status["manual_check"] = json!({
        "accepted":started,
        "already_running":already_running,
        "message":if started {"已触发实时巡检，完成后状态自动更新"} else {"已有巡检正在运行，本次未叠跑"},
    });
    Ok(Json(status))
}

fn money(cents: i64) -> String {
    format!("¥{}.{:02}", cents / 100, cents % 100)
}

fn collapse_spaces(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn bare_domain_span(text: &str) -> Option<(usize, usize)> {
    const ALLOWED_DOT_SUFFIXES: &[&str] = &[
        "md", "markdown", "txt", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rs", "go", "java",
        "json", "jsonl", "toml", "yaml", "yml", "ini", "cfg", "conf", "lock", "png", "jpg", "jpeg",
        "webp", "gif", "svg", "ico", "css", "scss", "html", "htm", "xml", "csv", "pdf", "zip", "gz",
        "mp4", "mov", "webm", "mp3", "wav", "exe", "dll", "sh", "ps1", "bat", "sql", "sqlite", "db",
    ];
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut start = 0;
    while start < bytes.len() {
        while start < bytes.len() && !(bytes[start].is_ascii_alphanumeric() || matches!(bytes[start], b'.' | b'-')) {
            start += 1;
        }
        let mut end = start;
        while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'.' | b'-')) {
            end += 1;
        }
        if end > start {
            let token = lower[start..end].trim_matches(|ch| ch == '.' || ch == '-');
            if token.contains('.') {
                let segments = token.split('.').filter(|part| !part.is_empty()).collect::<Vec<_>>();
                if segments.len() >= 2 {
                    let tld = segments.last().copied().unwrap_or_default();
                    let valid_tld = tld.len() >= 2
                        && tld.bytes().all(|b| b.is_ascii_lowercase())
                        && !tld.bytes().all(|b| b.is_ascii_digit());
                    if valid_tld && !ALLOWED_DOT_SUFFIXES.contains(&tld) {
                        return Some((start, end));
                    }
                }
            }
        }
        start = end.max(start + 1);
    }
    None
}

fn buyer_safe(text: &str) -> String {
    let mut out = text.replace(['\n', '\r', '\t'], " ");
    for term in ["合租", "拼车", "代充", "分销"] {
        out = out.replace(term, "订阅服务");
    }
    loop {
        let lower = out.to_ascii_lowercase();
        let Some((start, marker_len)) = ["https://", "http://", "www."]
            .iter()
            .filter_map(|marker| lower.find(marker).map(|at| (at, marker.len())))
            .min_by_key(|(at, _)| *at)
        else {
            break;
        };
        let mut end = start + marker_len;
        while end < out.len() && !out[end..].chars().next().is_none_or(char::is_whitespace) {
            let ch = out[end..].chars().next().unwrap();
            end += ch.len_utf8();
        }
        out.replace_range(start..end, "");
    }
    while let Some((start, end)) = bare_domain_span(&out) {
        out.replace_range(start..end, "");
    }
    loop {
        let lower = out.to_ascii_lowercase();
        let Some(start) = ["qq群", "q群", "群号"].iter().filter_map(|needle| lower.find(needle)).min() else {
            break;
        };
        let mut end = start;
        while end < out.len() {
            let ch = out[end..].chars().next().unwrap();
            if ch.is_ascii_digit() || ch.is_whitespace() || matches!(ch, 'q' | 'Q' | '群' | '号' | ':' | '：' | '#') {
                end += ch.len_utf8();
            } else {
                break;
            }
        }
        out.replace_range(start..end, "");
    }
    collapse_spaces(&out).chars().take(MAX_SUMMARY_CHARS).collect()
}

fn change_rank(kind: &str) -> i64 {
    match kind {
        "price_drop" => 0,
        "new_item" => 1,
        "restocked" => 2,
        "price_rise" => 3,
        "sold_out" => 4,
        "delisted" => 5,
        _ => 9,
    }
}

fn change_summary(row: &Value) -> String {
    let name = buyer_safe(row["item_name"].as_str().unwrap_or("商品"));
    let category = buyer_safe(row["category_name"].as_str().unwrap_or(""));
    let kind = row["change_kind"].as_str().unwrap_or("");
    let text = match kind {
        "price_drop" => {
            let old = row["old_price_cents"].as_i64().unwrap_or(0);
            let new = row["new_price_cents"].as_i64().unwrap_or(0);
            format!("{name} 降至 {}（原 {}，降 {}）", money(new), money(old), money((old - new).abs()))
        }
        "price_rise" => {
            let old = row["old_price_cents"].as_i64().unwrap_or(0);
            let new = row["new_price_cents"].as_i64().unwrap_or(0);
            format!("{name} 上调至 {}（原 {}）", money(new), money(old))
        }
        "new_item" => {
            let price = row["new_price_cents"].as_i64().unwrap_or(0);
            format!("{name} 新上架，{category}当前 {}", money(price))
        }
        "restocked" => {
            let price = row["new_price_cents"].as_i64().unwrap_or(0);
            format!("{name} 已补货，当前 {}", money(price))
        }
        "sold_out" => format!("{name} 当前售罄"),
        "delisted" => format!("{name} 已下架"),
        _ => format!("{name} 有库存或价格变动"),
    };
    buyer_safe(&text)
}

fn brief_change(row: Value) -> Value {
    let mut out = row;
    let summary = change_summary(&out);
    let display_name = buyer_safe(out["item_name"].as_str().unwrap_or("商品"));
    let display_category = buyer_safe(out["category_name"].as_str().unwrap_or(""));
    out["item_name"] = json!(display_name.clone());
    out["category_name"] = json!(display_category.clone());
    for key in ["old_stock_label", "new_stock_label"] {
        if let Some(cleaned) = out[key].as_str().map(buyer_safe) {
            out[key] = json!(cleaned);
        }
    }
    out["display_name"] = json!(display_name);
    out["display_category"] = json!(display_category);
    out["summary"] = json!(summary);
    out
}

fn active_products(c: &Connection) -> rusqlite::Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT item_id,name,category_id,category_name,price_cents,price_text,stock_state,stock_label,
                delivery_way,recommend,active,first_seen_at,last_seen_at
         FROM shop_price_items WHERE active=1 ORDER BY item_id",
    )?;
    let rows = q.query_map([], item_json)?.collect();
    rows
}

fn rotation_candidate(c: &Connection, day: &str, keywords: &[String], in_stock_only: bool) -> rusqlite::Result<Vec<Value>> {
    let products = active_products(c)?;
    let mut candidates = Vec::new();
    let mut used = HashSet::new();
    for keyword in keywords {
        let needle = keyword.to_lowercase();
        let Some(product) = products.iter().find(|product| {
            let id = product["item_id"].as_i64().unwrap_or(0);
            if used.contains(&id) || (in_stock_only && product["sold_out"].as_bool().unwrap_or(false)) {
                return false;
            }
            let name = product["name"].as_str().unwrap_or("").to_lowercase();
            let category = product["category_name"].as_str().unwrap_or("").to_lowercase();
            name.contains(&needle) || category.contains(&needle)
        }) else {
            continue;
        };
        let id = product["item_id"].as_i64().unwrap_or(0);
        used.insert(id);
        let mut item = product.clone();
        item["rotation_keyword"] = json!(keyword);
        candidates.push(item);
    }
    let _ = day;
    Ok(candidates)
}

pub(crate) fn daily_brief_value(c: &Connection, day: &str) -> Result<Value> {
    valid_brief_day(day)?;
    let (_, parameters) = crate::task_parameters::shop_price_sentinel(c)?;
    let mut q = c.prepare(
        "SELECT id,day,run_id,item_id,item_name,category_name,change_kind,old_price_cents,new_price_cents,
                delta_cents,delta_pct_bp,old_stock_label,new_stock_label,detected_at
         FROM shop_price_changes WHERE day=?1 ORDER BY id",
    )?;
    let mut rows = q
        .query_map([day], change_json)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(q);
    rows.sort_by_key(|row| (change_rank(row["change_kind"].as_str().unwrap_or("")), row["delta_cents"].as_i64().unwrap_or(0), row["item_id"].as_i64().unwrap_or(0)));
    if !rows.is_empty() {
        let changes = rows.into_iter().map(brief_change).collect::<Vec<_>>();
        let summary = changes.iter().take(3).filter_map(|row| row["summary"].as_str()).collect::<Vec<_>>().join("；");
        return Ok(json!({
            "day":day,
            "mode":"price_change",
            "generated_at":now_string(),
            "changes_count":changes.len(),
            "changes":changes,
            "summary":buyer_safe(&summary),
            "buyer_safe":true,
        }));
    }
    let mut candidates = rotation_candidate(c, day, &parameters.flagship_keywords, true)?;
    if candidates.is_empty() {
        candidates = rotation_candidate(c, day, &parameters.flagship_keywords, false)?;
    }
    if candidates.is_empty() {
        return Ok(json!({
            "day":day,
            "mode":"flagship_rotation",
            "generated_at":now_string(),
            "item":Value::Null,
            "summary":"今日暂无可用的主力商品实盘快照，不编造价格",
            "buyer_safe":true,
        }));
    }
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d")?;
    let index = (date.num_days_from_ce() as usize) % candidates.len();
    let selected = candidates[index].clone();
    let name = buyer_safe(selected["name"].as_str().unwrap_or("商品"));
    let category = buyer_safe(selected["category_name"].as_str().unwrap_or(""));
    let price = selected["price_cents"].as_i64().unwrap_or(0);
    let stock = buyer_safe(selected["stock_label"].as_str().unwrap_or("有货"));
    let summary = buyer_safe(&format!("今日福利关注：{name}，{category}当前 {}，库存状态 {stock}", money(price)));
    Ok(json!({
        "day":day,
        "mode":"flagship_rotation",
        "generated_at":now_string(),
        "rotation":{"index":index,"candidate_count":candidates.len(),"keyword":selected["rotation_keyword"]},
        "item":{
            "item_id":selected["item_id"],
            "name":name,
            "category_name":category,
            "price_cents":price,
            "price_text":selected["price_text"],
            "stock_state":selected["stock_state"],
            "stock_label":stock,
        },
        "summary":summary,
        "buyer_safe":true,
    }))
}

fn valid_brief_day(day: &str) -> Result<()> {
    ensure!(
        day.len() == 10 && NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok(),
        "请输入 YYYY-MM-DD 形式的 day"
    );
    Ok(())
}

pub(crate) async fn daily_brief(
    State(app): State<Arc<App>>,
    Query(query): Query<BTreeMap<String, String>>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &headers)?;
    let day = query.get("day").map(String::as_str).unwrap_or(&beijing_today()).to_owned();
    valid_brief_day(&day).map_err(|_| invalid(StatusCode::BAD_REQUEST, "请输入 YYYY-MM-DD 形式的 day"))?;
    let c = connection(&app.db)?;
    schema(&c)?;
    Ok(Json(daily_brief_value(&c, &day)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use std::{
        io::{Read as _, Write as _},
        net::{TcpListener, TcpStream},
        sync::atomic::{AtomicBool, Ordering},
    };

    fn unique_dir(name: &str) -> PathBuf {
        let nanos = Utc::now().timestamp_nanos_opt().unwrap_or_default();
        std::env::temp_dir().join(format!("ym-shop-sentinel-{name}-{}-{nanos}", std::process::id()))
    }

    fn product_json(id: i64, name: &str, category_id: i64, category_name: &str, price: &str, stock_state: i64, stock: &str, order_sold: i64) -> Value {
        json!({
            "id":id,
            "name":name,
            "status":1,
            "hide":0,
            "delivery_way":0,
            "price":price,
            "user_price":price,
            "category_id":category_id,
            "stock":stock,
            "stock_state":stock_state,
            "inventory_hidden":1,
            "recommend":1,
            "order_sold":order_sold,
            "category":{"id":category_id,"name":category_name},
            "tags_list":["官方充值"]
        })
    }

    fn categories_body() -> String {
        json!({"code":200,"msg":"success","data":[
            {"id":56,"name":"今日推荐","status":1,"hide":0,"commodity_count":2},
            {"id":14,"name":"Claude","status":1,"hide":0,"commodity_count":2}
        ]}).to_string()
    }

    fn commodity_body(price: &str, stock_state: i64, stock: &str, order_sold: i64) -> String {
        json!({"code":200,"msg":"success","data":[
            product_json(46,"Claude pro【官方直充｜月卡】",14,"Claude",price,stock_state,stock,order_sold),
            product_json(47,"GPT Plus 月卡",15,"GPT","130.00",1,"充足",order_sold)
        ]}).to_string()
    }

    struct MockResponse {
        status: u16,
        body: String,
    }

    struct MockShop {
        port: u16,
        responses: Arc<Mutex<HashMap<String, MockResponse>>>,
        stop: Arc<AtomicBool>,
        join: Option<thread::JoinHandle<()>>,
    }

    impl MockShop {
        fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let responses = Arc::new(Mutex::new(HashMap::<String, MockResponse>::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let worker_responses = responses.clone();
            let worker_stop = stop.clone();
            let join = thread::spawn(move || {
                loop {
                    if worker_stop.load(Ordering::Acquire) {
                        break;
                    }
                    let Ok((mut stream, _)) = listener.accept() else { break };
                    if worker_stop.load(Ordering::Acquire) {
                        break;
                    }
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                    let mut buf = [0u8; 8192];
                    let read = stream.read(&mut buf).unwrap_or(0);
                    if read == 0 {
                        continue;
                    }
                    let request = String::from_utf8_lossy(&buf[..read]);
                    let path = request.split_whitespace().nth(1).unwrap_or("/").to_owned();
                    let response = worker_responses.lock().unwrap().get(&path).map(|r| (r.status, r.body.clone()));
                    let (status, body) = response.unwrap_or((404, "{\"code\":404,\"msg\":\"missing\",\"data\":[]}".to_owned()));
                    let reason = match status { 200=>"OK", 401=>"Unauthorized", 403=>"Forbidden", 404=>"Not Found", 429=>"Too Many Requests", 500=>"Internal Server Error", _=>"Status" };
                    let head = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(head.as_bytes());
                    let _ = stream.write_all(body.as_bytes());
                }
            });
            Self { port, responses, stop, join: Some(join) }
        }

        fn set(&self, path: &str, status: u16, body: String) {
            self.responses.lock().unwrap().insert(path.to_owned(), MockResponse { status, body });
        }

        fn set_catalog(&self, price: &str, stock_state: i64, stock: &str, order_sold: i64) {
            self.set("/user/api/index/data", 200, categories_body());
            let body = commodity_body(price, stock_state, stock, order_sold);
            self.set("/user/api/index/commodity?categoryId=56", 200, body.clone());
            self.set("/user/api/index/commodity?categoryId=14", 200, body);
        }
    }

    impl Drop for MockShop {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            let _ = TcpStream::connect(("127.0.0.1", self.port));
            if let Some(join) = self.join.take() {
                let _ = join.join();
            }
        }
    }

    fn save_test_parameters(db: &Path, base_url: String) {
        let c = crate::connection(db).unwrap();
        let mut parameters = Parameters::default();
        parameters.base_url = base_url;
        parameters.interval_minutes = 15;
        assert!(parameters.valid());
        c.execute(
            "INSERT INTO task_parameter_versions(task,version,saved_at,actor,reason,body) VALUES(?1,1,?2,'test','fixture',?3)",
            params![TASK, Utc::now().to_rfc3339(), serde_json::to_string(&parameters).unwrap()],
        ).unwrap();
    }

    fn first_run(db: &Path) -> (String, i64, i64, i64) {
        let c = crate::connection(db).unwrap();
        c.query_row(
            "SELECT status,categories_checked,items_checked,changes_count FROM shop_price_runs WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        ).unwrap()
    }

    #[test]
    fn cold_start_dedupes_then_exact_price_drop_and_micro_jitter_behave() {
        let server = MockShop::start();
        server.set_catalog("135.85", 1, "即将售罄", 667);
        let dir = unique_dir("price");
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        save_test_parameters(&db, format!("http://127.0.0.1:{}", server.port));

        run_once(&db, "scheduled").unwrap();
        let first = first_run(&db);
        assert_eq!(first.0, "ok");
        assert_eq!(first.1, 2);
        assert_eq!(first.2, 2, "同一商品跨今日推荐和主分类必须按 id 去重");
        assert_eq!(first.3, 0, "首次冷启动只建基线");
        {
            let c = crate::connection(&db).unwrap();
            let items: i64 = c.query_row("SELECT COUNT(*) FROM shop_price_items", [], |r| r.get(0)).unwrap();
            let events: i64 = c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='shop.price_changed'", [], |r| r.get(0)).unwrap();
            assert_eq!(items, 2);
            assert_eq!(events, 0, "首次基线不得发 Webhook");
        }

        server.set_catalog("125.00", 1, "即将售罄", 668);
        run_once(&db, "scheduled").unwrap();
        {
            let c = crate::connection(&db).unwrap();
            let change: (String, i64, i64, i64) = c.query_row(
                "SELECT change_kind,old_price_cents,new_price_cents,delta_cents FROM shop_price_changes WHERE item_id=46 ORDER BY id DESC LIMIT 1",
                [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            ).unwrap();
            assert_eq!(change, ("price_drop".to_owned(), 13585, 12500, -1085), "字符串小数必须精确转分值");
            let events: i64 = c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='shop.price_changed'", [], |r| r.get(0)).unwrap();
            assert_eq!(events, 1, "真实降价只发射一次事件");
        }

        server.set_catalog("124.50", 1, "即将售罄", 669);
        run_once(&db, "scheduled").unwrap();
        server.set_catalog("124.50", 1, "即将售罄", 999);
        run_once(&db, "scheduled").unwrap();
        let c = crate::connection(&db).unwrap();
        let changes: i64 = c.query_row("SELECT COUNT(*) FROM shop_price_changes", [], |r| r.get(0)).unwrap();
        let events: i64 = c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='shop.price_changed'", [], |r| r.get(0)).unwrap();
        let last_changes: i64 = c.query_row("SELECT changes_count FROM shop_price_runs ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap();
        assert_eq!(changes, 1, "50 分微抖动与 order_sold 递增都不是业务变动");
        assert_eq!(events, 1);
        assert_eq!(last_changes, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stock_state_transitions_create_only_soldout_and_restocked() {
        let server = MockShop::start();
        server.set_catalog("135.85", 1, "充足", 100);
        let dir = unique_dir("stock");
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        save_test_parameters(&db, format!("http://127.0.0.1:{}", server.port));
        run_once(&db, "scheduled").unwrap();

        server.set_catalog("135.85", 1, "充足", 150);
        run_once(&db, "scheduled").unwrap();
        server.set_catalog("135.85", 0, "售罄", 151);
        run_once(&db, "scheduled").unwrap();
        server.set_catalog("135.85", 1, "充足", 152);
        run_once(&db, "scheduled").unwrap();

        let c = crate::connection(&db).unwrap();
        let kinds: Vec<String> = {
            let mut q = c.prepare("SELECT change_kind FROM shop_price_changes WHERE item_id=46 ORDER BY id").unwrap();
            q.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        assert_eq!(kinds, vec!["sold_out".to_owned(), "restocked".to_owned()]);
        let events: i64 = c.query_row("SELECT COUNT(*) FROM workbench_events WHERE event_type='shop.price_changed'", [], |r| r.get(0)).unwrap();
        assert_eq!(events, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upstream_403_and_500_preserve_snapshot_without_false_delisting() {
        let server = MockShop::start();
        server.set_catalog("135.85", 1, "充足", 100);
        let dir = unique_dir("failure");
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        save_test_parameters(&db, format!("http://127.0.0.1:{}", server.port));
        run_once(&db, "scheduled").unwrap();

        server.set("/user/api/index/data", 403, "<html>cloudflare challenge</html>".to_owned());
        run_once(&db, "scheduled").unwrap();
        server.set("/user/api/index/data", 500, "{\"code\":500,\"msg\":\"broken\",\"data\":[]}".to_owned());
        run_once(&db, "scheduled").unwrap();
        server.set("/user/api/index/data", 200, categories_body());
        server.set("/user/api/index/commodity?categoryId=56", 500, "{\"code\":500,\"msg\":\"broken\",\"data\":[]}".to_owned());
        run_once(&db, "scheduled").unwrap();

        let c = crate::connection(&db).unwrap();
        let statuses: Vec<String> = {
            let mut q = c.prepare("SELECT status FROM shop_price_runs ORDER BY id").unwrap();
            q.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        assert_eq!(statuses, vec!["ok", "blocked", "error", "error"].into_iter().map(str::to_owned).collect::<Vec<_>>());
        let active: i64 = c.query_row("SELECT COUNT(*) FROM shop_price_items WHERE active=1", [], |r| r.get(0)).unwrap();
        let delisted: i64 = c.query_row("SELECT COUNT(*) FROM shop_price_changes WHERE change_kind='delisted'", [], |r| r.get(0)).unwrap();
        assert_eq!(active, 2, "上游失败绝不清空旧快照");
        assert_eq!(delisted, 0, "上游失败绝不误报下架");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn insert_item(c: &Connection, id: i64, name: &str, category: &str, cents: i64, stock_state: i64, stock: &str) {
        let at = Utc::now().to_rfc3339();
        c.execute(
            "INSERT INTO shop_price_items(item_id,name,category_id,category_name,price_cents,price_text,stock_state,stock_label,
             delivery_way,recommend,active,first_seen_at,last_seen_at,raw_hash,absent_success_runs)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,0,1,1,?9,?9,'test',0)",
            params![id, name, id + 100, category, cents, format!("{}.{:02}", cents / 100, cents % 100), stock_state, stock, at],
        ).unwrap();
    }

    #[test]
    fn daily_brief_has_sanitized_price_mode_and_deterministic_rotation_mode() {
        let c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        crate::task_parameters::schema(&c).unwrap();
        insert_item(&c, 46, "Claude pro 合租 bad.example https://bad2.example QQ群530175048", "Claude", 12500, 1, "充足");
        insert_item(&c, 47, "GPT Plus 月卡", "GPT", 13000, 1, "充足");
        insert_item(&c, 48, "Gemini 会员", "Gemini", 14000, 1, "充足");
        insert_item(&c, 49, "Cursor 会员", "Cursor", 15000, 1, "充足");
        insert_item(&c, 50, "Grok 会员", "Grok", 16000, 1, "充足");
        let at = Utc::now().to_rfc3339();
        c.execute(
            "INSERT INTO shop_price_runs(started_at,finished_at,status,categories_checked,items_checked,changes_count,trigger)
             VALUES(?1,?1,'ok',2,5,1,'manual')",
            [at.clone()],
        ).unwrap();
        c.execute(
            "INSERT INTO shop_price_changes(day,run_id,item_id,item_name,category_name,change_kind,old_price_cents,new_price_cents,delta_cents,delta_pct_bp,detected_at)
             VALUES('2027-01-02',1,46,?1,'Claude','price_drop',13585,12500,-1085,-798,?2)",
            params!["Claude pro 合租 bad.example https://bad2.example QQ群530175048", at],
        ).unwrap();

        let changed = daily_brief_value(&c, "2027-01-02").unwrap();
        assert_eq!(changed["mode"], json!("price_change"));
        let summary = changed["summary"].as_str().unwrap().to_owned();
        assert!(summary.contains("¥125.00"));
        for forbidden in ["合租", "拼车", "代充", "分销", "http", "www.", "bad.example", "bad2.example", "530175048", "QQ群"] {
            assert!(!summary.contains(forbidden), "摘要不得包含 {forbidden}: {summary}");
            assert!(!changed.to_string().contains(forbidden), "日报响应不得包含 {forbidden}");
        }

        let rotation_a = daily_brief_value(&c, "2027-01-03").unwrap();
        let rotation_b = daily_brief_value(&c, "2027-01-03").unwrap();
        assert_eq!(rotation_a["mode"], json!("flagship_rotation"));
        assert_eq!(rotation_a["item"]["item_id"], rotation_b["item"]["item_id"], "同一北京时间日期轮播必须确定");
        assert!(rotation_a["item"]["price_cents"].as_i64().unwrap() > 0, "轮播价格必须来自真实快照");
        let rotation_text = rotation_a["summary"].as_str().unwrap();
        assert!(!rotation_text.contains("合租") && !rotation_text.contains("530175048"));
    }

    fn memory_product(id: i64, price: i64) -> Product {
        let mut product = Product {
            item_id: id,
            name: format!("测试商品{id}"),
            category_id: 14,
            category_name: "Claude".to_owned(),
            price_cents: price,
            price_text: format!("{}.{:02}", price / 100, price % 100),
            stock_state: 1,
            stock_label: "充足".to_owned(),
            delivery_way: 0,
            recommend: 0,
            raw_hash: String::new(),
        };
        product.raw_hash = product_hash(&product);
        product
    }

    #[test]
    fn disappearance_requires_two_successful_full_rounds() {
        let mut c = Connection::open_in_memory().unwrap();
        schema(&c).unwrap();
        crate::workbench_webhooks::schema(&c).unwrap();
        let parameters = Parameters::default();
        let first = Catalog { categories_checked: 1, items: vec![memory_product(46, 13585)] };
        persist_success(&mut c, &first, &parameters, "scheduled", Utc::now()).unwrap();

        let empty = Catalog { categories_checked: 1, items: vec![] };
        persist_success(&mut c, &empty, &parameters, "scheduled", Utc::now()).unwrap();
        let (active, absent, changes): (i64, i64, i64) = c.query_row(
            "SELECT active,absent_success_runs,(SELECT COUNT(*) FROM shop_price_changes WHERE change_kind='delisted') FROM shop_price_items WHERE item_id=46",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!((active, absent, changes), (1, 1, 0), "第一次全量成功缺货只记缺席，不判下架");

        persist_success(&mut c, &empty, &parameters, "scheduled", Utc::now()).unwrap();
        let (active, absent, changes): (i64, i64, i64) = c.query_row(
            "SELECT active,absent_success_runs,(SELECT COUNT(*) FROM shop_price_changes WHERE change_kind='delisted') FROM shop_price_items WHERE item_id=46",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!((active, absent, changes), (0, 2, 1), "连续第二次全量成功缺席才判下架");
    }

    #[test]
    fn upstream_timeout_preserves_snapshot_without_false_delisting() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 8192];
                let _ = stream.read(&mut buf);
                thread::sleep(Duration::from_secs(12));
                drop(stream);
            }
        });
        let dir = unique_dir("timeout");
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        save_test_parameters(&db, format!("http://127.0.0.1:{port}"));
        {
            let c = crate::connection(&db).unwrap();
            insert_item(&c, 46, "Claude pro 月卡", "Claude", 13585, 1, "充足");
        }

        let started = Instant::now();
        run_once(&db, "manual").unwrap();
        assert!(started.elapsed() >= Duration::from_millis(500), "挂起上游必须等待显式超时而不是立即误判");

        let c = crate::connection(&db).unwrap();
        let (status, error): (String, String) = c.query_row(
            "SELECT status,COALESCE(error,'') FROM shop_price_runs ORDER BY id DESC LIMIT 1",
            [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        let active: i64 = c.query_row("SELECT COUNT(*) FROM shop_price_items WHERE active=1", [], |r| r.get(0)).unwrap();
        let delisted: i64 = c.query_row("SELECT COUNT(*) FROM shop_price_changes WHERE change_kind='delisted'", [], |r| r.get(0)).unwrap();
        assert_eq!(status, "error");
        assert!(!error.is_empty(), "超时失败必须如实落错误");
        assert_eq!(active, 1, "上游超时绝不清空旧快照");
        assert_eq!(delisted, 0, "上游超时绝不误报下架");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decimal_parser_is_exact_and_rejects_fractional_cents() {
        assert_eq!(cents_from_decimal("135.85").unwrap().0, 13585);
        assert_eq!(cents_from_decimal("125").unwrap().0, 12500);
        assert_eq!(cents_from_decimal("0.01").unwrap().0, 1);
        assert!(cents_from_decimal("1.001").is_err());
        assert!(cents_from_decimal("-1.00").is_err());
    }

    #[test]
    fn parameter_validation_accepts_loopback_only_for_tests() {
        let mut parameters = Parameters::default();
        assert!(parameters.valid());
        parameters.base_url = "http://shop.ymtuan.live".to_owned();
        assert!(!parameters.valid());
        parameters.base_url = "http://127.0.0.1:18080".to_owned();
        assert!(parameters.valid());
        parameters.base_url = "https://shop.ymtuan.live/path".to_owned();
        assert!(!parameters.valid());
        parameters.base_url = "https://shop.ymtuan.live".to_owned();
        parameters.interval_minutes = 14;
        assert!(!parameters.valid());
    }
}
