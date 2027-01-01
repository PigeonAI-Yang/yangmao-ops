use anyhow::{ensure, Context, Result};
use chrono::{DateTime, FixedOffset, NaiveDate, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::BTreeSet,
    fs, io::{self, Read},
    path::Path,
    ptr::{null, null_mut},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::Networking::WinHttp::*;

const MAX: usize = 1024 * 1024;
const TEXT_MAX: usize = 4 * 1024 * 1024;
const MAX_REDIRECTS: usize = 4;
pub(crate) struct Handle(pub(crate) *mut std::ffi::c_void);
impl Handle {
    pub(crate) fn checked(p: *mut std::ffi::c_void) -> io::Result<Self> {
        if p.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(p))
        }
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            WinHttpCloseHandle(self.0);
        }
    }
}
pub(crate) fn ok(v: i32) -> io::Result<()> {
    if v == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
pub(crate) fn utf16(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Source {
    id: String,
    url: String,
    markers: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    date: String,
    sources: Vec<Source>,
}

#[derive(Clone)]
struct Address {
    host: String,
    port: u16,
    uri: String,
    fixture: bool,
}
impl Address {
    fn origin(&self) -> String {
        if self.fixture {
            format!("{}:{}", self.host, self.port)
        } else {
            self.host.to_ascii_lowercase()
        }
    }
}
fn address(url: &str, fixture: bool) -> Result<Address> {
    ensure!(
        !url.bytes().any(|b| b <= 32 || b >= 127) && !url.contains(['#', '\\', '@']),
        "网址含不允许的字符"
    );
    let scheme = if fixture { "http://" } else { "https://" };
    let rest = url
        .strip_prefix(scheme)
        .context("网址协议不符合本次读取模式")?;
    let slash = rest.find('/').context("请提供明确的公开路径")?;
    let (authority, uri) = rest.split_at(slash);
    let (host, port) = if fixture {
        let (a, b) = authority
            .split_once(':')
            .context("夹具必须使用本机显式端口")?;
        ensure!(a == "127.0.0.1", "夹具只能接本机回环");
        (a, b.parse::<u16>()?)
    } else {
        ensure!(
            !authority.is_empty()
                && authority.contains('.')
                && authority
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
                && authority.parse::<std::net::IpAddr>().is_err(),
            "公开读取仅接受明确的 HTTPS 域名"
        );
        (authority, 443)
    };
    Ok(Address {
        host: host.into(),
        port,
        uri: uri.into(),
        fixture,
    })
}

struct Capture {
    status: u32,
    body: Vec<u8>,
    truncated: bool,
    encoding: Option<String>,
    final_url: Option<String>,
    redirects: Vec<String>,
}

fn header_value(request:&Handle,query:u32,max:usize)->Option<String> {
    let mut buf=vec![0u16;max];
    let mut size=(buf.len()*2) as u32;
    let found=unsafe { WinHttpQueryHeaders(request.0,query, null(),
        buf.as_mut_ptr().cast(),&mut size,null_mut()) };
    if found==0||size as usize>buf.len()*2{return None;}
    let value=String::from_utf16(&buf[..size as usize/2]).ok()?;
    let value=value.trim_matches('\0').trim();
    (!value.is_empty()).then(||value.to_owned())
}

fn content_encoding(request:&Handle)->Option<String> {
    let value=header_value(request,WINHTTP_QUERY_CONTENT_ENCODING,128)?.to_ascii_lowercase();
    (value.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'-'|b'_'|b','|b' '))).then_some(value)
}

pub(crate) fn w1_text<'a>(body:&'a [u8],encoding:Option<&str>)->Result<Cow<'a,str>> {
    let coding=match encoding.unwrap_or("identity") {
        "identity" if body.starts_with(&[0x1f,0x8b])=>"gzip",
        v=>v,
    };
    let bytes=match coding {
        "identity"=>Cow::Borrowed(body),
        "gzip"|"x-gzip"|"deflate"=>{
            let source:Box<dyn Read+'_>=if coding=="deflate" {
                Box::new(flate2::read::ZlibDecoder::new(body))
            }else{
                Box::new(flate2::read::MultiGzDecoder::new(body))
            };
            let mut decoded=vec![];
            source.take((TEXT_MAX+1) as u64).read_to_end(&mut decoded)
                .context("W1 压缩正文损坏或没有完整保存")?;
            ensure!(decoded.len()<=TEXT_MAX,"W1 解码后的正文超过 4 MiB");
            Cow::Owned(decoded)
        }
        _=>anyhow::bail!("W1 正文 Content-Encoding 未支持"),
    };
    let text=match bytes {
        Cow::Borrowed(raw)=>Cow::Borrowed(std::str::from_utf8(raw).context("W1 正文不是 UTF-8")?),
        Cow::Owned(raw)=>Cow::Owned(String::from_utf8(raw).context("W1 解码正文不是 UTF-8")?),
    };
    // C0 controls are strong evidence that compressed/binary bytes were treated as HTML.
    // C1 controls also appear in real pages as UTF-8-encoded Latin-1 mojibake (often inside
    // SVG/icon identifiers), so they are preserved as evidence rather than failing the read.
    ensure!(!text.chars().any(|c|(c as u32)<0x20&&!matches!(c,'\n'|'\r'|'\t'|'\u{000c}')),
        "W1 原件包含二进制控制字符");
    Ok(text)
}
fn url_of(a:&Address)->String {
    let authority=if a.fixture{format!("{}:{}",a.host,a.port)}else{a.host.clone()};
    format!("{}://{}{}",if a.fixture{"http"}else{"https"},authority,a.uri)
}

fn normalize_redirect_path(path:&str)->String {
    let (path,query)=path.split_once('?').unwrap_or((path,""));
    let trailing=path.ends_with('/');
    let mut parts=Vec::new();
    for part in path.split('/') {
        match part {
            ""|"."=>{},
            ".."=>{parts.pop();},
            part=>parts.push(part),
        }
    }
    let mut out=format!("/{}",parts.join("/"));
    if trailing && !out.ends_with('/') {out.push('/');}
    if !query.is_empty() {out.push('?');out.push_str(query);}
    out
}

