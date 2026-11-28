mod checks;
mod import;
mod jobs;
mod process;

use anyhow::{bail, Context, Result};
use axum::{
    body::Bytes,
    extract::{Path as Route, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{Read, Write},
    net::{SocketAddrV4, TcpStream},
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Clone)]
struct App {
    db: PathBuf,
    assets: PathBuf,
    docs: PathBuf,
    port: u16,
}

fn connection(db: &Path) -> Result<Connection> {
    if let Some(dir) = db.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(dir)?;
    }
    let c = Connection::open(db)?;
    c.busy_timeout(std::time::Duration::from_secs(5))?;
    c.execute_batch("PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS snapshots(day TEXT PRIMARY KEY, body TEXT NOT NULL, rev INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS drafts(day TEXT NOT NULL, fact TEXT NOT NULL, channel TEXT NOT NULL,
          owner TEXT NOT NULL, fact_snapshot TEXT NOT NULL, PRIMARY KEY(day,fact,channel));
        CREATE TABLE IF NOT EXISTS draft_versions(day TEXT NOT NULL, fact TEXT NOT NULL, channel TEXT NOT NULL,
          rev INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, saved_at TEXT NOT NULL,
          PRIMARY KEY(day,fact,channel,rev), FOREIGN KEY(day,fact,channel) REFERENCES drafts(day,fact,channel));")?;
    jobs::schema(&c)?;
    Ok(c)
}

fn put_snapshot(c: &Connection, date: &str, source: Value) -> Result<Value> {
    let counts = source["counts"].clone();
    let n = c.execute(
        "INSERT INTO snapshots VALUES (?1,?2,1)
      ON CONFLICT(day) DO UPDATE SET body=excluded.body,rev=snapshots.rev+1
      WHERE excluded.body<>snapshots.body",
        params![date, serde_json::to_string(&source)?],
    )?;
    let rev: i64 = c.query_row("SELECT rev FROM snapshots WHERE day=?1", [date], |r| {
        r.get(0)
    })?;
    Ok(json!({"date":date, "changed":n==1,"revision":rev,"counts":counts}))
}

fn day(c: &Connection, date: &str) -> Result<Option<Value>> {
    let result = c
        .query_row("SELECT body,rev FROM snapshots WHERE day=?1", [date], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .optional()?;
    let Some((raw, rev)) = result else {
        return Ok(None);
    };
    let mut v: Value = serde_json::from_str(&raw)?;
    v["revision"] = json!(rev);
    v["drafts"] = json!(drafts(c, date)?);
    v["morning_job"] = jobs::view(c, date)?;
    Ok(Some(v))
}

fn drafts(c: &Connection, date: &str) -> Result<Vec<Value>> {
    let mut q = c.prepare(
        "SELECT d.fact,d.channel,d.owner,d.fact_snapshot,v.rev,v.title,v.body,v.saved_at
        FROM drafts d JOIN draft_versions v USING(day,fact,channel)
        WHERE d.day=?1 AND v.rev=(SELECT max(q.rev) FROM draft_versions q
          WHERE q.day=d.day AND q.fact=d.fact AND q.channel=d.channel) ORDER BY fact,channel",
    )?;
    let rows = q.query_map([date], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, String>(7)?,
        ))
    })?;
    rows.map(|row| {
        let (fact,channel,owner,source,rev,title,body,at)=row?;
        Ok(json!({"fact":fact,"channel":channel,"owner":owner,"source":serde_json::from_str::<Value>(&source)?,
            "revision":rev,"title":title,"body":body,"saved_at":at,"status":"本地草稿"}))
    }).collect()
}

type ApiResult<T> = std::result::Result<T, ApiError>;
struct ApiError(StatusCode, String);
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        eprintln!("{e:#}");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "本地记录读取或写入失败".to_owned(),
        )
    }
}
fn invalid(status: StatusCode, msg: &str) -> ApiError {
    ApiError(status, msg.to_owned())
}

fn same_host(app: &App, h: &HeaderMap) -> ApiResult<()> {
    let authority = format!("127.0.0.1:{}", app.port);
    if h.get(header::HOST).and_then(|v| v.to_str().ok()) != Some(authority.as_str()) {
        return Err(invalid(StatusCode::FORBIDDEN, "仅允许从本机地址访问"));
    }
    if let Some(origin) = h.get(header::ORIGIN) {
        if origin.to_str().ok().and_then(|s| s.strip_prefix("http://")) != Some(authority.as_str())
        {
            return Err(invalid(StatusCode::FORBIDDEN, "仅允许本机工作台提交"));
        }
    }
    Ok(())
}
fn valid_day(date: &str) -> ApiResult<()> {
    if date.len() != 10 || chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
        return Err(invalid(
            StatusCode::BAD_REQUEST,
            "请输入 YYYY-MM-DD 形式的业务日",
        ));
    }
    Ok(())
}
fn get_day(app: &App, date: &str) -> ApiResult<Value> {
    valid_day(date)?;
    day(&connection(&app.db)?, date)?
        .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "该业务日尚未导入"))
}

