// The clock and HTTP writes share one writer per database. Read operations
// use a separate pool; a writer timeout never falls back to a direct connection.
use anyhow::{Context, Result};
use r2d2_sqlite::SqliteConnectionManager;
use rusqlite::Connection;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering as AtomicOrdering2;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

// 写池超时绝不回退直连：SQLite 单写者由池内那一条持久化写连接保证，
// 超时后另开写者只会在 SQLite 文件锁层制造第二轮竞争。读池保留既有直连回退。
pub(crate) static POOL_FALLBACKS: AtomicU64 = AtomicU64::new(0);
static POOL_WRITE_OVERLOADS: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
static TEST_SLOW_WRITE_CHECKOUTS: AtomicU64 = AtomicU64::new(0);

type Pool = r2d2::Pool<SqliteConnectionManager>;
type Pooled = r2d2::PooledConnection<SqliteConnectionManager>;

pub(crate) struct Pools {
    read: Pool,
    write: Pool,
}

fn registry() -> &'static Mutex<HashMap<PathBuf, Pools>> {
    static REG: OnceLock<Mutex<HashMap<PathBuf, Pools>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

thread_local! {
    static WRITE_ROLE: Cell<bool> = const { Cell::new(false) };
    // HTTP 写请求在 spawn_blocking 线程里执行；该线程不是固定的时钟线程，
    // 因此不能沿用 WRITE_ROLE 的永久标记。由中间件为一次请求建立短生命周期
    // 的写角色，保证 HTTP 写与时钟写共享同一个 max=1 写池。
    // Tokio blocking 线程不继承 thread-local：handler 若再 spawn_blocking，
    // 内层闭包必须自行用 enter_http_write_role 建立同范围角色，否则写连接
    // 会误从 8 条读池取得，与唯一写池形成多写者。
    static HTTP_WRITE_ROLE: Cell<bool> = const { Cell::new(false) };
    static WRITE_OPERATION: RefCell<String> = RefCell::new(String::from("background-write"));
}

// 时钟线程入口调用一次。此后本线程所有 connection() 走写池。
pub(crate) fn enter_write_role() {
    WRITE_ROLE.with(|w| w.set(true));
}

fn write_role() -> bool {
    WRITE_ROLE.with(|w| w.get()) || HTTP_WRITE_ROLE.with(|w| w.get())
}

pub(crate) struct HttpWriteRoleGuard {
    previous: bool,
    previous_operation: String,
}

pub(crate) fn enter_http_write_role(operation: impl Into<String>) -> HttpWriteRoleGuard {
    let previous = HTTP_WRITE_ROLE.with(|w| {
        let previous = w.get();
        w.set(true);
        previous
    });
    let operation = operation.into();
    let previous_operation = WRITE_OPERATION.with(|slot| std::mem::replace(&mut *slot.borrow_mut(), operation));
    HttpWriteRoleGuard { previous, previous_operation }
}

impl Drop for HttpWriteRoleGuard {
    fn drop(&mut self) {
        HTTP_WRITE_ROLE.with(|w| w.set(self.previous));
        let previous = std::mem::take(&mut self.previous_operation);
        WRITE_OPERATION.with(|slot| *slot.borrow_mut() = previous);
    }
}

fn write_operation() -> String {
    WRITE_OPERATION.with(|slot| slot.borrow().clone())
}

#[cfg(test)]
pub(crate) fn test_write_operation() -> String {
    write_operation()
}

/// 写池排队超时时向上抛出的过载形状。API 边界把它映射为 503；
/// 与 SQLite 的 `sqlite-busy` 500 不同，后者仍由原幂等重放逻辑处理。
#[derive(Debug)]
pub(crate) struct WritePoolOverload {
    pub(crate) operation: String,
    pub(crate) waited_ms: u128,
}

impl std::fmt::Display for WritePoolOverload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "本地写队列繁忙，请按原单稍后重试[workbench-overload] op={} waited_ms={} fallback=0",
            self.operation, self.waited_ms)
    }
}

impl std::error::Error for WritePoolOverload {}

pub(crate) fn is_write_overload(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| cause.downcast_ref::<WritePoolOverload>().is_some())
}

pub(crate) fn health() -> serde_json::Value {
    serde_json::json!({
        "checkout_timeout_ms": POOL_CHECKOUT_TIMEOUT.as_millis() as u64,
        "write_overloads": POOL_WRITE_OVERLOADS.load(AtomicOrdering2::Relaxed),
        "write_fallbacks": 0u64,
        "read_fallbacks": POOL_FALLBACKS.load(AtomicOrdering2::Relaxed),
    })
}

