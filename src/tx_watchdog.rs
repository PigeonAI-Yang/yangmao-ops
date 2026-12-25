//! Watch the borrowed write connection, not all connections ever opened.
//! A request timed out in the pool must not interrupt another request's work.
use rusqlite::{Connection, InterruptHandle};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub(crate) fn deadline() -> Duration {
    Duration::from_millis(std::env::var("YMA_TX_DEADLINE_MS")
        .ok().and_then(|s| s.parse().ok()).filter(|ms| *ms >= 500).unwrap_or(20_000))
}

struct Writer {
    since: Instant,
    operation: String,
    handle: InterruptHandle,
    request_deadline: Option<Instant>,
    last_interrupt: Option<Instant>,
}

fn writers() -> &'static Mutex<HashMap<PathBuf, Writer>> {
    static WRITERS: OnceLock<Mutex<HashMap<PathBuf, Writer>>> = OnceLock::new();
    WRITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

// The pool allows one writer per database. Drop the registration before
// returning the connection to prevent a late interrupt on its next borrower.
pub(crate) struct Lease(PathBuf);

impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut active) = writers().lock() {
            active.remove(&self.0);
        }
    }
}

pub(crate) fn register(key: &Path, conn: &Connection, operation: String, request_deadline: Option<Instant>) -> Lease {
    let writer = Writer {
        since: Instant::now(), operation, handle: conn.get_interrupt_handle(),
        request_deadline, last_interrupt: None,
    };
    writers().lock().unwrap().insert(key.to_owned(), writer);
    Lease(key.to_owned())
}

pub(crate) fn owner(key: &Path) -> String {
    writers().lock().ok().and_then(|active| active.get(key)
        .map(|w| format!("{} age_ms={}", w.operation, w.since.elapsed().as_millis())))
        .unwrap_or_else(|| "none".into())
}

fn interrupt_overdue(key: &Path, limit: Duration) -> Option<(String, Duration)> {
    let mut active = writers().lock().ok()?;
    let w = active.get_mut(key)?;
    let elapsed = w.since.elapsed();
    if elapsed < limit && w.request_deadline.is_none_or(|end| Instant::now() < end) {
        return None;
    }
    if w.last_interrupt.is_some_and(|at| at.elapsed() < Duration::from_secs(5)) {
        return None;
    }
    w.handle.interrupt();
    w.last_interrupt = Some(Instant::now());
    Some((w.operation.clone(), elapsed))
}

pub(crate) fn spawn(db: PathBuf, stop: Arc<AtomicBool>) {
    let key = db.canonicalize().unwrap_or(db);
    let _ = std::thread::Builder::new()
        .name("tx-watchdog".into())
        .spawn(move || {
            let limit = deadline();
            while !stop.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_secs(1));
                if stop.load(Ordering::Acquire) { break; }
                if let Some((operation, elapsed)) = interrupt_overdue(&key, limit) {
                    let msg = format!("watchdog.interrupt op={operation} deadline_ms={}", limit.as_millis());
                    crate::tx_meter::record_slow(msg.clone(), elapsed.as_millis());
                    eprintln!("[tx-watchdog] {msg} held_ms={}", elapsed.as_millis());
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watchdog_only_interrupts_overdue_borrower() {
        let db = Connection::open_in_memory().unwrap();
        let key = Path::new("isolated-watchdog-test");
        let lease = register(key, &db, "slow".into(), None);
        let reader = Connection::open_in_memory().unwrap();
        let sql = "WITH RECURSIVE t(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM t WHERE x<1000) SELECT x FROM t";
        let mut read_stmt = reader.prepare(sql).unwrap();
        let mut read = read_stmt.query([]).unwrap();
        let mut write_stmt = db.prepare(sql).unwrap();
        let mut slow = write_stmt.query([]).unwrap();
        assert!(read.next().unwrap().is_some());
        assert!(slow.next().unwrap().is_some());
        assert!(interrupt_overdue(key, Duration::from_secs(30)).is_none());
        assert!(interrupt_overdue(Path::new("other-db"), Duration::ZERO).is_none());
        assert_eq!(interrupt_overdue(key, Duration::ZERO).unwrap().0, "slow");
        assert_eq!(slow.next().unwrap_err().sqlite_error_code(), Some(rusqlite::ErrorCode::OperationInterrupted));
        assert_eq!(read.next().unwrap().unwrap().get::<_, i64>(0).unwrap(), 2);
        assert!(interrupt_overdue(key, Duration::ZERO).is_none());
        drop(lease);
        assert!(interrupt_overdue(key, Duration::ZERO).is_none());
        let _next = register(key, &db, "new".into(), None);
        assert!(interrupt_overdue(key, Duration::from_secs(30)).is_none());
        assert_eq!(db.query_row("SELECT 1", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }
}
