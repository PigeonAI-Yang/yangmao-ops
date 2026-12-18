// 2026-12-12 8774 根治批（item 273 方案 v2，站长批准动工）：连接池化层。
//
// 病灶（docs/issue.md）：原 connection() 每次调用新建物理连接，operations-clock
// 每秒一轮、一轮最多 11 个 tick、每 tick 第一行开新连接+BEGIN IMMEDIATE，健康
// 空闲期实测 215 次/分钟连接开闭。每次"最后连接关闭"触发 SQLite 全量
// checkpoint+删 WAL，而读者永远钉着导致 checkpoint 走不完，WAL 生灭轮回叠加
// 写锁 convoy 自激雪崩——health 都超时而锁文件空闲。
//
// 外部对照（附录二）：PocketBase 双池（读 CPUx2/写 1）、Rails 池默认 5、
// SQLite 官方 9.3 节 checkpoint starvation 药方=持久化连接+手动 checkpoint。
//
// 设计：双池按 db 路径注册——读池 4、写池 1。写池=1 即序列化机制（PocketBase
// 同型），取代被删除的 write_gate 全局信号量，消除"中间件持闸等连接/tick 持
// 连接等闸"的跨层死锁形状。排队上限 r2d2 connection_timeout=5s，故障显式化。
//
// 写角色路由：时钟线程经 enter_write_role() 标记 thread-local；HTTP 写请求由
// 中间件在 spawn_blocking 内短暂标记 enter_http_write_role()。两者都走写池，
// 读请求走独立读池，避免写请求在读池中旋转 busy_timeout 抽干读并发。
use anyhow::{Context, Result};
use r2d2_sqlite::SqliteConnectionManager;
use rusqlite::Connection;
use std::cell::Cell;
use std::collections::HashMap;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering as AtomicOrdering2;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

// 真实物理连接打开次数之外的对照观测：池化后 checkout 成功不应伴随物理开闭。
// POOL_FALLBACKS 统计回退直连次数，正常生产应为 0。
pub(crate) static POOL_FALLBACKS: AtomicU64 = AtomicU64::new(0);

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
    static HTTP_WRITE_ROLE: Cell<bool> = const { Cell::new(false) };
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
}

pub(crate) fn enter_http_write_role() -> HttpWriteRoleGuard {
    let previous = HTTP_WRITE_ROLE.with(|w| {
        let previous = w.get();
        w.set(true);
        previous
    });
    HttpWriteRoleGuard { previous }
}

impl Drop for HttpWriteRoleGuard {
    fn drop(&mut self) {
        HTTP_WRITE_ROLE.with(|w| w.set(self.previous));
    }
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

// 写泳道借出打点（2026-12-13 看门狗第三目）：写池 max=1，连接被借出的
// 时长即时钟写事务的最长可能持窗。借出超龄=时钟写卡死的确证——比等待
// 事务计量更快，也覆盖无计量的 autocommit 写。写池=1 序列化借出，同一
// 时刻至多一个借用者，覆盖写不构成代际错乱；借出归还在 Drop 处清零。
static WRITE_LANE_SINCE: Mutex<Option<std::time::Instant>> = Mutex::new(None);

pub(crate) fn write_lane_checkout_age_ms() -> Option<u128> {
    WRITE_LANE_SINCE
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|since| since.elapsed().as_millis()))
}

fn write_lane_mark() {
    if let Ok(mut g) = WRITE_LANE_SINCE.lock() {
        *g = Some(std::time::Instant::now());
    }
}

fn write_lane_clear() {
    if let Ok(mut g) = WRITE_LANE_SINCE.lock() {
        *g = None;
    }
}