// 池化初战生产事故实证（2026-12-13 凌晨）：r2d2 新建连接不走 connection()
// 的初始化路径，busy_timeout 默认 0——写者一遇竞争立即 SQLITE_BUSY 报错、
// 风暴式重试把读池连带打穿，32 次 locked 错误集中在启动后 3 分钟。
// 池连接必须自带与直连等价的初始化。外键是连接级设置，writefix2 的"进程内
// 一次"DDL 优化对它不适用。
fn init_connection(conn: &mut Connection) -> rusqlite::Result<()> {
    conn.busy_timeout(Duration::from_secs(5))?;
    // 内存化韧性（magpie 读盘风暴 27MB/s/4000IOPS 打满 J 盘队列的实证）：
    // mmap 让热页常驻内存绕开被污染的 OS 页缓存竞争；cache_size 负值=KiB。
    // synchronous=NORMAL 在 WAL 下无损坏风险（SQLite 官方保证），断电最多
    // 丢最后几个已提交事务——Litestream 生产配置同款，换取 fsync 次数减半。
    conn.execute_batch(
        "PRAGMA foreign_keys=ON;
         PRAGMA synchronous=NORMAL;
         PRAGMA temp_store=MEMORY;
         PRAGMA cache_size=-131072;
         PRAGMA mmap_size=1073741824;",
    )
}

// Propagate the HTTP budget through nested blocking handlers. Tokio does
// not copy thread-local values when a task moves to another blocking thread.
thread_local! {
    static REQUEST_DEADLINE: Cell<Option<std::time::Instant>> = const { Cell::new(None) };
}

pub(crate) fn with_deadline<T>(deadline: Option<std::time::Instant>, f: impl FnOnce() -> T) -> T {
    struct Restore(Option<std::time::Instant>);
    impl Drop for Restore {
        fn drop(&mut self) { REQUEST_DEADLINE.set(self.0); }
    }
    let _restore = Restore(REQUEST_DEADLINE.replace(deadline));
    f()
}

pub(crate) fn spawn_blocking<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> tokio::task::JoinHandle<T> {
    let deadline = REQUEST_DEADLINE.get();
    tokio::task::spawn_blocking(move || with_deadline(deadline, f))
}
const POOL_CHECKOUT_TIMEOUT: Duration = Duration::from_secs(30);

fn build_pool(db: &Path, size: u32, timeout: Duration) -> Result<Pool> {
    let manager = SqliteConnectionManager::file(db).with_init(init_connection);
    Pool::builder()
        .max_size(size)
        .idle_timeout(None)
        .max_lifetime(None)
        .connection_timeout(timeout)
        .build(manager)
        .with_context(|| format!("连接池初始化失败 {}", db.display()))
}

pub(crate) enum Conn {
    // Rust drops fields in declaration order: unregister before checking in.
    Pooled { _lease: Option<crate::tx_watchdog::Lease>, conn: Pooled },
    Direct(Connection),
}

impl Deref for Conn {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        match self {
            Conn::Pooled { conn, .. } => conn,
            Conn::Direct(c) => c,
        }
    }
}