fn resolve_redirect(current:&str,location:&str,fixture:bool)->Result<String> {
    let location=location.trim().split('#').next().unwrap_or_default();
    ensure!(!location.is_empty() && location.len()<=2048 && !location.bytes().any(|b|b<=32||b>=127),
        "跳转地址无效");
    let scheme=if fixture{"http://"}else{"https://"};
    let rest=current.strip_prefix(scheme).context("当前地址协议不符")?;
    let slash=rest.find('/').context("当前地址缺路径")?;
    let authority=&rest[..slash];
    let base_path=&rest[slash..];
    let candidate=if location.starts_with("https://")||location.starts_with("http://") {
        location.to_owned()
    } else if let Some(host)=location.strip_prefix("//") {
        format!("{scheme}{host}")
    } else if location.starts_with('/') {
        format!("{scheme}{authority}{}",normalize_redirect_path(location))
    } else if location.starts_with('?') {
        let path=base_path.split('?').next().unwrap_or("/");
        format!("{scheme}{authority}{path}{location}")
    } else {
        let base=base_path.split('?').next().unwrap_or("/");
        let prefix=base.rsplit_once('/').map(|(head,_)|head).unwrap_or("");
        format!("{scheme}{authority}{}",normalize_redirect_path(&format!("{prefix}/{location}")))
    };
    // Re-run the normal address validator. Production redirects therefore stay HTTPS,
    // and fixture redirects can only return to explicit loopback addresses.
    address(&candidate,fixture)?;
    Ok(candidate)
}

fn capture_once(a:&Address)->io::Result<(Capture,Option<String>)> {
    let started = Instant::now();
    let mode = if a.fixture {
        WINHTTP_ACCESS_TYPE_NO_PROXY
    } else {
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY
    };
    let user_agent = utf16("Yangmao-Ops public archive reader");
    let host = utf16(&a.host);
    let method = utf16("GET");
    let path = utf16(&a.uri);
    // Handles are owned for one bounded GET hop. Redirects are re-validated and
    // bounded by the caller rather than letting WinHTTP chase them implicitly.
    unsafe {
        let session = Handle::checked(WinHttpOpen(user_agent.as_ptr(), mode, null(), null(), 0))?;
        ok(WinHttpSetTimeouts(session.0, 4000, 6000, 6000, 8000))?;
        let connect = Handle::checked(WinHttpConnect(session.0, host.as_ptr(), a.port, 0))?;
        let request = Handle::checked(WinHttpOpenRequest(
            connect.0,
            method.as_ptr(),
            path.as_ptr(),
            null(),
            null(),
            null(),
            if a.fixture { 0 } else { WINHTTP_FLAG_SECURE },
        ))?;
        let headers=utf16("Accept: text/html,application/xhtml+xml;q=0.9,*/*;q=0.8\r\nAccept-Encoding: gzip, deflate");
        ok(WinHttpAddRequestHeaders(request.0,headers.as_ptr(),u32::MAX,WINHTTP_ADDREQ_FLAG_ADD))?;
        let flags =
            WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_AUTHENTICATION | WINHTTP_DISABLE_REDIRECTS;
        ok(WinHttpSetOption(
            request.0,
            WINHTTP_OPTION_DISABLE_FEATURE,
            (&flags as *const u32).cast(),
            4,
        ))?;
        ok(WinHttpSendRequest(request.0, null(), 0, null(), 0, 0, 0))?;
        ok(WinHttpReceiveResponse(request.0, null_mut()))?;
        let mut status = 0u32;
        let mut length = 4;
        ok(WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null(),
            (&mut status as *mut u32).cast(),
            &mut length,
            null_mut(),
        ))?;
        let empty=|truncated,encoding,body|Capture{status,body,truncated,encoding,final_url:None,redirects:vec![]};
        if status != 200 {
            return Ok((empty(false,None,vec![]),header_value(&request,WINHTTP_QUERY_LOCATION,2048)));
        }
        let encoding=content_encoding(&request);
        // Compressed bodies stay at the original 1 MiB wire cap and are limited
        // again after decoding; uncompressed HTML may use the 4 MiB text cap.
        let wire_cap=if encoding.is_some(){MAX}else{TEXT_MAX};
        let mut body = Vec::new();
        let mut data = [0u8; 8192];
        loop {
            if started.elapsed() > Duration::from_secs(30) {
                return Ok((empty(true,encoding,body),None));
            }
            let mut count = 0;
            ok(WinHttpReadData(
                request.0,
                data.as_mut_ptr().cast(),
                data.len() as u32,
                &mut count,
            ))?;
            if count == 0 {
                break;
            }
            let remain = wire_cap - body.len();
            if count as usize > remain {
                body.extend_from_slice(&data[..remain]);
                return Ok((empty(true,encoding,body),None));
            }
            body.extend_from_slice(&data[..count as usize]);
        }
        Ok((empty(false,encoding,body),None))
    }
}

pub(crate) struct PublicTextPage {
    pub(crate) status: u32,
    pub(crate) body: String,
    pub(crate) final_url: Option<String>,
}

pub(crate) fn get_https_text(url: &str) -> Result<PublicTextPage> {
    let a = address(url, false)?;
    let cap = capture(a).map_err(anyhow::Error::from)?;
    let body = w1_text(&cap.body, cap.encoding.as_deref())?.into_owned();
    Ok(PublicTextPage { status: cap.status, body, final_url: cap.final_url })
}

