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

pub(crate) const SOCIAL_CARD_TITLE_MAX_CHARS: usize = 40;
pub(crate) const SOCIAL_CARD_BODY_TAGS_MAX_CHARS: usize = 1000;

const SOCIAL_CARD_CONTACT_TERMS: &[&str] = &[
    "微信号",
    "微信",
    "vx",
    "qq群",
    "qq",
    "绿泡泡",
    "地球号",
    "企鹅号",
    "企鹅",
    "进群领",
    "加群",
    "二维码",
    "扫码",
    "戳主页进站",
];

const SOCIAL_CARD_GRAY_TERMS: &[&str] = &[
    "薅羊毛",
    "白嫖",
    "薅秃",
    "拼车",
    "合租",
    "代充",
    "发卡",
    "全网最低",
    "100%赚钱",
    "稳赚",
    "必看神级",
];

const SOCIAL_CARD_ALLOWED_DOT_SUFFIXES: &[&str] = &[
    "md", "markdown", "txt", "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rs", "go", "java",
    "json", "jsonl", "toml", "yaml", "yml", "ini", "cfg", "conf", "lock", "png", "jpg", "jpeg",
    "webp", "gif", "svg", "ico", "css", "scss", "html", "htm", "xml", "csv", "pdf", "zip", "gz",
    "mp4", "mov", "webm", "mp3", "wav", "exe", "dll", "sh", "ps1", "bat", "sql", "sqlite", "db",
];

fn literal_hit<'a>(text: &str, terms: &'a [&'a str]) -> Option<&'a str> {
    let lower = text.to_lowercase();
    terms
        .iter()
        .copied()
        .find(|term| lower.contains(&term.to_lowercase()))
}

fn ascii_token_domain_hit(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    for explicit in ["http://", "https://", "www.", "ymtuan.live"] {
        if lower.contains(explicit) {
            return Some(explicit.to_owned());
        }
    }
    let bytes = lower.as_bytes();
    let mut start = 0;
    while start < bytes.len() {
        while start < bytes.len()
            && !(bytes[start].is_ascii_alphanumeric() || bytes[start] == b'.' || bytes[start] == b'-')
        {
            start += 1;
        }
        let mut end = start;
        while end < bytes.len()
            && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'.' || bytes[end] == b'-')
        {
            end += 1;
        }
        if end > start {
            let token = lower[start..end].trim_matches(|ch| ch == '.' || ch == '-');
            if token.contains('.') {
                let segments: Vec<&str> = token.split('.').filter(|part| !part.is_empty()).collect();
                if segments.len() >= 2 {
                    let tld = segments.last().copied().unwrap_or_default();
                    let numeric_version = tld.bytes().all(|b| b.is_ascii_digit());
                    let valid_tld = !tld.is_empty()
                        && tld.bytes().all(|b| b.is_ascii_lowercase())
                        && tld.len() >= 2;
                    if valid_tld && !numeric_version && !SOCIAL_CARD_ALLOWED_DOT_SUFFIXES.contains(&tld) {
                        return Some(token.to_owned());
                    }
                }
            }
        }
        start = end.max(start + 1);
    }
    None
}

fn collect_card_texts(value: &serde_json::Value, out: &mut Vec<String>) {
    match value {
        serde_json::Value::String(text) => out.push(text.clone()),
        serde_json::Value::Array(rows) => {
            for row in rows {
                collect_card_texts(row, out);
            }
        }
        serde_json::Value::Object(map) => {
            for row in map.values() {
                collect_card_texts(row, out);
            }
        }
        _ => {}
    }
}

fn validate_social_card_field(field: &str, text: &str) -> Vec<String> {
    let mut errors = Vec::new();
    if let Some(hit) = ascii_token_domain_hit(text) {
        errors.push(format!("字段 {field} 命中外链/域名「{hit}」"));
    }
    if let Some(hit) = literal_hit(text, SOCIAL_CARD_CONTACT_TERMS) {
        errors.push(format!("字段 {field} 命中联系方式/导流词「{hit}」"));
    }
    if let Some(hit) = literal_hit(text, SOCIAL_CARD_GRAY_TERMS) {
        errors.push(format!("字段 {field} 命中灰产/绝对化触发词「{hit}」"));
    }
    errors
}

pub(crate) fn social_card_rendered_len(body: &str, tags: &[String]) -> usize {
    let body_len = body.trim().chars().count();
    let tags_len = tags.join(" ").chars().count();
    body_len + if body_len > 0 && tags_len > 0 { 2 } else { 0 } + tags_len
}

