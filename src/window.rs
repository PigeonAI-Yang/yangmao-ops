use chrono::{DateTime, Duration, FixedOffset};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

type Stamp = DateTime<FixedOffset>;

fn stamp(v: &Value) -> Option<Stamp> {
    DateTime::parse_from_rfc3339(v.as_str()?).ok()
}

fn post<'a>(v: &'a Value) -> Option<(&'a str, Stamp)> {
    let id = v["status_id"].as_str()?;
    let author = v["author"].as_str()?;
    let url = v["url"].as_str()?;
    let path = url.strip_prefix("https://x.com/")?;
    let (url_author, url_id) = path.split_once("/status/")?;
    if id != url_id
        || author != url_author
        || id.is_empty()
        || !id.bytes().all(|b| b.is_ascii_digit())
        || !(1..=15).contains(&author.len())
        || !author
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || !(v["text"].as_str().is_some_and(|s| !s.is_empty())
            || v["images"].as_array().is_some_and(|s| !s.is_empty())
            || v["timeline_kind"].as_str().is_some_and(|s| !s.is_empty()))
    {
        return None;
    }
    Some((id, stamp(&v["posted_at_raw"])?))
}

fn tail(
    proof: &Value,
    cut: Stamp,
    records: &BTreeMap<&str, (&Value, Stamp)>,
    batches: &[Value],
) -> Option<()> {
    if proof["complete"] != true || proof["timeline_gap"] != false || stamp(&proof["until"])? != cut
    {
        return None;
    }
    let witnesses = proof["older_tail"].as_array()?;
    // 2026-12-21 判停合同（与扩展 OLD_REGION_CONFIRMATIONS 同步）：旧区第 1 条
    // 有效 original 原帖即认，不再凑条数/跨批；保留 original、时间有效且 <=cut、
    // 不重复、属于所报批次、时间不增（多条见证时）与 complete/timeline_gap 判据。
    if witnesses.is_empty() {
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut previous = None;
    for item in witnesses {
        let batch = usize::try_from(item["batch"].as_u64()?).ok()?;
        let id = item["status_id"].as_str()?;
        if !ids.insert(id) || !batches.get(batch)?.as_array()?.iter().any(|v| v == id) {
            return None;
        }
        let (record, time) = records.get(id)?;
        if record["timeline_kind"] != "original"
            || *time > cut
            || previous.is_some_and(|p| p < *time)
        {
            return None;
        }
        previous = Some(*time);
    }
    Some(())
}

pub fn inspect_x(
    raw: &Value,
    day: &str,
    cut: &str,
    list: &str,
) -> Option<(BTreeSet<String>, bool)> {
    let (ids, covered_from)=inspect_x_window(raw,day,cut,list)?;
    Some((ids,covered_from.is_some()))
}

pub(crate) fn inspect_x_window(
    raw: &Value, day: &str, cut: &str, list: &str,
) -> Option<(BTreeSet<String>, Option<DateTime<chrono::FixedOffset>>)> {
    let window = &raw["morning"];
    let end = DateTime::parse_from_rfc3339(cut).ok()?;
    let start = stamp(&window["daily_start"])?;
    let url = format!("https://x.com/i/lists/{list}");
    if window["date"] != day
        || stamp(&window["end"])? != end
        || raw["list_url"] != url
        || end - start != Duration::hours(24)
    {
        return None;
    }
    let posts = raw["posts"].as_array()?;
    if raw["count"].as_u64()? != posts.len() as u64 {
        return None;
    }
    let records: BTreeMap<_, _> = posts
        .iter()
        .filter_map(|p| post(p).map(|(id, ts)| (id, (p, ts))))
        .collect();
    let ids = records
        .iter()
        .filter(|(_, (_, ts))| *ts > start && *ts <= end)
        .map(|(id, _)| id.to_string())
        .collect();
    let proven = (|| {
        let boundary = &raw["boundary"];
        let from = stamp(&window["start"])?;
        if from > start
            || stamp(&boundary["until"])? != from
            || stamp(&raw["collected_at"])? < end
            || raw["success"] != true
        {
            return None;
        }
        let batches = boundary["batches"].as_array()?;
        // 空窗口（seenInWindow=false 但有同样有效的旧区见证）是合法的
        // 空窗完成，按同一 tail() 合同认可为覆盖到窗口起点。
        let covered = matches!(
            boundary["stop_reason"].as_str(),
            Some("boundary_reached" | "empty_window")
        );
        if raw["final_url"] == url
            && covered
            && tail(boundary, from, &records, batches).is_some()
        {
            return Some(from);
        }
        let daily = &raw["daily_boundary"];
        let through = usize::try_from(daily["through_batch"].as_u64()?).ok()?;
        if boundary["timeline_url_verified"] == true {
            tail(daily, start, &records, batches.get(..=through)?)?;
            return Some(start);
        }
        None
    })();
    Some((ids, proven))
}

#[cfg(test)]
mod stop_contract_tests {
    use super::*;
    use serde_json::json;

    const DAY: &str = "2026-12-21";
    const LIST: &str = "2082851520417255750";
    const CUT: &str = "2026-12-21T03:30:00+08:00";
    const START: &str = "2026-12-20T03:30:00+08:00";
    const AUTHOR: &str = "ymtuanlive";

    fn witness(i: usize) -> Value {
        let id = format!("91000000000000000{i}");
        json!({"status_id": id, "author": AUTHOR,
            "url": format!("https://x.com/{AUTHOR}/status/{id}"),
            "text": format!("boundary witness {i}"),
            "timeline_kind": "original",
            // 2026-12-19 20:30/19:30/18:30 (+08:00)，均早于窗口起点 START，时间单调不增。
            "posted_at_raw": format!("2026-12-19T{:02}:30:00+08:00", 20 - i)})
    }

    fn window_post() -> Value {
        json!({"status_id": "9200000000000000077", "author": AUTHOR,
            "url": format!("https://x.com/{AUTHOR}/status/9200000000000000077"),
            "text": "window post", "timeline_kind": "original",
            "posted_at_raw": "2026-12-20T12:00:00+08:00"})
    }

    fn capture(
        stop_reason: &str,
        complete: bool,
        older_tail: Value,
        batches: Value,
        posts: Vec<Value>,
    ) -> Value {
        let url = format!("https://x.com/i/lists/{LIST}");
        json!({
            "list_url": url, "final_url": url, "account": "@ymtuanlive",
            "success": true, "count": posts.len(),
            "collected_at": "2026-12-21T08:00:00+08:00",
            "morning": {"date": DAY, "start": START, "daily_start": START, "end": CUT},
            "boundary": {"until": START, "stop_reason": stop_reason,
                "complete": complete, "timeline_gap": false, "timeline_url_verified": true,
                "network_stop_evidence": null, "batches": batches, "older_tail": older_tail},
            "posts": posts
        })
    }

    #[test]
    fn single_old_witness_completes_boundary() {
        let raw = capture(
            "boundary_reached",
            true,
            json!([{"batch": 0, "status_id": "910000000000000000"}]),
            json!([["9200000000000000077", "910000000000000000"]]),
            vec![window_post(), witness(0)],
        );
        let (ids, covered) = inspect_x_window(&raw, DAY, CUT, LIST).unwrap();
        assert_eq!(covered, Some(DateTime::parse_from_rfc3339(START).unwrap()));
        assert_eq!(ids.len(), 1, "窗口内原帖应计入窗口覆盖");
    }

    #[test]
    fn empty_older_tail_is_not_enough() {
        let raw = capture(
            "boundary_reached",
            true,
            json!([]),
            json!([["9200000000000000077"]]),
            vec![window_post()],
        );
        let (_, covered) = inspect_x_window(&raw, DAY, CUT, LIST).unwrap();
        assert_eq!(covered, None, "没有任何旧区见证不得认作完整边界");
    }

    #[test]
    fn non_original_and_after_cut_witnesses_are_rejected() {
        let mut context_witness = witness(0);
        context_witness["timeline_kind"] = json!("context");
        let raw_ctx = capture(
            "boundary_reached", true,
            json!([{"batch": 0, "status_id": "910000000000000000"}]),
            json!([["910000000000000000"]]),
            vec![context_witness],
        );
        let (_, covered_ctx) = inspect_x_window(&raw_ctx, DAY, CUT, LIST).unwrap();
        assert_eq!(covered_ctx, None, "context 行不得作旧区见证");

        let mut late_witness = witness(0);
        late_witness["posted_at_raw"] = json!("2026-12-20T12:00:00+08:00");
        let raw_late = capture(
            "boundary_reached", true,
            json!([{"batch": 0, "status_id": "910000000000000000"}]),
            json!([["910000000000000000"]]),
            vec![late_witness],
        );
        let (_, covered_late) = inspect_x_window(&raw_late, DAY, CUT, LIST).unwrap();
        assert_eq!(covered_late, None, "晚于 cut 的见证不得认作旧区");
    }

    #[test]
    fn duplicate_or_increasing_witnesses_are_rejected() {
        let raw_dup = capture(
            "boundary_reached", true,
            json!([{"batch": 0, "status_id": "910000000000000000"},
                {"batch": 0, "status_id": "910000000000000000"}]),
            json!([["910000000000000000"]]),
            vec![witness(0)],
        );
        let (_, covered_dup) = inspect_x_window(&raw_dup, DAY, CUT, LIST).unwrap();
        assert_eq!(covered_dup, None, "重复见证不得认作完整边界");

        let raw_inc = capture(
            "boundary_reached", true,
            json!([{"batch": 0, "status_id": "910000000000000001"},
                {"batch": 0, "status_id": "910000000000000000"}]),
            json!([["910000000000000001", "910000000000000000"]]),
            vec![witness(0), witness(1)],
        );
        let (_, covered_inc) = inspect_x_window(&raw_inc, DAY, CUT, LIST).unwrap();
        assert_eq!(covered_inc, None, "多条见证时间递增不得认作完整边界");
    }

    #[test]
    fn empty_window_shares_the_one_witness_contract() {
        let raw = capture(
            "empty_window",
            true,
            json!([{"batch": 0, "status_id": "910000000000000000"}]),
            json!([["910000000000000000"]]),
            vec![witness(0)],
        );
        let (ids, covered) = inspect_x_window(&raw, DAY, CUT, LIST).unwrap();
        assert!(ids.is_empty());
        assert_eq!(covered, Some(DateTime::parse_from_rfc3339(START).unwrap()),
            "空窗口按同一条有效旧帖合同视为合法空窗完成");
    }

    #[test]
    fn time_budget_is_partial_not_complete() {
        let raw = capture(
            "time_budget",
            false,
            json!([]),
            json!([["910000000000000000"], ["910000000000000001"]]),
            vec![witness(0), witness(1), witness(2), window_post()],
        );
        let (_, covered) = inspect_x_window(&raw, DAY, CUT, LIST).unwrap();
        assert_eq!(covered, None, "time_budget 保留部分材料，不构成完整覆盖");
    }

    #[test]
    fn daily_boundary_accepts_single_witness() {
        let mut raw = capture(
            "scroll_stalled",
            false,
            json!([]),
            json!([["9200000000000000077", "910000000000000000"]]),
            vec![window_post(), witness(0)],
        );
        raw["daily_boundary"] = json!({"until": START, "complete": true,
            "timeline_gap": false, "through_batch": 0,
            "stop_reason": "empty_window",
            "older_tail": [{"batch": 0, "status_id": "910000000000000000"}]});
        let (_, covered) = inspect_x_window(&raw, DAY, CUT, LIST).unwrap();
        assert_eq!(covered, Some(DateTime::parse_from_rfc3339(START).unwrap()));
    }
}