fn capture(start: Address) -> io::Result<Capture> {
    let mut current=start;
    let mut current_url=url_of(&current);
    let mut redirects=Vec::new();
    loop {
        let (mut one,location)=capture_once(&current)?;
        one.final_url=Some(current_url.clone());
        one.redirects=redirects.clone();
        if !matches!(one.status,301|302|303|307|308) {
            return Ok(one);
        }
        let Some(location)=location else{return Ok(one);};
        if redirects.len()>=MAX_REDIRECTS {return Ok(one);}
        let Ok(next)=resolve_redirect(&current_url,&location,current.fixture) else{return Ok(one);};
        let Ok(next_address)=address(&next,current.fixture) else{return Ok(one);};
        redirects.push(next.clone());
        current_url=next;
        current=next_address;
    }
}
fn isolation(db: &Path, fixture: bool) -> Result<Connection> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("state");
    fs::create_dir_all(&root)?;
    let parent = db.parent().context("请给出 state 下的独立读取库路径")?;
    let parent = parent.canonicalize()?;
    ensure!(
        parent.starts_with(root.canonicalize()?) && (!fixture || parent != root.canonicalize()?),
        "读取库必须在工作台私有 state 下；夹具须单独目录"
    );
    ensure!(
        db.file_name().is_some_and(|name| name == "public.sqlite3"),
        "只允许使用独立 public.sqlite3 读取库"
    );
    if db.exists() {
        ensure!(
            db.canonicalize()?.parent() == Some(parent.as_path()),
            "读取库必须位于指定位置"
        );
    }
    let c = Connection::open(db)?;
    c.busy_timeout(Duration::from_secs(5))?;
    c.execute_batch("PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS capture_plan(id INTEGER PRIMARY KEY CHECK(id=1),hash TEXT NOT NULL,mode TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS captures(id TEXT PRIMARY KEY,url TEXT NOT NULL,state TEXT NOT NULL,http INTEGER,
          note TEXT,started TEXT NOT NULL,finished TEXT,raw BLOB);
        CREATE TABLE IF NOT EXISTS protected_origin(host TEXT PRIMARY KEY,source TEXT NOT NULL,reason TEXT NOT NULL,at TEXT NOT NULL);")?;
    Ok(c)
}
fn decode_plan(raw: &[u8], fixture: bool) -> Result<Plan> {
    let plan: Plan =
        serde_json::from_str(std::str::from_utf8(raw)?.trim_start_matches('\u{feff}'))?;
    NaiveDate::parse_from_str(&plan.date, "%Y-%m-%d")?;
    let mut ids = BTreeSet::new();
    let mut urls = BTreeSet::new();
    ensure!(
        !plan.sources.is_empty() && plan.sources.len() <= 250,
        "无有效来源或超过 250 个来源"
    );
    for s in &plan.sources {
        address(&s.url, fixture)?;
        ensure!(
            ids.insert(&s.id)
                && urls.insert(&s.url)
                && s.id.len() <= 160
                && !s.id.trim().is_empty()
                && !s.markers.is_empty()
                && s.markers.len() <= 10
                && s.markers
                    .iter()
                    .all(|m| !m.trim().is_empty() && m.len() <= 500),
            "来源 ID、网址或内容证据无效/重复"
        );
    }
    Ok(plan)
}

pub(crate) fn identity(raw: &[u8], fixture: bool, day: &str) -> Result<(String, usize)> {
    let plan = decode_plan(raw, fixture)?;
    ensure!(plan.date == day, "公开来源计划与晨班业务日不匹配");
    Ok((format!("{:x}", Sha256::digest(raw)), plan.sources.len()))
}

pub(crate) fn official_origin(url:&str,fixture:bool)->Result<String>{
    let addr=address(url,fixture)?;
    let domain=addr.host.trim_end_matches('.').to_ascii_lowercase();
    ensure!(!["x.com","twitter.com","t.co"].iter().any(|site|domain==*site||domain.ends_with(&format!(".{site}"))),
        "W1 不接管 X 站点");
    Ok(addr.origin())
}

pub(crate) fn official_one(url:&str,markers:&[String],fixture:bool)->Result<(Value,Option<Vec<u8>>,bool)>{
    official_one_with_body(url,markers,fixture,false)
}

// W1 官方源读取：传输层失败（TLS/DNS/连接不可达）按有界次数与间隔重试。
// 仍失败时保持 outcome 仍是 transport_failed，但附上可审计的
// failure_class=external_site_unreachable 与 transport_retry 证据，
// 明确归为外部站点不可达，不误记为执行体故障；成功的读取不改变既有口径。
pub(crate) fn official_w1_one_with_retry(
    url: &str,
    markers: &[String],
    fixture: bool,
    max_attempts: u32,
    retry_interval: Duration,
    policy_version: i64,
) -> Result<(Value, Option<Vec<u8>>, bool)> {
    retry_transport_attempts(max_attempts, retry_interval, policy_version, || {
        official_one_with_body(url, markers, fixture, true)
    })
}

fn retry_transport_attempts<F>(
    max_attempts: u32,
    retry_interval: Duration,
    policy_version: i64,
    mut attempt_once: F,
) -> Result<(Value, Option<Vec<u8>>, bool)>
where
    F: FnMut() -> Result<(Value, Option<Vec<u8>>, bool)>,
{
    let max_attempts = max_attempts.clamp(1, 4);
    let interval_ms = retry_interval.as_millis().min(5000) as u64;
    let mut errors: Vec<Value> = Vec::new();
    for attempt in 1..=max_attempts {
        let (mut outcome, raw, stop) = attempt_once()?;
        if outcome["outcome"] == "transport_failed" {
            errors.push(json!({
                "attempt": attempt,
                "observed_at": outcome["observed_at"],
                "reason": outcome["reason"],
            }));
            if attempt < max_attempts {
                if !retry_interval.is_zero() {
                    thread::sleep(retry_interval);
                }
                continue;
            }
            outcome["failure_class"] = json!("external_site_unreachable");
            outcome["failure_scope"] = json!("external_site");
            outcome["transport_retry"] = json!({
                "policy_version": policy_version,
                "attempts": attempt,
                "max_attempts": max_attempts,
                "interval_ms": interval_ms,
                "exhausted": true,
                "recovered": false,
                "errors": errors,
            });
            return Ok((outcome, raw, stop));
        }
        if attempt > 1 {
            outcome["transport_retry"] = json!({
                "policy_version": policy_version,
                "attempts": attempt,
                "max_attempts": max_attempts,
                "interval_ms": interval_ms,
                "exhausted": false,
                "recovered": true,
                "prior_errors": errors,
            });
        }
        return Ok((outcome, raw, stop));
    }
    unreachable!("at least one transport attempt is always executed")
}

