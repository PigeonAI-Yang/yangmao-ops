//! 写事务死亡线看门狗（2026-12-13 item 273 方向 A，CEO 验收口径 msg_2994d0504375）。
//!
//! 病灶与定性：12-13 全天三次复发同一形态——单个写事务在 SQLite 锁内卡死
//! （不提交不回滚不报错），写闸门持有 8 分钟以上隐形（tx-slow.log 只记完成
//! 的持窗，在飞事务是遥测盲区），排队写者 gate_wait 连环顶格。进程级杀是
//! 唯一的旧解法，代价是全站重启。
//!
//! 机制：SQLite 的 sqlite3_interrupt 跨线程调用安全，命中正在运行的语句即
//! SQLITE_INTERRUPT 错误返回——写语句在显式事务内被中断时整事务自动回滚
//! （SQLite 官方语义），写锁立即释放，闸门随之释放；对空闲连接调用是 no-op，
//! 对纯读连接最坏是这一次读报错（风暴窗口内读本来就在超时），没有状态污染。
//! 这意味着看门狗不需要精确指认凶手连接——触发时把该库全部已注册连接的
//! interrupt 轮一遍，凶手必然在其中，旁观者零成本或可接受成本。
//!
//! 触发织密三目（任一目成立即 interrupt 一轮，落 tx-slow.log 一行）：
//! 一、HTTP 写闸门持窗超龄——覆盖全部 HTTP 写端点（含无计量事务路径）；
//! 二、TxMeter 在册事务超龄——覆盖时钟线程的计量写路径；
//! 三、写泳道连接借出超龄——写池 max=1，借出超龄即时钟写卡死的确证，
//!     覆盖无计量的事务外写（autocommit 语句在锁内旋转同样持有泳道）。
//!
//! 幂等语义：中断不是静默成功——被斩的写请求拿到 500 明确失败，调用方
//! 按既有幂等形状重试或按终态失败结案；retry 循环（busy 族）不会因
//! SQLITE_INTERRUPT 重放（哨兵不匹配），避免风暴放大。

use rusqlite::InterruptHandle;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

// 死亡线默认值：CEO 验收口径 20 秒。测试实例用 YMA_TX_DEADLINE_MS 压低。
fn deadline_ms() -> u64 {
    std::env::var("YMA_TX_DEADLINE_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|ms| *ms >= 500)
        .unwrap_or(20_000)
}

// 同库已注册连接的 interrupt 句柄。按 db 归桶；每库容量封顶 96 个防
// 直连回退风暴下注册表无界膨胀（淘汰最旧的——旧句柄多半属于已销毁
// 的连接，interrupt 空转无害，但内存要有界）。
fn registry() -> &'static Mutex<HashMap<PathBuf, VecDeque<Arc<InterruptHandle>>>> {
    static REG: OnceLock<Mutex<HashMap<PathBuf, VecDeque<Arc<InterruptHandle>>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

fn db_key(db: &Path) -> PathBuf {
    db.canonicalize().unwrap_or_else(|_| db.to_path_buf())
}

pub(crate) fn register(db: &Path, conn: &rusqlite::Connection) {
    let handle = Arc::new(conn.get_interrupt_handle());
    if let Ok(mut reg) = registry().lock() {
        let bucket = reg.entry(db_key(db)).or_default();
        bucket.push_back(handle);
        while bucket.len() > 96 {
            bucket.pop_front();
        }
    }
}

// 对库内全部已注册连接发 interrupt。返回触达的句柄数（含无害空转的）。
pub(crate) fn interrupt_all_pub(db: &Path) -> usize {
    let key = db_key(db);
    let handles: Vec<Arc<InterruptHandle>> = match registry().lock() {
        Ok(reg) => reg.get(&key).map(|b| b.iter().cloned().collect()).unwrap_or_default(),
        Err(_) => return 0,
    };
    let count = handles.len();
    for h in &handles {
        h.interrupt();
    }
    count
}

// 触发后短暂冷却：一轮 interrupt 已经发出，冷却期内不重复轰炸——凶手
// 的 SQLITE_INTERRUPT 传播通常毫秒级，5 秒内还在卡说明 interrupt 没有
// 命中（凶手在 IO 层而非 SQLite 调度层），再发也无意义，落一条日志
// 让人来查即可。
const COOLDOWN: Duration = Duration::from_secs(5);

// 看门狗主循环：每秒扫描三目。db 参数即本服务的主库——v4 架构全库唯一。
pub(crate) fn spawn(db: PathBuf, stop: Arc<AtomicBool>) {
    let _ = std::thread::Builder::new()
        .name("tx-watchdog".into())
        .spawn(move || {
            let mut last_fire: Option<Instant> = None;
            loop {
                std::thread::sleep(Duration::from_secs(1));
                if stop.load(Ordering::Acquire) {
                    return;
                }
                let limit = Duration::from_millis(deadline_ms());
                let mut causes: Vec<String> = Vec::new();
                if let Some(held) = crate::tx_meter::gate_held_ms() {
                    if held >= limit.as_millis() {
                        causes.push(format!("gate_held={held}ms"));
                    }
                }
                if let Some(age) = crate::tx_meter::oldest_active_age_ms() {
                    if age >= limit.as_millis() {
                        causes.push(format!("tx_active={age}ms"));
                    }
                }
                if let Some(age) = crate::pool::write_lane_checkout_age_ms() {
                    if age >= limit.as_millis() {
                        causes.push(format!("write_lane={age}ms"));
                    }
                }
                if causes.is_empty() {
                    continue;
                }
                let cooling = last_fire.is_some_and(|t| t.elapsed() < COOLDOWN);
                if cooling {
                    continue;
                }
                last_fire = Some(Instant::now());
                let reached = interrupt_all_pub(&db_key(&db));
                crate::tx_meter::record_slow(
                    format!(
                        "watchdog.interrupt {} connections={} deadline_ms={}",
                        causes.join("+"),
                        reached,
                        deadline_ms()
                    ),
                    limit.as_millis(),
                );
                eprintln!(
                    "[tx-watchdog] interrupt 全库 connections={} 原因={} 死亡线={}ms",
                    reached,
                    causes.join("+"),
                    deadline_ms()
                );
            }
        });
}