impl DerefMut for Conn {
    fn deref_mut(&mut self) -> &mut Connection {
        match self {
            Conn::Pooled { conn, .. } => conn,
            Conn::Direct(c) => c,
        }
    }
}
// 从池取一条连接。写角色线程走写池（max 1），其余走读池（max 8）。
// 读池排队超时回退直连并记日志；写池超时显式返回过载，绝不回退直连。
// 2026-12-13 v4：checkout 排队耗时纳入慢日志遥测——stall 窗口内是谁在
// 排队、排多久，事后直接读 tx-slow.log 可证，不再靠猜。
fn checkout_pool(pool: &Pool, db: &Path, key: &Path, as_writer: bool,
    checkout_start: std::time::Instant) -> Result<Conn> {
    // Capture before waiting: the current holder may release the connection
    // before pool.get returns, clearing the live owner on Conn::drop.
    let waited_owner = if as_writer { crate::tx_watchdog::owner(key) } else { String::new() };
    let deadline = REQUEST_DEADLINE.get().filter(|_| as_writer);
    let timeout = deadline.map_or(pool.connection_timeout(), |end|
        end.saturating_duration_since(std::time::Instant::now()).min(pool.connection_timeout()));
    let pooled = pool.get_timeout(timeout);
    let checkout_ms = checkout_start.elapsed().as_millis();
    #[cfg(test)]
    if as_writer && checkout_ms >= 1000 {
        TEST_SLOW_WRITE_CHECKOUTS.fetch_add(1, AtomicOrdering2::Relaxed);
    }
    if checkout_ms >= 2000 {
        if as_writer {
            crate::tx_meter::record_slow(
                format!("pool.checkout.write op={} fallback=0 owner={}",
                    write_operation(), waited_owner), checkout_ms);
        } else {
            crate::tx_meter::record_slow("pool.checkout.read".to_owned(), checkout_ms);
        }
    }
    match pooled {
        Ok(_) if deadline.is_some_and(|end| std::time::Instant::now() >= end) => {
            // A blocking task can wake after the client already saw a timeout.
            // Never hand that expired request a writer, even if one is now idle.
            POOL_WRITE_OVERLOADS.fetch_add(1, AtomicOrdering2::Relaxed);
            Err(WritePoolOverload { operation: write_operation(), waited_ms: checkout_ms }.into())
        }
        Ok(conn) => {
            let lease = as_writer.then(|| crate::tx_watchdog::register(key, &conn, write_operation(), deadline));
            Ok(Conn::Pooled { _lease: lease, conn })
        }
        Err(err) if as_writer => {
            // 写池 max=1 是 SQLite 单写者的应用层边界。超时后再开直连写者会
            // 绕过此边界，和仍在执行的持连接事务争 SQLite 文件锁，形成二次风暴。
            let operation = write_operation();
            POOL_WRITE_OVERLOADS.fetch_add(1, AtomicOrdering2::Relaxed);
            crate::tx_meter::record_slow(
                format!("pool.write_overload op={} fallback=0", operation), checkout_ms);
            eprintln!("[pool] write overload op={} waited_ms={} fallback=0 db={} err={err:#}",
                operation, checkout_ms, db.display());
            Err(anyhow::Error::new(WritePoolOverload { operation, waited_ms: checkout_ms }))
        }
        Err(err) => {
            // 读池不承担单写者语义；保留既有直连回退，避免把只读路径误禁。
            POOL_FALLBACKS.fetch_add(1, AtomicOrdering2::Relaxed);
            eprintln!("[pool] read checkout fallback=direct {}：{err:#}", db.display());
            let mut c = Connection::open(db)?;
            init_connection(&mut c)?;
            Ok(Conn::Direct(c))
        }
    }
}

fn connect_with_role(db: &Path, as_writer: bool) -> Result<Conn> {
    // SQLite 的 `:memory:` 每个物理连接本应是独立数据库。把它放进按路径
    // 注册的全局池会让并行单测共享同一份内存状态，造成彼此污染；生产库
    // 使用文件路径，仍走下面的持久化双池。
    if db == Path::new(":memory:") {
        let mut c = Connection::open(db)?;
        init_connection(&mut c)?;
        return Ok(Conn::Direct(c));
    }
    // Before the first open Windows cannot canonicalize the new file. Resolve
    // its directory so the next checkout does not create a second writer pool.
    let key = db.canonicalize().unwrap_or_else(|_| {
        db.parent().and_then(|p| p.canonicalize().ok()).zip(db.file_name())
            .map(|(parent, name)| parent.join(name)).unwrap_or_else(|| db.to_path_buf())
    });
    let checkout_start = std::time::Instant::now();
    // Clone the selected r2d2 pool while holding the registry lock, then wait
    // for a connection after releasing it.  `Pool::get` may wait up to
    // connection_timeout; keeping the registry mutex during that wait would
    // serialize unrelated database registrations and turn one busy writer
    // into a process-wide connection bottleneck.
    let pool = {
        let mut reg = registry().lock().unwrap();
        let pools = match reg.entry(key.clone()) {
            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::hash_map::Entry::Vacant(e) => {
                // 读池 8（原 4）：PocketBase 的读池是 CPUx2，本机并发抓取代理+
                // 工作台 UI+遥测上报同时打读端点，4 条在慢盘窗口内必然耗尽。
                let read = build_pool(db, 8, POOL_CHECKOUT_TIMEOUT)?;
                let write = build_pool(db, 1, POOL_CHECKOUT_TIMEOUT)?;
                eprintln!("[pool] init {} read=8 write=1", key.display());
                e.insert(Pools { read, write })
            }
        };
        if as_writer {
            pools.write.clone()
        } else {
            pools.read.clone()
        }
    };
    checkout_pool(&pool, db, &key, as_writer, checkout_start)
}

pub(crate) fn connect(db: &Path) -> Result<Conn> {
    connect_with_role(db, write_role())
}

// Read-only preparation on a clock thread must not borrow the single write
// connection.  Callers still use the same Conn facade; only pool selection is
// forced to the read pool for the duration of this connection.
pub(crate) fn connect_read(db: &Path) -> Result<Conn> {
    connect_with_role(db, false)
}