fn official_one_with_body(url:&str,markers:&[String],fixture:bool,w1:bool)->Result<(Value,Option<Vec<u8>>,bool)>{
    official_origin(url,fixture)?;
    ensure!(markers.len()<=10 && markers.iter().all(|m|!m.trim().is_empty()&&m.len()<=500),"官方页内容标记无效");
    let start=Utc::now().to_rfc3339();
    let mut encoding=None;
    let mut final_url=None;
    let mut redirects=vec![];
    let (state,http,reason,body,stop)=match capture(address(url,fixture)?) {
        Ok(c)=>{
            if w1 {encoding=c.encoding.clone();}
            final_url=c.final_url.clone();
            redirects=c.redirects.clone();
            classify_body(c,markers,w1)
        }
        Err(e)=>("transport_failed",None,Some(e.to_string()),None,false),
    };
    let disposition=match state {"captured"|"captured_bootstrap"|"captured_marker_unconfirmed"=>"read","http_not_read"=>"not_read",state=>state};
    let mut result=json!({"outcome":disposition,"reader_state":state,"http_status":http,"reason":reason,
        "started_at":start,"observed_at":Utc::now().to_rfc3339(),"request_sent":if state=="transport_failed"{None}else{Some(true)}});
    if let Some(coding)=encoding {result["content_encoding"]=coding.into();}
    if let Some(final_url)=final_url {result["final_url"]=final_url.into();}
    if !redirects.is_empty() {result["redirects"]=json!(redirects);}
    Ok((result,body,stop))
}

pub(crate) fn run(args: &[String]) -> Result<Value> {
    run_with(args, |_| Ok(()))
}

#[derive(serde::Serialize)]
pub struct Material {
    pub id: String,
    pub url: String,
    pub received_at: String,
    pub digest: String,
    pub bytes: usize,
}
fn publish(
    c: &Connection,
    source: Option<&str>,
    callback: &mut impl FnMut(Material) -> Result<()>,
) -> Result<()> {
    let mut q=c.prepare("SELECT id,url,finished,raw FROM captures WHERE state='captured' AND (?1 IS NULL OR id=?1) ORDER BY rowid")?;
    let rows = q.query_map([source], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Vec<u8>>(3)?,
        ))
    })?;
    for row in rows {
        let (id, url, received_at, raw) = row?;
        let digest = format!("{:x}", Sha256::digest(&raw));
        callback(Material {
            id,
            url,
            received_at,
            digest,
            bytes: raw.len(),
        })?;
    }
    Ok(())
}
pub(crate) fn raw_material(db: &Path, id: &str) -> Result<Option<Vec<u8>>> {
    let c = Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    Ok(c.query_row(
        "SELECT raw FROM captures WHERE id=?1 AND state='captured'",
        [id],
        |r| r.get(0),
    )
    .optional()?)
}