async fn api_day(
    State(app): State<Arc<App>>,
    Route(date): Route<String>,
    h: HeaderMap,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    Ok(Json(get_day(&app, &date)?))
}
async fn dates(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    let c = connection(&app.db)?;
    let read = || -> Result<Vec<String>> {
        let mut q = c.prepare("SELECT day FROM snapshots ORDER BY day DESC")?;
        let days = q
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(days)
    };
    Ok(Json(json!(read()?)))
}
async fn evidence(
    State(app): State<Arc<App>>,
    Route((date, id)): Route<(String, String)>,
    h: HeaderMap,
) -> ApiResult<Response> {
    same_host(&app, &h)?;
    let day = get_day(&app, &date)?;
    let missing = || invalid(StatusCode::NOT_FOUND, "原件未保存或已移走");
    let path = PathBuf::from(day["evidence"][id].as_str().ok_or_else(missing)?);
    let canon = path.canonicalize().map_err(|_| missing())?;
    let root = app.docs.canonicalize().map_err(|_| missing())?;
    if !canon.starts_with(root)
        || canon != path
        || !matches!(
            canon.extension().and_then(|x| x.to_str()),
            Some("md" | "json" | "txt" | "log")
        )
    {
        return Err(missing());
    }
    let len = canon.metadata().map_err(|_| missing())?.len();
    if len > 32 * 1024 * 1024 {
        return Err(invalid(
            StatusCode::PAYLOAD_TOO_LARGE,
            "原件较大，请在本机文件中查看",
        ));
    }
    Ok((
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        fs::read_to_string(canon).map_err(|_| missing())?,
    )
        .into_response())
}
async fn save_draft(
    State(app): State<Arc<App>>,
    Route((date, fact, channel)): Route<(String, String, String)>,
    h: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&date)?;
    if h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) != Some("application/json") {
        return Err(invalid(StatusCode::UNSUPPORTED_MEDIA_TYPE, "只接受 JSON"));
    }
    let owner = match channel.as_str() {
        "web" => "网站编辑",
        "x" => "X 写手",
        _ => return Err(invalid(StatusCode::BAD_REQUEST, "未知渠道")),
    };
    let req: Value = serde_json::from_slice(&body)
        .map_err(|_| invalid(StatusCode::BAD_REQUEST, "稿件格式错误"))?;
    let fields = || -> Option<(&str, &str, i64)> {
        Some((
            req.get("title")?.as_str()?,
            req.get("body")?.as_str()?,
            req.get("expected_revision")?.as_i64()?,
        ))
    };
    let (title, body, expected) = fields()
        .filter(|(t, b, v)| {
            !t.trim().is_empty() && t.chars().count() <= 300 && b.len() <= 128 * 1024 && *v >= 0
        })
        .ok_or_else(|| invalid(StatusCode::BAD_REQUEST, "请填写标题、正文和当前版本"))?;
    let mut c = connection(&app.db)?;
    let write = || -> ApiResult<()> {
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(anyhow::Error::from)?;
        let old = drafts(&tx, &date)?
            .into_iter()
            .find(|d| d["fact"] == fact && d["channel"] == channel);
        let rev = old
            .as_ref()
            .and_then(|d| d["revision"].as_i64())
            .unwrap_or(0);
        if old
            .as_ref()
            .is_some_and(|d| d["title"] == title && d["body"] == body)
        {
            return Ok(());
        }
        if rev != expected {
            return Err(invalid(
                StatusCode::CONFLICT,
                "草稿已更新，请重新载入后再保存",
            ));
        }
        if rev == 0 {
            let source = day(&tx, &date)?
                .and_then(|s| {
                    s["facts"]
                        .as_array()?
                        .iter()
                        .find(|f| f["id"] == fact)
                        .cloned()
                })
                .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "该业务日没有这张事实卡"))?;
            tx.execute(
                "INSERT INTO drafts VALUES (?1,?2,?3,?4,?5)",
                params![date, fact, channel, owner, source.to_string()],
            )
            .map_err(anyhow::Error::from)?;
        }
        tx.execute(
            "INSERT INTO draft_versions VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![
                date,
                fact,
                channel,
                rev + 1,
                title,
                body,
                chrono::Utc::now().to_rfc3339()
            ],
        )
        .map_err(anyhow::Error::from)?;
        tx.commit().map_err(anyhow::Error::from)?;
        Ok(())
    };
    let mut write = write;
    write()?;
    let draft = drafts(&c, &date)?
        .into_iter()
        .find(|d| d["fact"] == fact && d["channel"] == channel)
        .expect("saved draft");
    Ok(Json(draft))
}
async fn index(State(app): State<Arc<App>>, h: HeaderMap) -> ApiResult<Response> {
    same_host(&app, &h)?;
    let html = fs::read(app.assets.join("index.html")).map_err(|_| {
        invalid(
            StatusCode::SERVICE_UNAVAILABLE,
            "先在工程目录运行 npm run build",
        )
    })?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
            ),
        ],
        html,
    )
        .into_response())
}
async fn asset(
    State(app): State<Arc<App>>,
    Route(file): Route<String>,
    h: HeaderMap,
) -> ApiResult<Response> {
    same_host(&app, &h)?;
    if !file
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(invalid(StatusCode::NOT_FOUND, "文件不存在"));
    }
    let ty = if file.ends_with(".js") {
        "text/javascript; charset=utf-8"
    } else if file.ends_with(".css") {
        "text/css; charset=utf-8"
    } else {
        return Err(invalid(StatusCode::NOT_FOUND, "文件不存在"));
    };
    let data = fs::read(app.assets.join("assets").join(file))
        .map_err(|_| invalid(StatusCode::NOT_FOUND, "文件不存在"))?;
    Ok((
        [
            (header::CONTENT_TYPE, ty),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        data,
    )
        .into_response())
}