pub(crate) fn validate_social_card_copy(
    title: &str,
    body: &str,
    tags: &[String],
    cards_meta: &serde_json::Value,
) -> Result<(), String> {
    let title = title.trim();
    if title.is_empty() {
        return Err("字段 title 不能为空".into());
    }
    let title_len = title.chars().count();
    if title_len > SOCIAL_CARD_TITLE_MAX_CHARS {
        return Err(format!(
            "字段 title 超长：标题最多 {} 字符，当前 {} 字符",
            SOCIAL_CARD_TITLE_MAX_CHARS, title_len
        ));
    }
    let rendered_len = social_card_rendered_len(body, tags);
    if rendered_len > SOCIAL_CARD_BODY_TAGS_MAX_CHARS {
        return Err(format!(
            "字段 body/tags 超长：正文加标签最多 {} 字符，当前 {} 字符",
            SOCIAL_CARD_BODY_TAGS_MAX_CHARS, rendered_len
        ));
    }

    let mut errors = validate_social_card_field("title", title);
    errors.extend(validate_social_card_field("body", body));
    for tag in tags {
        errors.extend(validate_social_card_field("tags", tag));
    }
    let mut card_texts = Vec::new();
    collect_card_texts(cards_meta, &mut card_texts);
    for text in &card_texts {
        errors.extend(validate_social_card_field("cards_meta", text));
    }
    if !errors.is_empty() {
        return Err(format!("social_card 风控硬闸门未通过：{}", errors.join("；")));
    }

    let mut card_refs = Vec::new();
    for text in &card_texts {
        card_refs.push(text.as_str());
    }
    card_refs.extend(tags.iter().map(String::as_str));
    let verification_hits = find_forbidden_verification_tags(&card_refs);
    if !verification_hits.is_empty() {
        return Err(format!(
            "字段 cards_meta/tags 命中内部核验标签「{}」；请移至随稿 verification-notes.md 后再提交",
            verification_hits.join("、")
        ));
    }
    validate_no_verification_tags(title, body, None)?;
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
    fn social_card_gate_blocks_required_risks_with_field_and_hit() {
        let cards = serde_json::json!([]);
        let tags = vec!["#AI工具".to_owned()];
        for (title, body, hit, field) in [
            ("正常标题", "详情见 https://example.com", "https://", "body"),
            ("正常标题", "详情见 ymtuan.live", "ymtuan.live", "body"),
            ("正常标题", "详情加微信领取", "微信", "body"),
            ("正常标题", "详情加绿泡泡领取", "绿泡泡", "body"),
            ("正常标题", "VX 联系我", "vx", "body"),
            ("正常标题", "QQ群自取", "qq群", "body"),
            ("正常标题", "这是薅羊毛攻略", "薅羊毛", "body"),
            ("正常标题", "这是白嫖攻略", "白嫖", "body"),
            ("正常标题", "会员拼车方案", "拼车", "body"),
            ("正常标题", "会员合租方案", "合租", "body"),
            ("正常标题", "代充会员", "代充", "body"),
            ("正常标题", "企鹅号联系我", "企鹅", "body"),
            ("正常标题", "必看神级工具", "必看神级", "body"),
        ] {
            let err = validate_social_card_copy(title, body, &tags, &cards).unwrap_err();
            assert!(err.contains(hit), "{hit} missing in {err}");
            assert!(err.contains(field), "{field} missing in {err}");
        }

        let long = "字".repeat(1001 - tags.join(" ").chars().count());
        let err = validate_social_card_copy("正常标题", &long, &tags, &cards).unwrap_err();
        assert!(err.contains("body/tags"), "unexpected error: {err}");
        assert!(err.contains("1000"), "unexpected error: {err}");

        let err = validate_social_card_copy(&"长".repeat(41), "正文", &tags, &cards).unwrap_err();
        assert!(err.contains("title"), "unexpected error: {err}");
        assert!(validate_social_card_copy("", "正文", &tags, &cards).is_err());
    }

    #[test]
    fn social_card_gate_allows_normal_technical_content_without_false_positive() {
        let body = "SOUL.md 与 MEMORY.md 负责长期规则；Node.js 脚本调用 Qwen-Image-3.5 和 FLUX 3，单张 $0.012，仓库 1.55 万星。";
        let cards = serde_json::json!([
            {"page":1,"heading":"Qwen-Image-3.5 实测","subheading":"$0.012 / 张","points":["SOUL.md 不是外链"]},
            {"page":2,"heading":"FLUX 3 本地工作流","points":["1.55 万星"]}
        ]);
        let tags = vec!["#AI工具".to_owned(), "#开源项目".to_owned()];
        validate_social_card_copy("改图不再糊字", body, &tags, &cards).unwrap();
    }

    #[test]
    fn social_card_gate_scans_cards_and_internal_verification_tags() {
        let tags = vec!["#AI工具".to_owned()];
        let cards = serde_json::json!([{"heading":"收藏备用","points":["详情戳主页进站"]}]);
        let err = validate_social_card_copy("正常标题", "干净正文", &tags, &cards).unwrap_err();
        assert!(err.contains("cards_meta"), "unexpected error: {err}");
        assert!(err.contains("戳主页进站"), "unexpected error: {err}");

        let cards = serde_json::json!([{"heading":"仅社区口径"}]);
        let err = validate_social_card_copy("正常标题", "干净正文", &tags, &cards).unwrap_err();
        assert!(err.contains("仅社区口径"), "unexpected error: {err}");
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
