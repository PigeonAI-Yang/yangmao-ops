//! 写锁持窗遥测（2026-12-12 写端死锁根治批第二回合）。
//!
//! 12-12 上午 8774 第三次写端死亡：进程静默（CPU 零增量）、SQLite 文件锁
//! 空闲、死锁纯在应用层——但凶手事务身份随进程死亡丢失，只能靠重启盲治。
//! 本模块给事务一个轻量「持窗计时」能力：进入事务记名+记时，提交或回滚时
//! 登记耗时，超过阈值的持窗落进慢日志文件（J 盘独立小文件，不占 SQLite）。
//! 死锁复发时排查者直接读日志和快照端点，不再靠猜。
//!
//! 纪律：探针本身零锁竞争——慢日志 append 用 spawn_blocking 之外是不行的
//! （持锁现场正是在事务内），所以落盘用 try_send 进有界 channel，由独立
//! 线程写文件；channel 满了就丢，宁可丢日志不可加重现场。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

static SEQ: AtomicU64 = AtomicU64::new(1);

struct SlowRecord {
    name: String,
    held_ms: u128,
    committed: bool,
    at: String,
}

/// 直接登记一条慢记录（供 HTTP 写闸门、池 checkout 等非 TxMeter 场景的
/// 持窗落账）。`committed` 参数仅沿用慢日志列形状，恒 true。
pub(crate) fn record_slow(name: String, held_ms: u128) {
    let rec = SlowRecord {
        name,
        held_ms,
        committed: true,
        at: chrono::Utc::now().to_rfc3339(),
    };
    let _ = sender().send(rec);
}

// ============ HTTP 写闸门状态（诊断端点消费） ============
// 状态原子量放这里而非 main.rs：active_snapshot() 要合并闸门状态，
// 而 main.rs 的 handler 已经能调 tx_meter，反向依赖不存在。

/// 正在等闸门许可的写请求数。
pub(crate) static GATE_WAITING: AtomicU64 = AtomicU64::new(0);
/// 闸门持有者描述（路径+方法），None=空闲。
static GATE_HOLDER: OnceLock<Mutex<Option<(String, Instant)>>> = OnceLock::new();

fn gate_holder() -> &'static Mutex<Option<(String, Instant)>> {
    GATE_HOLDER.get_or_init(|| Mutex::new(None))
}

pub(crate) fn gate_take(what: String) {
    if let Ok(mut g) = gate_holder().lock() {
        *g = Some((what, Instant::now()));
    }
}

pub(crate) fn gate_release() {
    if let Ok(mut g) = gate_holder().lock() {
        *g = None;
    }
}

pub(crate) fn gate_held_ms() -> Option<u128> {
    gate_holder()
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|(_, since)| since.elapsed().as_millis()))
}

// 看门狗第二目：在册计量事务中最老者的已持毫秒。无在册事务返回 None。
pub(crate) fn oldest_active_age_ms() -> Option<u128> {
    active()
        .lock()
        .ok()
        .and_then(|map| map.values().map(|(_, since, _)| since.elapsed().as_millis()).max())
}

fn sender() -> &'static std::sync::mpsc::Sender<SlowRecord> {
    static TX: OnceLock<std::sync::mpsc::Sender<SlowRecord>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<SlowRecord>();
        std::thread::Builder::new()
            .name("tx-meter-writer".into())
            .spawn(move || {
                // Tests must never append to the production evidence file by
                // default. Explicit YMA_TX_SLOW_LOG still selects a test path.
                #[cfg(test)]
                let default_path = std::env::temp_dir().join(
                    format!("yangmao-tx-test-{}.log", std::process::id())
                );
                #[cfg(not(test))]
                let default_path = std::path::PathBuf::from(
                    "J:/PigeonYang/yangmao-ops/state/runtime/tx-slow.log"
                );
                let path: std::path::PathBuf = std::env::var("YMA_TX_SLOW_LOG")
                    .map(std::path::PathBuf::from)
                    .unwrap_or(default_path);
                while let Ok(rec) = rx.recv() {
                    let line = format!(
                        "{} {} held={}ms committed={}\n",
                        rec.at, rec.name, rec.held_ms, rec.committed
                    );
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = f.write_all(line.as_bytes());
        }
                }
            })
            .ok();
        tx
    })
}

/// 当前仍在持窗的事务快照（供诊断端点与排查用）。只记名字/进入时刻/已持毫秒，
/// 不记敏感数据。容量有界：超过 64 个并发持窗属于不可能的故障面。
static ACTIVE: OnceLock<Mutex<std::collections::BTreeMap<u64, (String, Instant, String)>>> = OnceLock::new();

fn active() -> &'static Mutex<std::collections::BTreeMap<u64, (String, Instant, String)>> {
    ACTIVE.get_or_init(|| Mutex::new(std::collections::BTreeMap::new()))
}

const SLOW_MS: u128 = 2000;

/// 事务持窗计量器。`drop` 时若未显式 commit/rollback 登记，按回滚计。
/// 用法：`let _m = TxMeter::enter("x_list_shadow.finish");` 紧跟在事务创建后。
pub(crate) struct TxMeter {
    seq: u64,
    name: String,
    since: Instant,
    done: bool,
}

impl TxMeter {
    pub(crate) fn enter(name: &'static str) -> Self {
        Self::enter_owned(name.to_string())
    }

    /// 动态事务名版本（HTTP 写路径等命名随请求变化的场景）。
    pub(crate) fn enter_owned(name: String) -> Self {
        let _ = sender(); // 确保写线程就绪
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut map) = active().lock() {
            if map.len() < 64 {
                map.insert(seq, (name.clone(), Instant::now(), chrono::Utc::now().to_rfc3339()));
            }
        }
        TxMeter { seq, name, since: Instant::now(), done: false }
    }

    pub(crate) fn committed(mut self) {
        self.finish(true);
    }

    fn finish(&mut self, committed: bool) {
        if self.done {
            return;
        }
        self.done = true;
        if let Ok(mut map) = active().lock() {
            map.remove(&self.seq);
        }
        let held_ms = self.since.elapsed().as_millis();
        if held_ms >= SLOW_MS {
            let rec = SlowRecord {
                name: self.name.clone(),
                held_ms,
                committed,
                at: chrono::Utc::now().to_rfc3339(),
            };
            let _ = sender().send(rec);
        }
    }
}

impl Drop for TxMeter {
    fn drop(&mut self) {
        self.finish(false);
    }
}

/// 诊断端点数据：当前在持事务清单（名字+已持毫秒+进入时刻）。
pub(crate) fn active_snapshot() -> serde_json::Value {
    let mut out = Vec::new();
    if let Ok(map) = active().lock() {
        for (_seq, (name, since, at)) in map.iter() {
            out.push(serde_json::json!({
                "name": name,
                "held_ms": since.elapsed().as_millis(),
                "entered_at": at,
            }));
        }
    }
    // 数组尾部追加 HTTP 写闸门状态伪条目：消费方按 kind 字段分辨，
    // 端点数组形状不变，老消费者读到的是一条额外行而非结构破坏。
    out.push(serde_json::json!({
        "kind": "write_gate",
        "waiting": GATE_WAITING.load(Ordering::Relaxed),
        "held_ms": gate_held_ms(),
    }));
    serde_json::Value::Array(out)
}
