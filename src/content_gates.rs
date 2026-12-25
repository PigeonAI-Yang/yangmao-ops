use chrono::{DateTime, FixedOffset};

/// Owner permanent rule (2026-12-11): X Article titles must never exceed 100 characters.
pub(crate) const X_ARTICLE_TITLE_MAX_CHARS: usize = 100;

/// Owner permanent rule (2026-12-12): Internal verification status labels belong in
/// `verification-notes.md`, never in reader-facing titles, copy, or cover wording.
/// Kept deliberately unambiguous so normal news phrasing (e.g. "官方尚未公布定价") is never
/// false-positively blocked.
pub(crate) const FORBIDDEN_VERIFICATION_TAGS: &[&str] = &[
    "未实测",
    "未独立实测",
    "未核一手",
    "未经官方确认",
    "官方自报",
    "仅社区口径",
    "来源未核",
    "属社区个案汇总",
    "为作者自述口径",
];

pub(crate) fn validate_x_article_title(title: &str) -> Result<(), String> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Err("X 长文标题不能为空".into());
    }
    let count = trimmed.chars().count();
    if count > X_ARTICLE_TITLE_MAX_CHARS {
        return Err(format!(
            "X 长文标题不得超过 {} 字符（当前 {} 字符），请精简标题后再提交",
            X_ARTICLE_TITLE_MAX_CHARS, count
        ));
    }
    Ok(())
}

pub(crate) fn find_forbidden_verification_tags(texts: &[&str]) -> Vec<&'static str> {
    let mut hits = Vec::new();
    for &tag in FORBIDDEN_VERIFICATION_TAGS {
        if texts.iter().any(|t| t.contains(tag)) {
            hits.push(tag);
        }
    }
    hits
}

pub(crate) fn validate_no_verification_tags(
    title: &str,
    body: &str,
    cover_text: Option<&str>,
) -> Result<(), String> {
    let mut parts = vec![title, body];
    if let Some(c) = cover_text {
        parts.push(c);
    }
    let hits = find_forbidden_verification_tags(&parts);
    if !hits.is_empty() {
        return Err(format!(
            "正文或标题包含禁止对读者展示的内部核验标签（{}）；请移至随稿 verification-notes.md 后再提交",
            hits.join("、")
        ));
    }
    Ok(())
}

/// Format an RFC3339 timestamp string explicitly in Asia/Shanghai (+08:00) so callers and bots
/// never have to mentally convert UTC fields like `due_at` or `deadline`.
pub(crate) fn beijing_rfc3339(raw: Option<&str>) -> Option<String> {
    let tz = FixedOffset::east_opt(8 * 3600)?;
    raw.and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|dt| dt.with_timezone(&tz).to_rfc3339())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn x_article_title_gate_enforces_100_char_limit() {
        let ok_100 = "甲".repeat(100);
        assert!(validate_x_article_title(&ok_100).is_ok());

        let too_long = "甲".repeat(101);
        let err = validate_x_article_title(&too_long).unwrap_err();
        assert!(err.contains("100"), "unexpected error: {err}");
        assert!(err.contains("101"), "unexpected error: {err}");

        assert!(validate_x_article_title("   ").is_err());
    }

    #[test]
    fn verification_tag_gate_blocks_audit_labels_without_false_positives() {
        let err = validate_no_verification_tags(
            "某工具实测对比",
            "目前速度数据为官方自报，部分功能未实测。",
            None,
        )
        .unwrap_err();
        assert!(err.contains("未实测"), "unexpected error: {err}");
        assert!(err.contains("官方自报"), "unexpected error: {err}");
        assert!(err.contains("verification-notes.md"), "unexpected error: {err}");

        let cover_err =
            validate_no_verification_tags("标题", "干净正文", Some("仅社区口径")).unwrap_err();
        assert!(cover_err.contains("仅社区口径"));

        // Normal reader-facing news wording must NOT be false-positively blocked
        assert!(validate_no_verification_tags(
            "OpenAI 发布新模型",
            "官方尚未公布企业版定价，目前免费用户每日可使用 20 次。",
            Some("免费额度整理")
        )
        .is_ok());
    }

    #[test]
    fn beijing_rfc3339_converts_utc_and_handles_day_rollover() {
        assert_eq!(
            beijing_rfc3339(Some("2026-12-11T11:30:00Z")).as_deref(),
            Some("2026-12-11T19:30:00+08:00")
        );
        assert_eq!(
            beijing_rfc3339(Some("2026-12-25T19:30:00+00:00")).as_deref(),
            Some("2026-12-26T03:30:00+08:00")
        );
        assert_eq!(beijing_rfc3339(None), None);
        assert_eq!(beijing_rfc3339(Some("not-a-timestamp")), None);
    }
}