pub(crate) fn loopback_targets(port: u16) -> Result<Value> {
    let reply = capture(Address {host:"127.0.0.1".into(),port,uri:"/json/list".into(),fixture:true})?;
    ensure!(reply.status == 200 && !reply.truncated, "原 Edge 未返回可核对的标签清单");
    Ok(serde_json::from_slice(&reply.body)?)
}
pub(crate) fn loopback_browser_version(port: u16) -> Result<Value> {
    let reply = capture(Address {host:"127.0.0.1".into(),port,uri:"/json/version".into(),fixture:true})?;
    ensure!(reply.status == 200 && !reply.truncated, "Edge 未返回浏览器标识");
    Ok(serde_json::from_slice(&reply.body)?)
}
pub(crate) fn run_with(
    args: &[String],
    mut callback: impl FnMut(Material) -> Result<()>,
) -> Result<Value> {
    let plan_path = Path::new(crate::opt(args, "--plan").context("需要 --plan")?);
    let db = Path::new(crate::opt(args, "--db").context("需要 --db")?);
    let fixture = args.iter().any(|x| x == "--fixture");
    let inspect = args.get(1).is_some_and(|a| a == "status");
    let raw = fs::read(plan_path)?;
    let plan_hash = format!("{:x}", Sha256::digest(&raw));
    let plan = decode_plan(&raw, fixture)?;
    let day = NaiveDate::parse_from_str(&plan.date, "%Y-%m-%d")?;
    let realm = if fixture { "fixture" } else { "public" };
    if !fixture && !inspect {
        let grant = fs::read_to_string(
            crate::opt(args, "--grant").context("正常公网读取须由统筹交接并给出本日授权")?,
        )?;
        let grant: Value = serde_json::from_str(grant.trim_start_matches('\u{feff}'))?;
        let now = Utc::now().with_timezone(&FixedOffset::east_opt(28800).unwrap());
        ensure!(
            now.date_naive() == day
                && grant["date"] == plan.date
                && grant["plan_sha256"] == plan_hash
                && grant["scope"] == "native-public-static-slice"
                && grant["sole_operator"] == true
                && grant["approved_by"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty()),
            "授权未绑定当日原计划和唯一运行方"
        );
    }
    let mut c = isolation(db, fixture)?;
    if !inspect {
        let guard_path = db.with_file_name("public.active.sqlite3");
        let mut guard = Connection::open(guard_path)?;
        guard.busy_timeout(Duration::ZERO)?;
        let _serial = guard
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .context("本批原生读取仍在运行")?;
        c.execute(
            "INSERT OR IGNORE INTO capture_plan VALUES (1,?1,?2)",
            params![plan_hash, realm],
        )?;
        verify_identity(&c, &plan_hash, realm)?;
        publish(&c, None, &mut callback)?;
        let in_flight = {
            let mut q = c.prepare("SELECT id,url FROM captures WHERE state='in_flight'")?;
            let rows = q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        if !in_flight.is_empty() {
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for (id, url) in in_flight {
                let origin = address(&url, fixture)?.origin();
                let note = "原进程未保存结果；保留停点，等待核实后再处理该来源";
                let now = Utc::now().to_rfc3339();
                tx.execute(
                    "UPDATE captures SET state='interrupted',note=?2,finished=?3 WHERE id=?1",
                    params![id, note, now],
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO protected_origin VALUES (?1,?2,?3,?4)",
                    params![origin, id, note, now],
                )?;
            }
            tx.commit()?;
        }
        let limit = crate::opt(args, "--limit")
            .map(str::parse::<usize>)
            .transpose()?
            .unwrap_or(plan.sources.len());
        ensure!(limit > 0, "本次读取上限至少为一条");
        let delay = if fixture {
            Duration::from_millis(180)
        } else {
            Duration::from_secs(8)
        };
        let mut attempted = 0;
        for source in &plan.sources {
            let addr = address(&source.url, fixture)?;
            let host = addr.origin();
            let present: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM captures WHERE id=?1)",
                [&source.id],
                |r| r.get(0),
            )?;
            if present {
                continue;
            }
            let stopped: Option<String> = c
                .query_row(
                    "SELECT reason FROM protected_origin WHERE host=?1",
                    [&host],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(reason) = stopped {
                c.execute("INSERT INTO captures(id,url,state,note,started,finished) VALUES (?1,?2,'protected_stop',?3,?4,?4)",
                    params![source.id,source.url,reason,Utc::now().to_rfc3339()])?;
                continue;
            }
            if attempted >= limit {
                break;
            }
            if let Some(last)=c.query_row("SELECT max(started) FROM captures WHERE http IS NOT NULL OR state IN ('in_flight','interrupted','transport_failed')",
                [],|r|r.get::<_,Option<String>>(0))?.and_then(|s|DateTime::parse_from_rfc3339(&s).ok()) {
                let elapsed=(Utc::now()-last.with_timezone(&Utc)).to_std().unwrap_or_default();
                if elapsed<delay {thread::sleep(delay-elapsed);}
            }
            let at = Utc::now().to_rfc3339();
            c.execute(
                "INSERT INTO captures(id,url,state,started) VALUES (?1,?2,'in_flight',?3)",
                params![source.id, source.url, at],
            )?;
            let (state, code, note, raw, stop) = match capture(addr) {
                Ok(result) => classify(result, &source.markers),
                Err(e) => ("transport_failed", None, Some(e.to_string()), None, false),
            };
            let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let at = Utc::now().to_rfc3339();
            tx.execute(
                "UPDATE captures SET state=?2,http=?3,note=?4,finished=?5,raw=?6 WHERE id=?1",
                params![source.id, state, code, note, at, raw],
            )?;
            if stop {
                tx.execute(
                    "INSERT OR IGNORE INTO protected_origin VALUES (?1,?2,?3,?4)",
                    params![host, source.id, note, at],
                )?;
            }
            tx.commit()?;
            attempted += 1;
            if state == "captured" {
                publish(&c, Some(&source.id), &mut callback)?;
            }
        }
    } else {
        verify_identity(&c, &plan_hash, realm)?;
    }
    let mut q = c.prepare(
        "SELECT id,url,state,http,note,started,finished,length(raw) FROM captures ORDER BY rowid",
    )?;
    let rows=q.query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"url":r.get::<_,String>(1)?,"state":r.get::<_,String>(2)?,
        "http":r.get::<_,Option<u32>>(3)?,"reason":r.get::<_,Option<String>>(4)?,"started":r.get::<_,String>(5)?,
        "finished":r.get::<_,Option<String>>(6)?,"saved_bytes":r.get::<_,Option<usize>>(7)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        json!({"mode":realm,"date":plan.date,"plan_sha256":plan_hash,"planned":plan.sources.len(),"records":rows,"database":db,
        "scope":"静态原件读取，仅证明已读到标记内容，不代表 W1 已完整或替代原晨采"}),
    )
}
fn verify_identity(c: &Connection, hash: &str, mode: &str) -> Result<()> {
    let current = c.query_row("SELECT hash,mode FROM capture_plan WHERE id=1", [], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    ensure!(
        current.0 == hash && current.1 == mode,
        "读取库绑定另一份计划；不能混用原有进度"
    );
    Ok(())
}

fn decode_entities(input:&str)->Cow<'_,str> {
    if !input.contains('&') {return Cow::Borrowed(input);}
    let mut out=String::with_capacity(input.len());
    let mut rest=input;
    while let Some(at)=rest.find('&') {
        out.push_str(&rest[..at]);
        let tail=&rest[at+1..];
        let Some(end)=tail.find(';').filter(|end|*end<=32) else{
            out.push('&');rest=tail;continue;
        };
        let entity=&tail[..end];
        let decoded=match entity {
            "amp"=>"&".into(),"lt"=>"<".into(),"gt"=>">".into(),"quot"=>"\"".into(),
            "apos"|"39"=>"'".into(),"nbsp"=>"\u{00a0}".into(),"copy"=>"©".into(),"reg"=>"®".into(),
            "trade"=>"™".into(),"hellip"=>"…".into(),"mdash"=>"—".into(),"ndash"=>"–".into(),
            "lsquo"=>"‘".into(),"rsquo"=>"’".into(),"ldquo"=>"“".into(),"rdquo"=>"”".into(),
            _=>entity.strip_prefix("#x").or_else(||entity.strip_prefix("#X"))
                .and_then(|v|u32::from_str_radix(v,16).ok())
                .or_else(||entity.strip_prefix('#').and_then(|v|v.parse::<u32>().ok()))
                .and_then(char::from_u32).map(|v|v.to_string()).unwrap_or_else(||format!("&{entity};")),
        };
        out.push_str(&decoded);
        rest=&tail[end+1..];
    }
    out.push_str(rest);
    Cow::Owned(out)
}

pub(crate) fn normalized_page_text(input:&str)->String {
    decode_entities(input).split_whitespace().collect::<Vec<_>>().join(" ")
}


fn find_ascii(haystack:&[u8],needle:&[u8],from:usize)->Option<usize> {
    if needle.is_empty()||from>=haystack.len() {return None;}
    haystack.get(from..)?.windows(needle.len()).position(|w|w==needle).map(|p|p+from)
}