fn build_pool(db: &Path, size: u32) -> Result<Pool> {
    // 池连接创建即注册 interrupt 句柄（看门狗死刑执行名单）。对空闲连接
    // interrupt 是 no-op，注册零行为代价；句柄由看门狗侧 Arc 持有，
    // 连接销毁后调用空转无害。
    let db_owned = db.to_path_buf();
    let init = move |conn: &mut Connection| {
        init_connection(conn)?;
        crate::tx_watchdog::register(&db_owned, conn);
        Ok(())
    };
    let manager = SqliteConnectionManager::file(db).with_init(init);
    Pool::builder()
        .max_size(size)
        // 连接永生是 checkpoint starvation 药方的承重墙：空闲回收会把
        // "最后连接关闭删 WAL"事件重新放出来，绝不设置 idle_timeout/max_lifetime。
        // 排队上限 30 秒（2026-12-13 生产事故实证）：风暴窗口内查询被慢盘拖到
        // 数秒时，5 秒超时会批量触发回退直连、重新制造"每次调用新建物理连接"
        // 的原始病灶。30 秒宁可让请求排队，也不放大风暴。
        .connection_timeout(Duration::from_secs(30))
        .build(manager)
        .with_context(|| format!("连接池初始化失败 {}", db.display()))
}

// 池化连接门脸：对调用方保持与 rusqlite::Connection 相同的使用形状，
// Deref 直通，154 个调用点零改动。
// 第二个载荷（bool）=是否写泳道借出：写泳道借出在看门狗有超龄打点义务，
// Drop 时清零，归还先于打点消失，借出超龄语义=卡死而非慢。
pub(crate) enum Conn {
    Pooled(Pooled, bool),
    Direct(Connection, bool),
}

impl Deref for Conn {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        match self {
            Conn::Pooled(p, _) => p,
            Conn::Direct(c, _) => c,
        }
    }
}

impl DerefMut for Conn {
    fn deref_mut(&mut self) -> &mut Connection {
        match self {
            Conn::Pooled(p, _) => p,
            Conn::Direct(c, _) => c,
        }
    }
}

impl Drop for Conn {
    fn drop(&mut self) {
        let write_lane = match self {
            Conn::Pooled(_, w) => *w,
            Conn::Direct(_, w) => *w,
        };
        if write_lane {
            write_lane_clear();
        }
    }
}

// 从池取一条连接。写角色线程走写池（max 1），其余走读池（max 8）。
// 取池失败（排队 30 秒超时等）回退直连并记日志——行为退化为池化前的
// 新建连接，不因池化本身引入新故障域。
// 2026-12-13 v4：checkout 排队耗时纳入慢日志遥测——stall 窗口内是谁在
// 排队、排多久，事后直接读 tx-slow.log 可证，不再靠猜。
fn connect_with_role(db: &Path, as_writer: bool) -> Result<Conn> {
    // SQLite 的 `:memory:` 每个物理连接本应是独立数据库。把它放进按路径
    // 注册的全局池会让并行单测共享同一份内存状态，造成彼此污染；生产库
    // 使用文件路径，仍走下面的持久化双池。
    if db == Path::new(":memory:") {
        let mut c = Connection::open(db)?;
        init_connection(&mut c)?;
        crate::tx_watchdog::register(db, &c);
        return Ok(Conn::Direct(c, as_writer));
    }
    let key = db.canonicalize().unwrap_or_else(|_| db.to_path_buf());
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
                let read = build_pool(db, 8)?;
                let write = build_pool(db, 1)?;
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
    let pooled = pool.get();
    let checkout_ms = checkout_start.elapsed().as_millis();
    if checkout_ms >= 2000 {
        let lane = if as_writer { "write" } else { "read" };
        crate::tx_meter::record_slow(format!("pool.checkout.{lane}"), checkout_ms);
    }
    match pooled {
        Ok(p) => {
            if as_writer {
                write_lane_mark();
            }
            Ok(Conn::Pooled(p, as_writer))
        }
        Err(err) => {
            POOL_FALLBACKS.fetch_add(1, AtomicOrdering2::Relaxed);
            eprintln!("[pool] checkout 失败回退直连 {}：{err:#}", db.display());
            let mut c = Connection::open(db)?;
            init_connection(&mut c)?;
            crate::tx_watchdog::register(&key, &c);
            if as_writer {
                write_lane_mark();
            }
            Ok(Conn::Direct(c, as_writer))
        }
    }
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
