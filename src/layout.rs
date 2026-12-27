use crate::{connection, invalid, same_host, valid_day, ApiResult, App};
use anyhow::Result;
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;

#[path="x_post_relation.rs"]
pub(crate) mod post_relation;

pub const MAX_BYTES: usize = 8 * 1024 * 1024;

pub(crate) fn schema(c: &Connection) -> Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS local_media (
        day TEXT NOT NULL,fact TEXT NOT NULL,id TEXT NOT NULL,mime TEXT NOT NULL,bytes BLOB NOT NULL,
        PRIMARY KEY(day,fact,id));
      CREATE TABLE IF NOT EXISTS draft_layouts (
        day TEXT NOT NULL,fact TEXT NOT NULL,channel TEXT NOT NULL,rev INTEGER NOT NULL,body TEXT NOT NULL,
        PRIMARY KEY(day,fact,channel,rev),FOREIGN KEY(day,fact,channel,rev) REFERENCES draft_versions(day,fact,channel,rev));")?;
    Ok(())
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Layout {
    cover: Option<String>,
    images: Vec<Placement>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    post_relation: Option<post_relation::Relation>,
    // 写手登记的应配图下限（2026-12-24 配图硬拦）：None=未声明，走帖型默认。
    // 该字段计入 has_revision_content——纯文声明稿改 min_images 必须改变审定指纹,
    // 否则「该配图却声明 0」可以绕过重审直接放行。
    #[serde(default,skip_serializing_if="Option::is_none")]
    min_images: Option<u64>,
    // X 长文交付的 quote 引流钩帖文案。它与正文/图位同属冻结稿版：
    // 文案变化必须改变审定指纹，缺它时终局薄壳排期不得放行。
    #[serde(default,skip_serializing_if="Option::is_none")]
    quote_copy: Option<String>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Placement {
    media: String,
    after: usize,
    alt: String,
}

impl Layout {
    pub(crate) fn article_markdown(cover: String, images: Vec<(String,usize,String)>, quote_copy: Option<String>) -> Self {
        Self {cover:Some(cover),images:images.into_iter().map(|(media,after,alt)|Placement{media,after,alt}).collect(),post_relation:None,min_images:None,quote_copy}
    }
    pub(crate) fn media_ids(&self) -> impl Iterator<Item = &str> {
        self.cover
            .iter()
            .map(String::as_str)
            .chain(self.images.iter().map(|p| p.media.as_str()))
    }
    pub(crate) fn short_ids(&self) -> ApiResult<Vec<&str>> {
        let ids=self.media_ids().collect::<Vec<_>>();
        if ids.len()>4||ids.iter().enumerate().any(|(i,id)|ids[..i].contains(id)) {
            return Err(invalid(StatusCode::BAD_REQUEST,"短帖最多四张图，同一张不能重复"));
        }
        Ok(ids)
    }
    pub(crate) fn from_short_attachments(input:&Value)->ApiResult<Value> {
        let ids:Vec<String>=serde_json::from_value(input.clone()).map_err(|_|invalid(StatusCode::BAD_REQUEST,"附件须按顺序填写本选题的图片 ID"))?;
        let mut ids=ids.into_iter();
        let layout=Self {cover:ids.next(),images:ids.map(|media|Placement{media,after:0,alt:String::new()}).collect(),post_relation:None,min_images:None,quote_copy:None};
        layout.short_ids()?;
        serde_json::to_value(layout).map_err(|e|anyhow::Error::from(e).into())
    }
    pub(crate) fn empty(&self) -> bool {
        self.cover.is_none() && self.images.is_empty()
    }
    pub(crate) fn has_revision_content(&self)->bool{!self.empty()||self.post_relation.is_some()||self.min_images.is_some()||self.quote_copy.is_some()}
    pub(crate) fn min_images(&self)->Option<u64>{self.min_images}
    pub(crate) fn post_relation(&self)->Option<&post_relation::Relation>{self.post_relation.as_ref()}
    pub(crate) fn quote_copy(&self)->Option<&str>{self.quote_copy.as_deref().map(str::trim).filter(|s|!s.is_empty())}
    pub(crate) fn read(
        db: &Connection,
        day: &str,
        fact: &str,
        channel: &str,
        rev: i64,
    ) -> Result<Self> {
        let row = db
            .query_row(
                "SELECT body FROM draft_layouts WHERE day=?1 AND fact=?2 AND channel=?3 AND rev=?4",
                params![day, fact, channel, rev],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        Ok(row
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or_default())
    }
    pub(crate) fn resolve(
        db: &Connection,
        day: &str,
        fact: &str,
        channel: &str,
        replacement: Option<&Value>,
        old: Self,
        body: &str,
    ) -> ApiResult<Self> {
        let mut layout = match replacement {
            Some(v) => {
                let mut next=serde_json::from_value::<Self>(v.clone())
                    .map_err(|_| invalid(StatusCode::BAD_REQUEST, "封面、配图或帖文关系格式无效"))?;
                if v.get("post_relation").is_none(){next.post_relation=old.post_relation;}
                if channel=="x" && v.get("min_images").is_none(){next.min_images=old.min_images;}
                if channel=="x_article" && v.get("quote_copy").is_none(){next.quote_copy=old.quote_copy.clone();}
                next
            },
            None => old,
        };
        if channel!="x_article"&&layout.quote_copy.is_some(){
            return Err(invalid(StatusCode::BAD_REQUEST,"quote 钩帖文案只能绑定 X 长文"));
        }
        if let Some(copy)=layout.quote_copy.as_deref(){
            if copy.trim().is_empty()||copy.chars().count()>2500||copy.contains('\r')||
                copy.chars().any(|c|c.is_control()&&!matches!(c,'\n'|'\t')){
                return Err(invalid(StatusCode::BAD_REQUEST,"quote 钩帖文案须为 2500 字符以内的非空纯文本"));
            }
        }
        if let Some(relation)=layout.post_relation.as_mut(){relation.normalize()?;}
        if let Some(relation)=layout.post_relation(){relation.validate_draft(body,layout.media_ids().count())?;}
        let count = body
            .replace("\r\n", "\n")
            .split("\n\n")
            .filter(|s| !s.trim().is_empty())
            .count();
        if layout.images.len() > 24
            || layout.images.windows(2).any(|v| v[0].after > v[1].after)
            || layout
                .images
                .iter()
                .any(|x| x.after > count || x.alt.chars().count() > 300)
        {
            return Err(invalid(
                StatusCode::BAD_REQUEST,
                "请检查配图数量、图序和段落位置",
            ));
        }
        for id in layout
            .cover
            .as_ref()
            .into_iter()
            .chain(layout.images.iter().map(|v| &v.media))
        {
            let exists: bool = db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM local_media WHERE day=?1 AND fact=?2 AND id=?3)",
                    params![day, fact, id],
                    |r| r.get(0),
                )
                .map_err(anyhow::Error::from)?;
            if !exists {
                return Err(invalid(
                    StatusCode::BAD_REQUEST,
                    "稿件引用了不属于本选题的本地图片",
                ));
            }
        }
        Ok(layout)
    }
    pub(crate) fn save(
        &self,
        db: &Connection,
        day: &str,
        fact: &str,
        channel: &str,
        rev: i64,
    ) -> Result<()> {
        anyhow::ensure!(channel=="x"||self.post_relation.is_none(),"引用与文章回复关系只能绑定 X 短帖");
        anyhow::ensure!(channel=="x_article"||self.quote_copy.is_none(),"quote 钩帖文案只能绑定 X 长文");
        if self.has_revision_content() {
            db.execute(
                "INSERT INTO draft_layouts VALUES (?1,?2,?3,?4,?5)",
                params![day, fact, channel, rev, serde_json::to_string(self)?],
            )?;
        }
        Ok(())
    }
}