pub(crate) fn opt<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.windows(2)
        .find(|w| w[0] == name)
        .map(|w| w[1].as_str())
}
pub(crate) fn settings(args: &[String]) -> (PathBuf, PathBuf, PathBuf) {
    (
        opt(args, "--db").unwrap_or("state/ops.sqlite3").into(),
        opt(args, "--site").unwrap_or("../yangmao-web").into(),
        opt(args, "--reader").unwrap_or("../pyaireader").into(),
    )
}
fn cli_api(port: u16, verb: &str, path: &str, body: &str) -> Result<Value> {
    let mut socket = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port))?;
    socket.set_read_timeout(Some(std::time::Duration::from_secs(15)))?;
    write!(socket,"{verb} {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",body.len())?;
    let mut response = String::new();
    socket.read_to_string(&mut response)?;
    let (head, raw) = response.split_once("\r\n\r\n").context("API 响应不完整")?;
    let v: Value = serde_json::from_str(raw)?;
    if !head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .is_some_and(|n| n.starts_with('2'))
    {
        bail!("{v}");
    }
    Ok(v)
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let (db, site, reader) = settings(&args);
    let port = opt(&args, "--port").unwrap_or("8774").parse::<u16>()?;
    let date = opt(&args, "--date").unwrap_or("");
    let result=match args.first().map(String::as_str) {
        Some("import") => put_snapshot(&connection(&db)?,date,import::snapshot(&site,&reader,date)?)?,
        Some("today"|"inbox"|"drafts"|"candidate") => {
            chrono::NaiveDate::parse_from_str(date,"%Y-%m-%d")?;
            let v=cli_api(port,"GET",&format!("/api/days/{date}"),"")?;
            match args[0].as_str() {
                "today"=>json!({"date":v["date"],"revision":v["revision"],"planned":v["planned"],"started":v["started"],
                    "counts":v["counts"],"pools":v["pools"],"complete":v["complete"],"stages":v["stages"],"morning_job":v["morning_job"]}),
                "inbox"=>v["inbox"].clone(),"drafts"=>v["drafts"].clone(),
                _=>{
                    let key=opt(&args,"--id").context("需要 --id")?;
                    v["candidates"].as_array().unwrap().iter().find(|c|c["id"]==key).cloned().context("候选不存在")?
                }
            }
        }
        Some("morning"|"worker") => jobs::run(&args,&db,&site,&reader,date)?,
        Some("fixture") => jobs::fixture(&args,date)?,
        Some("check") if args.get(1).is_some_and(|x|x=="restart") => checks::restart()?,
        Some("serve") => {
            connection(&db)?;
            let app=Arc::new(App { db, assets:opt(&args,"--assets").unwrap_or("dist").into(),docs:site.join("docs/operations"),port });
            let router=Router::new().route("/",get(index)).route("/assets/:file",get(asset))
                .route("/api/days",get(dates)).route("/api/days/:date",get(api_day))
                .route("/api/days/:date/evidence/:id",get(evidence))
                .route("/api/days/:date/drafts/:fact/:channel",axum::routing::put(save_draft)).with_state(app);
            let listener=tokio::net::TcpListener::bind(SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST,port)).await?;
            println!("http://127.0.0.1:{port}");
            axum::serve(listener,router).await?;
            return Ok(());
        }
        _ => bail!("用法：yangmao-ops import|serve|today|candidate|inbox|drafts|morning [--date YYYY-MM-DD]"),
    };
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}