fn skip_tag(input:&str,lower:&[u8],mut at:usize,close:&[u8])->usize {
    let bytes=input.as_bytes();
    if let Some(end)=find_ascii(lower,close,at) {
        if let Some(gt)=find_ascii(lower,b">",end) {return gt+1;}
    }
    while at<bytes.len() {
        if bytes[at]==b'>' {return at+1;}
        at+=1;
    }
    input.len()
}

fn visible_text(input:&str)->String {
    let bytes=input.as_bytes();
    let lower=bytes.iter().map(|b|b.to_ascii_lowercase()).collect::<Vec<_>>();
    let mut out=String::new();
    let mut at=0;
    while at<bytes.len() {
        if bytes[at]==b'<' {
            if lower.get(at..at+4)==Some(b"<!--") {
                at=find_ascii(&lower,b"-->",at+4).map(|p|p+3).unwrap_or(input.len());
            } else if lower.get(at..at+7)==Some(b"<script") {
                at=skip_tag(input,&lower,at+7,b"</script");
            } else if lower.get(at..at+6)==Some(b"<style") {
                at=skip_tag(input,&lower,at+6,b"</style");
            } else {
                while at<bytes.len() && bytes[at]!=b'>' {at+=1;}
                at=(at+1).min(bytes.len());
            }
        } else {
            let start=at;
            while at<bytes.len() && bytes[at]!=b'<' {at+=1;}
            out.push_str(&input[start..at]);
            out.push(' ');
        }
    }
    normalized_page_text(&out)
}

fn page_title(input:&str)->Option<String> {
    let bytes=input.as_bytes();
    let lower=bytes.iter().map(|b|b.to_ascii_lowercase()).collect::<Vec<_>>();
    let start=find_ascii(&lower,b"<title",0)?;
    let open=find_ascii(&lower,b">",start)?;
    let end=find_ascii(&lower,b"</title",open+1)?;
    if end<=open+1 {return None;}
    let title=normalized_page_text(&input[open+1..end]);
    (!title.is_empty()).then_some(title)
}

pub(crate) fn error_page_like(title:Option<&str>,visible:&str)->bool {
    let head=format!("{} {}",title.unwrap_or_default(),visible.chars().take(800).collect::<String>()).to_ascii_lowercase();
    ["page not found","404 not found","access denied","app unavailable in region","unavailable in region"]
        .iter().any(|needle|head.contains(needle))
}

fn body_slice(input:&str)->&str {
    let bytes=input.as_bytes();
    let lower=bytes.iter().map(|b|b.to_ascii_lowercase()).collect::<Vec<_>>();
    let Some(start)=find_ascii(&lower,b"<body",0) else{return input};
    let open=find_ascii(&lower,b">",start).unwrap_or(start);
    &input[(open+1).min(input.len())..]
}

fn script_tag_bytes(input:&str)->usize {
    let bytes=input.as_bytes();
    let lower=bytes.iter().map(|b|b.to_ascii_lowercase()).collect::<Vec<_>>();
    let mut total:usize=0;
    let mut at=0;
    while let Some(start)=find_ascii(&lower,b"<script",at) {
        let end=find_ascii(&lower,b"</script",start+7).map(|p|p+9).unwrap_or(input.len());
        total=total.saturating_add(end.saturating_sub(start));
        at=end;
    }
    total
}

pub(crate) fn w1_static_shell(body:&[u8],encoding:Option<&str>)->bool {
    let Ok(text)=w1_text(body,encoding) else{return false};
    let visible=visible_text(body_slice(&text));
    let visible_chars=visible.chars().count();
    if visible_chars>=120 || error_page_like(page_title(&text).as_deref(),&visible) {
        return false;
    }
    let lower=text.to_ascii_lowercase();
    let mount=lower.contains("id=\"root\"") || lower.contains("id='root'")
        || lower.contains("id=\"app\"") || lower.contains("id='app'")
        || lower.contains("__next") || lower.contains("webpack");
    let script_bytes=script_tag_bytes(&text);
    let script_dominated=script_bytes>=4096 && script_bytes>=visible_chars.saturating_mul(20);
    lower.contains("<script") && (mount || visible_chars<40 || script_dominated)
}

type Outcome = (
    &'static str,
    Option<u32>,
    Option<String>,
    Option<Vec<u8>>,
    bool,
);
fn classify(value: Capture, markers: &[String]) -> Outcome {
    classify_body(value,markers,false)
}