pub(crate) fn image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

pub async fn upload(
    State(app): State<Arc<App>>,
    Path((day, fact)): Path<(String, String)>,
    h: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let ty = image_type(&body)
        .filter(|ty| Some(*ty) == h.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()))
        .ok_or_else(|| {
            invalid(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "仅接受 PNG、JPEG 或 WebP 图片",
            )
        })?;
    let db = connection(&app.db)?;
    let source = crate::writing_source::resolve(&db, &app.docs, &day, &fact)?
        .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "没有对应的事实卡"))?;
    if source["writable"] == false {
        return Err(invalid(
            StatusCode::CONFLICT,
            "该候选当前未就绪，不能添加稿件素材",
        ));
    }
    let id = format!("{:x}", Sha256::digest(&body));
    db.execute(
        "INSERT OR IGNORE INTO local_media VALUES (?1,?2,?3,?4,?5)",
        params![day, fact, id, ty, body.as_ref()],
    )
    .map_err(anyhow::Error::from)?;
    Ok(Json(json!({"id":id,"mime":ty})))
}

pub async fn read_media(
    State(app): State<Arc<App>>,
    Path((day, fact, id)): Path<(String, String, String)>,
    h: HeaderMap,
) -> ApiResult<Response> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    let row = connection(&app.db)?
        .query_row(
            "SELECT mime,bytes FROM local_media WHERE day=?1 AND fact=?2 AND id=?3",
            params![day, fact, id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
        )
        .optional()
        .map_err(anyhow::Error::from)?
        .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "未找到本选题的图片"))?;
    Ok((
        [
            (header::CONTENT_TYPE, row.0.as_str()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, "private, max-age=86400"),
        ],
        row.1,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::Layout;

    // 防绕过回退测试：Layout JSON 只要带 min_images 就必须被 digest 看见。
    // 这一固定点保证「纯文声明稿改下限→layout 序列化变→approved_fingerprint 变→
    // 已审定指纹失效需重审」，审核不能靠旧指纹混过。
    #[test]
    fn min_images_changes_revision_content_and_serialization() {
        let plain: Layout = serde_json::from_str(r#"{"cover":null,"images":[]}"#).unwrap();
        let declared: Layout =
            serde_json::from_str(r#"{"cover":null,"images":[],"min_images":2}"#).unwrap();
        assert!(!plain.has_revision_content());
        assert!(declared.has_revision_content());
        assert_ne!(
            serde_json::to_string(&plain).unwrap(),
            serde_json::to_string(&declared).unwrap()
        );
    }

    #[test]
    fn quote_copy_changes_revision_content_and_survives_omission() {
        let plain: Layout = serde_json::from_str(r#"{"cover":null,"images":[]}"#).unwrap();
        let hooked: Layout = serde_json::from_str(
            r#"{"cover":null,"images":[],"quote_copy":" hook https://x.com/ymtuanlive/status/1"}"#,
        ).unwrap();
        assert!(!plain.has_revision_content());
        assert!(hooked.has_revision_content());
        assert_ne!(
            serde_json::to_string(&plain).unwrap(),
            serde_json::to_string(&hooked).unwrap()
        );

        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE local_media(day TEXT,fact TEXT,id TEXT,mime TEXT,bytes BLOB)").unwrap();
        let omitted = serde_json::json!({"cover":null,"images":[]});
        let resolved = Layout::resolve(
            &c,
            "2026-12-28",
            "F-1",
            "x_article",
            Some(&omitted),
            hooked.clone(),
            "正文",
        ).unwrap();
        assert_eq!(resolved.quote_copy(), hooked.quote_copy());
        let explicit_null = serde_json::json!({"cover":null,"images":[],"quote_copy":null});
        let cleared = Layout::resolve(
            &c,
            "2026-12-28",
            "F-1",
            "x_article",
            Some(&explicit_null),
            hooked,
            "正文",
        ).unwrap();
        assert_eq!(cleared.quote_copy(), None);
    }
}
