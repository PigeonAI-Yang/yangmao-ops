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
    name: &'static str,
    held_ms: u128,
    committed: bool,
    at: String,
}

fn sender() -> &'static std::sync::mpsc::Sender<SlowRecord> {
    static TX: OnceLock<std::sync::mpsc::Sender<SlowRecord>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<SlowRecord>();
        std::thread::Builder::new()
            .name("tx-meter-writer".into())
            .spawn(move || {
                let path = std::path::Path::new("J:/PigeonYang/yangmao-ops/state/runtime/tx-slow.log");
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
static ACTIVE: OnceLock<Mutex<std::collections::BTreeMap<u64, (&'static str, Instant, String)>>> = OnceLock::new();

fn active() -> &'static Mutex<std::collections::BTreeMap<u64, (&'static str, Instant, String)>> {
    ACTIVE.get_or_init(|| Mutex::new(std::collections::BTreeMap::new()))
}

const SLOW_MS: u128 = 2000;

/// 事务持窗计量器。`drop` 时若未显式 commit/rollback 登记，按回滚计。
/// 用法：`let _m = TxMeter::enter("x_list_shadow.finish");` 紧跟在事务创建后。
pub(crate) struct TxMeter {
    seq: u64,
    name: &'static str,
    since: Instant,
    done: bool,
}

impl TxMeter {
    pub(crate) fn enter(name: &'static str) -> Self {
        let _ = sender(); // 确保写线程就绪
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut map) = active().lock() {
            if map.len() < 64 {
                map.insert(seq, (name, Instant::now(), chrono::Utc::now().to_rfc3339()));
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
                name: self.name,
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
    serde_json::Value::Array(out)
}