// checkpoint 纪律（B 格）：每分钟 PASSIVE 推线；连续饥饿（重置不可得）超过
// 30 分钟升级 RESTART；WAL 超过 100MB 且持续饥饿 5 分钟以上才用 TRUNCATE 兜底。
// 注：用 wal_checkpoint 而非 wal_checkpoint2——后者在实测的 SQLite
// 构建中返回空行（2026-12-12 python 3.45.1 与本仓 bundled 实跑均空），
// 而 PASSIVE 本来就不等待，v2 的"非阻塞变体"区分对本用途无意义。
// wal_autocheckpoint 保持默认 1000 页——提交点被动 checkpoint 是免费推线力，
// 不照抄 Litestream 的 =0（那是复制场景专用，附录二格4更正）。
pub(crate) fn checkpoint_custodian(db: PathBuf, stop: Arc<std::sync::atomic::AtomicBool>) {
    use std::sync::atomic::Ordering;
    // wal_checkpoint 会写库/WAL，必须与所有写者共用唯一写连接，不能在读池里
    // 执行写操作或超时后另开直连。忙时 pool 返回过载，本线程记录后下分钟重试。
    enter_write_role();
    let mut starving_since: Option<std::time::Instant> = None;
    loop {
        std::thread::sleep(Duration::from_secs(60));
        if stop.load(Ordering::Acquire) {
            return;
        }
        let outcome = (|| -> Result<()> {
            let conn = connect(&db)?;
            let wal_path = wal_sidecar(&db);
            let wal_len = std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);
            let (busy, log_frames, ckpt_frames) = {
                let mut q = conn.prepare("PRAGMA wal_checkpoint(PASSIVE)")?;
                let row = q.query_row([], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
                })?;
                row
            };
            if busy == 0 && log_frames == ckpt_frames {
                if starving_since.is_some() {
                    eprintln!("[ckpt] 饥饿解除 wal={log_frames}");
                }
                starving_since = None;
            } else {
                let since = starving_since.get_or_insert_with(std::time::Instant::now);
                let starving_min = since.elapsed().as_secs() / 60;
                eprintln!(
                    "[ckpt] passive busy={busy} wal={log_frames} ckpt={ckpt_frames} 饥饿{starving_min}分钟 wal_bytes={wal_len}"
                );
                if wal_len > 100 * 1024 * 1024 && starving_min >= 5 {
                    let r3 = {
                        let mut q3 = conn.prepare("PRAGMA wal_checkpoint(TRUNCATE)")?;
                        q3.query_row([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(2)?)))
                    };
                    eprintln!("[ckpt] 兜底 TRUNCATE(>100MB) 结果 {r3:?}");
                    if matches!(r3, Ok((0, _))) {
                        starving_since = None;
                        return Ok(());
                    }
                }
                if starving_min >= 30 {
                    // RESTART 只多等重置尾巴。官方警告其阻塞写者；此处饥饿已持续
                    // 半小时，WAL 读放大代价高于一次可控的写者等待。
                    let r2 = {
                        let mut q2 = conn.prepare("PRAGMA wal_checkpoint(RESTART)")?;
                        q2.query_row([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(2)?)))
                    };
                    eprintln!("[ckpt] 升级 RESTART 结果 {r2:?}");
                    if matches!(r2, Ok((0, _))) {
                        starving_since = None;
                    }
                }
            }
            Ok(())
        })();
        if let Err(err) = outcome {
            eprintln!("[ckpt] custodian 异常：{err:#}");
        }
    }
}

fn wal_sidecar(db: &Path) -> PathBuf {
    let mut s = db.as_os_str().to_os_string();
    s.push("-wal");
    PathBuf::from(s)
}