fn classify_body(value: Capture, markers: &[String], w1: bool) -> Outcome {
    let status = Some(value.status);
    if matches!(value.status, 401 | 403 | 407 | 429) {
        return (
            "denied",
            status,
            Some(format!("HTTP {}，已停止同域后续读取", value.status)),
            None,
            true,
        );
    }
    if value.status != 200 {
        return (
            "http_not_read",
            status,
            Some("未重试或跟随跳转".into()),
            None,
            false,
        );
    }
    let t = if w1 {
        match w1_text(&value.body,value.encoding.as_deref()) {
            Ok(text)=>text,
            Err(error)=>return ("partial",status,Some(format!("{error:#}")),Some(value.body),false),
        }
    } else { String::from_utf8_lossy(&value.body) };
    let lower = t.to_ascii_lowercase();
    if [
        "cf-chl-",
        "verify you are human",
        "just a moment...</title>",
        "/captcha/challenge",
        "<title>sign in",
        "<title>log in",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return (
            "challenge",
            status,
            Some("正文像登录或验证页面，已停止同域后续读取".into()),
            Some(value.body),
            true,
        );
    }
    let normalized=normalized_page_text(&t);
    let markers_present=!markers.is_empty() && markers.iter().all(|m|normalized.contains(&normalized_page_text(m)));
    if value.truncated {
        return (
            "partial",
            status,
            Some(if value.encoding.is_some(){"原件超过 1 MiB 压缩网络上限".into()}else{"原件超过 4 MiB 网络上限".into()}),
            Some(value.body),
            false,
        );
    }
    if markers_present {
        return ("captured", status, None, Some(value.body), false);
    }
    if !w1 {
        return (
            "partial",
            status,
            Some("标记缺失".into()),
            Some(value.body),
            false,
        );
    }
    let title=page_title(&t);
    let visible=visible_text(&t);
    if visible.chars().count()<120 || error_page_like(title.as_deref(),&visible) {
        return (
            "partial",
            status,
            Some("标记缺失且静态正文不足或像错误页".into()),
            Some(value.body),
            false,
        );
    }
    // A signed first-party URL plus a substantive non-error HTML page is real
    // read evidence even when the previous title marker moved. Keep the exact
    // marker state visible instead of hiding the weaker identity proof.
    (if markers.is_empty(){"captured_bootstrap"}else{"captured_marker_unconfirmed"},status,None,Some(value.body),false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::net::TcpListener;

    fn capture_body(body:&str,truncated:bool)->Capture {
        Capture{status:200,body:body.as_bytes().to_vec(),truncated,encoding:None,final_url:None,redirects:vec![]}
    }

    #[test]
    fn w1_marker_matching_decodes_entities_and_normalizes_whitespace() {
        let page="<html><head><title>AutoClaw Blog | Product Updates, Tutorials &amp; News</title></head><body>正文</body></html>";
        let (state,_,_,_,stop)=classify_body(capture_body(page,false),&["AutoClaw Blog | Product Updates, Tutorials & News".into()],true);
        assert_eq!(state,"captured");
        assert!(!stop);
    }

    #[test]
    fn moved_title_is_transparently_read_but_shell_or_error_page_is_partial() {
        let body="这是已经改变的定价页正文，包含套餐、价格、免费额度和官方说明。".repeat(5);
        let page=format!("<html><head><title>New Pricing Title</title><script>broken()</script></head><body>{body}</body></html>");
        let (state,_,reason,_,_)=classify_body(capture_body(&page,false),&["Old Campaign Title".into()],true);
        assert_eq!(state,"captured_marker_unconfirmed");
        assert_eq!(reason,None);

        let (state,_,_,_,_)=classify_body(capture_body(&page,false),&[],true);
        assert_eq!(state,"captured_bootstrap");

        let shell="<html><head><title>Claude</title><script>window.app=true</script></head><body><div id=root></div></body></html>";
        let (state,_,reason,_,_)=classify_body(capture_body(shell,false),&[],true);
        assert_eq!(state,"partial");
        assert!(reason.unwrap().contains("静态正文不足"));
        assert!(w1_static_shell(shell.as_bytes(),None));
        let script_dominated=format!("<html><head><title>Store</title></head><body><div id=buy-cards></div><script>{}</script></body></html>","x".repeat(5000));
        assert!(w1_static_shell(script_dominated.as_bytes(),None));
        assert!(!w1_static_shell(page.as_bytes(),None));
        let missing="<html><head><title>404 not found</title><script>window.app=true</script></head><body><div id=root></div></body></html>";
        assert!(!w1_static_shell(missing.as_bytes(),None));

        let error="<html><head><title>404 not found</title></head><body>missing page missing page missing page missing page missing page missing page missing page</body></html>";
        let (state,_,_,_,_)=classify_body(capture_body(error,false),&[],true);
        assert_eq!(state,"partial");
    }

    #[test]
    fn w1_text_accepts_html_del_and_c1_mojibake_but_still_rejects_binary_controls() {
        assert!(w1_text("title\x7f<body>ok</body>".as_bytes(),None).is_ok());
        assert!(w1_text("<svg id=\"Logo / \u{008a}\u{0096}\u{009f}\"></svg><body>ok</body>".as_bytes(),None).is_ok());
        assert!(w1_text("title\x00<body>ok</body>".as_bytes(),None).is_err());
    }

    #[test]
    fn gzip_body_can_decode_beyond_wire_cap_within_text_cap() {
        use flate2::{Compression,write::GzEncoder};
        let marker="Plans for GitHub Copilot - GitHub Docs";
        let plain=format!("<title>{marker}</title>{}", "x".repeat(MAX+100));
        let mut encoder=GzEncoder::new(Vec::new(),Compression::fast());
        encoder.write_all(plain.as_bytes()).unwrap();
        let compressed=encoder.finish().unwrap();
        assert!(compressed.len()<MAX);
        assert!(plain.len()>MAX && plain.len()<TEXT_MAX);
        let text=w1_text(&compressed,Some("gzip")).unwrap();
        assert!(text.contains(marker));
    }

    #[test]
    fn redirect_resolution_accepts_https_and_rejects_downgrade() {
        let base="https://example.com/docs/pricing";
        assert_eq!(resolve_redirect(base,"/pricing/",false).unwrap(),"https://example.com/pricing/");
        assert_eq!(resolve_redirect(base,"../plans?x=1",false).unwrap(),"https://example.com/plans?x=1");
        assert_eq!(resolve_redirect(base,"https://www.example.com/pricing",false).unwrap(),"https://www.example.com/pricing");
        assert!(resolve_redirect(base,"http://example.com/pricing",false).is_err());
    }

    fn serve_once(responses:Vec<String>)->u16 {
        let listener=TcpListener::bind("127.0.0.1:0").unwrap();
        let port=listener.local_addr().unwrap().port();
        thread::spawn(move||{
            for response in responses {
                let (mut stream,_)=listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut buf=[0u8;4096];
                let mut seen=Vec::new();
                while !seen.windows(4).any(|w|w==b"\r\n\r\n") {
                    let n=stream.read(&mut buf).unwrap();
                    if n==0 {break;}
                    seen.extend_from_slice(&buf[..n]);
                }
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        port
    }

    #[test]
    fn bounded_redirects_are_followed_without_cookies() {
        let final_body="<title>Redirect Target</title><body>public page</body>";
        let responses=vec![
            "HTTP/1.1 301 Moved Permanently\r\nLocation: /final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned(),
            format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",final_body.len(),final_body),
        ];
        let port=serve_once(responses);
        let initial=format!("http://127.0.0.1:{port}/old");
        let got=capture(address(&initial,true).unwrap()).unwrap();
        assert_eq!(got.status,200);
        assert_eq!(got.final_url.as_deref(),Some(format!("http://127.0.0.1:{port}/final").as_str()));
        assert_eq!(got.redirects.len(),1);
        let (state,_,_,_,_)=classify_body(got,&["Redirect Target".into()],true);
        assert_eq!(state,"captured");
    }

    #[test]
    fn w1_transport_retry_is_bounded_by_attempts_and_interval_and_classifies_external_unreachable() {
        let calls = std::cell::Cell::new(0u32);
        let started = Instant::now();
        let (outcome, raw, stop) = retry_transport_attempts(3, Duration::from_millis(20), 7, || {
            calls.set(calls.get() + 1);
            Ok((json!({"outcome":"transport_failed","reader_state":"transport_failed",
                "http_status":Value::Null,"reason":"OS Error 12029 (os error 12029)",
                "started_at":"2026-12-29T07:31:00+08:00","observed_at":"2026-12-29T07:31:01+08:00",
                "request_sent":Value::Null}), None, false))
        }).unwrap();
        assert_eq!(calls.get(), 3);
        assert!(started.elapsed() >= Duration::from_millis(40), "两次重试之间必须间隔等待");
        assert_eq!(outcome["outcome"], "transport_failed", "仍失败时保持 transport_failed 原判");
        assert_eq!(outcome["failure_class"], "external_site_unreachable");
        assert_eq!(outcome["failure_scope"], "external_site");
        assert_eq!(outcome["transport_retry"]["attempts"], 3);
        assert_eq!(outcome["transport_retry"]["max_attempts"], 3);
        assert_eq!(outcome["transport_retry"]["interval_ms"], 20);
        assert_eq!(outcome["transport_retry"]["exhausted"], true);
        assert_eq!(outcome["transport_retry"]["recovered"], false);
        assert_eq!(outcome["transport_retry"]["errors"].as_array().unwrap().len(), 3);
        assert_eq!(outcome["transport_retry"]["policy_version"], 7);
        assert!(raw.is_none() && !stop);
        // 尝试次数是硬上限：配置再大也封顶 4 次。
        let capped = std::cell::Cell::new(0u32);
        let _ = retry_transport_attempts(99, Duration::ZERO, 0, || {
            capped.set(capped.get() + 1);
            Ok((json!({"outcome":"transport_failed","reason":"x","observed_at":"t"}), None, false))
        }).unwrap();
        assert_eq!(capped.get(), 4, "传输重试总尝试次数硬上限为 4");
    }

    #[test]
    fn w1_transport_retry_recovers_without_changing_read_semantics() {
        let calls = std::cell::Cell::new(0u32);
        let (outcome, _raw, _stop) = retry_transport_attempts(3, Duration::from_millis(1), 3, || {
            calls.set(calls.get() + 1);
            if calls.get() < 3 {
                Ok((json!({"outcome":"transport_failed","reader_state":"transport_failed","reason":"OS Error 12029 (os error 12029)","observed_at":"t1"}), None, false))
            } else {
                Ok((json!({"outcome":"read","reader_state":"captured_bootstrap","http_status":200,"reason":Value::Null,"observed_at":"t3","request_sent":true}), Some(b"<html></html>".to_vec()), false))
            }
        }).unwrap();
        assert_eq!(calls.get(), 3);
        assert_eq!(outcome["outcome"], "read");
        assert_eq!(outcome["transport_retry"]["attempts"], 3);
        assert_eq!(outcome["transport_retry"]["recovered"], true);
        assert_eq!(outcome["transport_retry"]["exhausted"], false);
        assert_eq!(outcome["transport_retry"]["prior_errors"].as_array().unwrap().len(), 2);
        assert!(outcome.get("failure_class").is_none(), "恢复成功的读取不得带外部不可达分类");
    }

    #[test]
    fn w1_non_transport_outcomes_are_not_retried() {
        let calls = std::cell::Cell::new(0u32);
        let (outcome, _raw, _stop) = retry_transport_attempts(3, Duration::from_millis(1), 0, || {
            calls.set(calls.get() + 1);
            Ok((json!({"outcome":"denied","reader_state":"denied","http_status":403,"reason":"HTTP 403，已停止同域后续读取","observed_at":"t1","request_sent":true}), None, true))
        }).unwrap();
        assert_eq!(calls.get(), 1, "403 等保护性停点不得重试绕过");
        assert_eq!(outcome["outcome"], "denied");
        assert!(outcome.get("transport_retry").is_none());
    }

    #[test]
    fn w1_real_loopback_transport_failure_is_bounded_and_classified() {
        // 绑定后立即释放回环端口，连接被拒：真实的 WinHTTP 传输失败（与 OS Error 12029 同类）。
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let url = format!("http://127.0.0.1:{port}/docs");
        let (outcome, raw, stop) = official_w1_one_with_retry(url.as_str(), &["标记".into()], true, 2, Duration::ZERO, 5).unwrap();
        assert_eq!(outcome["outcome"], "transport_failed");
        assert_eq!(outcome["failure_class"], "external_site_unreachable");
        assert_eq!(outcome["failure_scope"], "external_site");
        assert_eq!(outcome["transport_retry"]["attempts"], 2);
        assert_eq!(outcome["transport_retry"]["exhausted"], true);
        assert_eq!(outcome["transport_retry"]["errors"].as_array().unwrap().len(), 2);
        let reason = outcome["reason"].as_str().unwrap_or_default().to_ascii_lowercase();
        assert!(reason.contains("os error") || reason.contains("12029"), "reason: {:?}", outcome["reason"]);
        assert!(raw.is_none() && !stop);
    }

    #[test]
    fn w1_successful_read_has_no_retry_annotation() {
        let body = format!("<html><head><title>Example Pricing</title></head><body>{}</body></html>",
            "公开价格、套餐、免费额度与官方说明。".repeat(12));
        let responses = vec![format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(), body)];
        let port = serve_once(responses);
        let url = format!("http://127.0.0.1:{port}/pricing");
        let (outcome, raw, stop) = official_w1_one_with_retry(&url, &["Example Pricing".into()], true, 3, Duration::from_millis(5), 0).unwrap();
        assert_eq!(outcome["outcome"], "read");
        assert_eq!(outcome["reader_state"], "captured");
        assert!(outcome.get("transport_retry").is_none(), "一次成功的读取不附重试记录");
        assert!(raw.is_some() && !stop);
    }
}