#[cfg(test)]
pub(crate) fn test_slow_write_checkouts() -> u64 {
    TEST_SLOW_WRITE_CHECKOUTS.load(AtomicOrdering2::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_db(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ym-pool-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("ops.sqlite3");
        let c = Connection::open(&db).unwrap();
        c.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE probe(v INTEGER); INSERT INTO probe VALUES(1);").unwrap();
        db
    }

    #[test]
    fn write_timeout_is_overload_and_never_falls_back_to_direct_writer() {
        let db = scratch_db("write-overload");
        let pool = build_pool(&db, 1, Duration::from_millis(80)).unwrap();
        let held = pool.get().unwrap();
        let overloads = POOL_WRITE_OVERLOADS.load(AtomicOrdering2::Relaxed);
        let error = match checkout_pool(&pool, &db, &db, true, std::time::Instant::now()) {
            Ok(_) => panic!("已借出唯一写连接时必须过载，不能回退直连"),
            Err(error) => error,
        };
        assert!(is_write_overload(&error));
        assert!(error.to_string().contains("workbench-overload"));
        assert!(POOL_WRITE_OVERLOADS.load(AtomicOrdering2::Relaxed) >= overloads + 1);
        assert_eq!(health()["write_fallbacks"], 0);
        assert_eq!(pool.state().connections, 1, "过载不得偷偷新增物理写连接");
        drop(held);
        let recovered = checkout_pool(&pool, &db, &db, true, std::time::Instant::now()).unwrap();
        let value: i64 = recovered.query_row("SELECT v FROM probe", [], |r| r.get(0)).unwrap();
        assert_eq!(value, 1, "写者归还后同一池正常恢复");
        drop(recovered);
        drop(pool);
        let _ = std::fs::remove_dir_all(db.parent().unwrap());
    }

    #[test]
    fn first_open_and_late_nested_request_share_one_writer() {
        let dir = std::env::temp_dir().join(format!("ym-new-db-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("first.sqlite3");
        let _role = enter_http_write_role("holder");
        let held = connect(&db).unwrap();
        held.execute_batch("CREATE TABLE probe(v INTEGER)").unwrap();
        let key = db.canonicalize().unwrap();
        assert!(crate::tx_watchdog::owner(&key).starts_with("holder "));
        let runtime = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let expires = std::time::Instant::now() + Duration::from_millis(60);
        let result = with_deadline(Some(expires), || runtime.block_on(async {
            let db = key.clone();
            spawn_blocking(move || -> Result<()> {
                let _role = enter_http_write_role("nested request");
                assert_eq!(REQUEST_DEADLINE.get(), Some(expires));
                connect(&db)?.execute("INSERT INTO probe VALUES (1)", [])?;
                Ok(())
            }).await.unwrap()
        }));
        assert!(is_write_overload(&result.unwrap_err()));
        assert!(crate::tx_watchdog::owner(&key).starts_with("holder "));
        drop(held);
        assert_eq!(crate::tx_watchdog::owner(&key), "none");
        with_deadline(Some(std::time::Instant::now()), || assert!(connect(&db).is_err()));
        assert_eq!(REQUEST_DEADLINE.get(), None);
        let normal = connect(&db).unwrap();
        assert_eq!(normal.query_row("SELECT count(*) FROM probe", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        normal.execute("INSERT INTO probe VALUES (2)", []).unwrap();
        drop(normal);
        registry().lock().unwrap().remove(&key);
        let _ = std::fs::remove_file(db);
        let _ = std::fs::remove_dir(dir);
    }

    #[test]
    fn read_timeout_keeps_existing_direct_read_fallback() {
        let db = scratch_db("read-fallback");
        let pool = build_pool(&db, 1, Duration::from_millis(80)).unwrap();
        let held = pool.get().unwrap();
        let before = POOL_FALLBACKS.load(AtomicOrdering2::Relaxed);
        let conn = checkout_pool(&pool, &db, &db, false, std::time::Instant::now()).unwrap();
        assert!(matches!(conn, Conn::Direct(_)), "读池仍允许既有直连回退");
        assert!(POOL_FALLBACKS.load(AtomicOrdering2::Relaxed) >= before + 1);
        let value: i64 = conn.query_row("SELECT v FROM probe", [], |r| r.get(0)).unwrap();
        assert_eq!(value, 1);
        drop(conn);
        drop(held);
        drop(pool);
        let _ = std::fs::remove_dir_all(db.parent().unwrap());
    }

    #[test]
    fn nested_tokio_blocking_thread_requires_its_own_scoped_write_role() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2).enable_all().build().unwrap();
        let (lost, guarded) = runtime.block_on(async {
            tokio::task::spawn_blocking(|| {
                let _outer = enter_http_write_role("outer write request");
                assert!(write_role());
                let handle = tokio::runtime::Handle::current();
                handle.block_on(async {
                    let lost = tokio::task::spawn_blocking(|| write_role()).await.unwrap();
                    let guarded = tokio::task::spawn_blocking(|| {
                        let _inner = enter_http_write_role("nested handler");
                        (write_role(), write_operation())
                    }).await.unwrap();
                    (lost, guarded)
                })
            }).await.unwrap()
        });
        assert!(!lost, "Tokio blocking workers do not inherit thread-local HTTP_WRITE_ROLE");
        assert_eq!(guarded, (true, "nested handler".to_string()));
    }
}
