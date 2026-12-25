use anyhow::{ensure, Context, Result};
use chrono::NaiveDate;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use sha2::Digest;
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DeliveryCandidate {
    pub(crate) episode: String,
    pub(crate) titles: Vec<String>,
    pub(crate) publication: PublicationEvidence,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum PublicationEvidence {
    Confirmed {
        url: String,
        time: i64,
        file: String,
        sha256: String,
    },
    Missing,
    Conflict(&'static str),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Archive {
    episode: String,
    directory: PathBuf,
}

// A subsequent cut can reuse the delivery directory. The record locates a
// signed title, never proof of which video bytes the platform received.
pub(crate) fn registered(c: &Connection, day: &str, platform: &str) -> Result<Option<Archive>> {
    let row: Option<(String, String, String)> = c.query_row(
        "SELECT e.day, coalesce(json_extract(e.snapshot,'$.outputs.简体标准.file.path'),''),
                 coalesce(json_extract(e.snapshot,?2||'.archive_ref'),'')
         FROM daily_production_events e
         WHERE e.day<=?1 AND e.seq=(SELECT max(f.seq) FROM daily_production_events f WHERE f.day=e.day)
           AND json_extract(e.snapshot,'$.status')='制作已验收'
           AND json_extract(e.snapshot,?2||'.archived')=1
         ORDER BY e.day DESC LIMIT 1",
        [day, &format!("$.platforms.{platform}")],
        |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
    ).optional()?;
    let Some((episode, video, receipt))=row else {return Ok(None)};
    let reference=Path::new(receipt.split(['；',';','\n']).next().unwrap_or("").trim());
    let directory=if reference.is_absolute() {
        if reference.extension().is_some() {reference.parent()} else {Some(reference)}
    } else {
        Path::new(&video).parent().filter(|p| p.is_absolute())
    };
    Ok(directory.map(|path| Archive {episode, directory:path.to_owned()}))
}

fn archive_files(base:&Path, root:&Path, archive:&Archive) -> Result<Vec<PathBuf>> {
    let path=&archive.directory;
    ensure!(path.starts_with(root.join(format!("{}-daily",archive.episode)))
        && !path.components().any(|part|part==std::path::Component::ParentDir),
        "归档路径与日报日期不符");
    let directory=path.canonicalize().context("日报归档目录不可读")?;
    ensure!(directory.starts_with(base.canonicalize()?), "归档目录不在本期");
    let mut files=vec![];
    for name in ["publish.json","发布记录.json"] {
        let file=directory.join(name);
        if name=="发布记录.json"&&!file.try_exists()? {continue;}
        let file=file.canonicalize().context("归档缺少交付清单")?;
        ensure!(file.parent()==Some(&directory), "交付清单不在归档目录");
        files.push(file);
    }
    Ok(files)
}

fn decode(bytes: &[u8]) -> Result<Value> {
    Ok(serde_json::from_str(
        std::str::from_utf8(bytes)?.trim_start_matches('\u{feff}'),
    )?)
}

fn valid_episode_dir(root: &Path, item: &Path) -> Option<(String, PathBuf)> {
    if !item.is_dir() {
        return None;
    }
    let name = item.file_name()?.to_str()?;
    let episode = name.strip_suffix("-daily")?;
    if episode != NaiveDate::parse_from_str(episode, "%Y-%m-%d").ok()?.to_string().as_str() {
        return None;
    }
    if !item.canonicalize().ok()?.starts_with(root) {
        return None;
    }
    Some((episode.to_owned(), item.to_path_buf()))
}

// Registered delivery documents sit at most four levels below the episode root:
// <ep>-daily/delivery/<rev>/publish.json, <ep>-daily/<ver>/delivery[/<rev>]/publish.json,
// <ep>-daily/<ver>/delivery-<suffix>/publish.json and the matching 发布记录.json
// receipts. Deeper nests (fixed/, x-cover-refresh/, preview exports) are cut off
// by the depth bound instead of being swept into the catalogue.
fn delivery_files(base: &Path, root: &Path, depth: usize) -> Result<Vec<PathBuf>> {
    if depth > 4 {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    for item in fs::read_dir(base)? {
        let item = item?;
        let kind = item.file_type()?;
        if kind.is_file() && item.file_name()!="publish.json" && item.file_name()!="发布记录.json" {
            continue;
        }
        let path = item.path().canonicalize()?;
        if !path.starts_with(root) {
            continue;
        }
        if path.is_dir() {
            files.extend(delivery_files(&path, root, depth + 1)?);
        } else if path
            .file_name()
            .is_some_and(|name| name == "publish.json" || name == "发布记录.json")
        {
            files.push(path);
        }
    }
    files.sort();
    files.dedup();
    Ok(files)
}

fn manifest(data: &Value) -> bool {
    data["origin"] == "yangmao-daily"
}

fn receipt_shaped(data: &Value, platform: &str) -> bool {
    let record = &data["platforms"][platform];
    data["updatedAt"].is_string()
        || record["status"].is_string()
        || record["url"].is_string()
        || record["time"].is_i64()
}

fn signed_publication(
    data: &Value,
    bytes: &[u8],
    path: &Path,
    platform: &str,
    account: Option<&str>,
) -> Result<Option<PublicationEvidence>> {
    let record = &data["platforms"][platform];
    if !receipt_shaped(data, platform) {
        // publish.json 交付清单：origin=yangmao-daily 证明是日报正式签发包，
        // 但平台字段只有标题/文案，没有发布回执——交付不等于已发布。
        if manifest(data) && data["video"].is_string() {
            return Ok(Some(PublicationEvidence::Missing));
        }
        return Ok(None);
    }
    // 发布记录.json 回执格式：status/url/time 实测发布证据，无 origin 字段。
    if record["status"].is_string() && record["status"] != "已发布" {
        return Ok(None);
    }
    if let Some(expected) = account {
        if let Some(found) = record["account"].as_str() {
            if found != expected {
                return Ok(Some(PublicationEvidence::Conflict("account_mismatch")));
            }
        }
        if let Some(found) = data["account"].as_str() {
            if found != expected {
                return Ok(Some(PublicationEvidence::Conflict("account_mismatch")));
            }
        }
    }
    if let Some(url) = record["url"].as_str().filter(|u| !u.trim().is_empty()) {
        let Some(time) = record["time"].as_i64() else {
            return Ok(Some(PublicationEvidence::Conflict("receipt_invalid")));
        };
        return Ok(Some(PublicationEvidence::Confirmed {
            url: url.to_owned(),
            time,
            file: path.to_string_lossy().into_owned(),
            sha256: format!("{:x}", sha2::Sha256::digest(bytes)),
        }));
    }
    Ok(None)
}

fn title(data: &Value, platform: &str) -> Option<String> {
    let (key, field) = if platform == "wechat" {
        ("channels", "shortTitle")
    } else {
        (platform, "title")
    };
    data["platforms"][key][field]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.chars().count() <= 200)
        .map(str::to_owned)
}

pub(crate) fn candidates(
    root: &Path,
    day: &str,
    exact: bool,
    platform: &str,
    account: Option<&str>,
) -> Result<Vec<DeliveryCandidate>> {
    scan(root, day, exact, platform, account, None, false)
}

pub(crate) fn scan(
    root: &Path,
    day: &str,
    exact: bool,
    platform: &str,
    account: Option<&str>,
    archive: Option<&Archive>,
    latest_only: bool,
) -> Result<Vec<DeliveryCandidate>> {
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    let supplied_root = root;
    let root = fs::canonicalize(root)?;
    let mut episodes = Vec::new();
    for item in fs::read_dir(&root)? {
        let item = item?;
        if let Some((episode, path)) = valid_episode_dir(&root, &item.path()) {
            if episode.as_str() <= day && (!exact || episode.as_str() == day) {
                episodes.push((episode, path));
            }
        }
    }
    episodes.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    let archive=archive.filter(|a|!exact||a.episode==day);
    if let Some(a)=archive {
        ensure!(episodes.iter().any(|(day,_)|day==&a.episode),"本期日报归档缺失");
    }

    let mut out = Vec::new();
    for (episode, base) in episodes {
        let mut titles = BTreeSet::new();
        let mut publications = Vec::new();
        let mut has_delivery = false;
        let mut unreadable = false;
        let registered=archive.filter(|a| a.episode==episode);
        let mut files=delivery_files(&base, &root, 0)?;
        if let Some(a)=registered {
            // Keep conflicting publication receipts, but only the registered edition's title.
            files.retain(|file|file.file_name().is_some_and(|name|name=="发布记录.json"));
            files.extend(archive_files(&base,supplied_root,a)?);
            files.sort();
            files.dedup();
        }
        for file in files {
            let oversized = file.metadata().map(|m| m.len() > 128 * 1024).unwrap_or(true);
            let bytes = if oversized {
                unreadable = true;
                continue;
            } else {
                match fs::read(&file) {
                    Ok(bytes) => bytes,
                    Err(_) => {
                        unreadable = true;
                        continue;
                    }
                }
            };
            let data = match decode(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes)) {
                Ok(data) if data.is_object() => data,
                _ => {
                    unreadable = true;
                    continue;
                }
            };
            let is_manifest = manifest(&data);
            let is_receipt = receipt_shaped(&data, platform);
            if registered.is_some()&&file.file_name().is_some_and(|name|name=="publish.json"){
                ensure!(is_manifest&&data["id"].as_str().is_some_and(|id|id.ends_with(&episode))
                    &&data["video"].is_string(), "归档交付清单与本期不符");
            }
            if !is_manifest && !is_receipt {
                continue;
            }
            has_delivery = true;
            if is_manifest {
                if let Some(title) = title(&data, platform) {
                    titles.insert(title);
                }
            }
            if let Some(publication) =
                signed_publication(&data, &bytes, &file, platform, account)?
            {
                publications.push(publication);
            }
        }
        if unreadable {
            publications.push(PublicationEvidence::Conflict("receipt_invalid"));
        }
        let titles: Vec<String> = titles.into_iter().collect();
        if has_delivery || unreadable {
            let publication = if let Some(conflict) = publications.iter().find_map(|p| match p {
                PublicationEvidence::Conflict(reason) => Some(reason),
                _ => None,
            }) {
                PublicationEvidence::Conflict(conflict)
            } else {
                // 同一 url+time 的重复回执按一份计；不同 url 或时间才构成版本冲突。
                let mut seen = BTreeSet::new();
                let confirmed: Vec<_> = publications
                    .into_iter()
                    .filter_map(|p| match p {
                        PublicationEvidence::Confirmed { url, time, file, sha256 } => {
                            if seen.insert((url.clone(), time)) {
                                Some(PublicationEvidence::Confirmed { url, time, file, sha256 })
                            } else {
                                None
                            }
                        }
                        _ => None,
                    })
                    .collect();
                if confirmed.len() == 1 {
                    confirmed.into_iter().next().unwrap()
                } else if confirmed.len() > 1 {
                    PublicationEvidence::Conflict("conflicting_published_versions")
                } else {
                    PublicationEvidence::Missing
                }
            };
            let last=latest_only&&(!titles.is_empty()||matches!(publication,PublicationEvidence::Conflict(_)));
            out.push(DeliveryCandidate {
                episode,
                titles,
                publication,
            });
            if last {break;}
        }
    }
    Ok(out)
}

pub(crate) fn first_title(rows: &[DeliveryCandidate]) -> Result<Option<(String, Vec<String>)>> {
    for candidate in rows {
        // 当期交付文件损坏时 fail closed：不回退到更旧期次的标题去发现作品。
        if matches!(candidate.publication, PublicationEvidence::Conflict("receipt_invalid")) {
            return Err(anyhow::anyhow!("交付发布记录不可读"));
        }
        if !candidate.titles.is_empty() {
            return Ok(Some((candidate.episode.clone(), candidate.titles.clone())));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn find(root:&Path,day:&str,exact:bool,platform:&str)->Result<Option<(String, Vec<String>)>> {
        first_title(&scan(root,day,exact,platform,None,None,true)?)
    }

    const ACCOUNT: &str = "3747586991197374";

    fn fixture(tag: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!(
            "ym-ops-delivery-lookup-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    fn put(root: &Path, rel: &str, body: &str) {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    fn manifest(id: &str, title: &str) -> String {
        format!(
            r#"{{"origin":"yangmao-daily","id":"{id}","video":"{id}.mp4","platforms":{{"bilibili":{{"title":"{title}"}},"channels":{{"shortTitle":"{title}"}}}}}}"#
        )
    }

    fn receipt(status: &str, url: &str, time: i64) -> String {
        format!(
            r#"{{"updatedAt":"2026-12-15T10:00:00.000Z","platforms":{{"bilibili":{{"name":"羊毛团","status":"{status}","url":"{url}","time":{time}}},"channels":{{"status":"未找到"}}}}}}"#
        )
    }

    #[test]
    fn old_and_new_layouts_share_traversal() {
        let root = fixture("layouts");
        // 旧目录：<ep>-daily/delivery/<rev>/publish.json（11-30/12-01 形态）
        put(&root, "2026-12-01-daily/delivery/daily-v4-r1/publish.json",
            &manifest("羊毛团日报-2026-12-01", "旧版标题"));
        // 新目录：<ep>-daily/<ver>/delivery/publish.json + 同目录发布回执（12-15 形态）
        put(&root, "2026-12-15-daily/daily-v3/delivery/publish.json",
            &manifest("yangmao-daily-2026-12-15", "新版标题"));
        put(&root, "2026-12-15-daily/daily-v3/delivery/发布记录.json",
            &receipt("已发布", "https://www.bilibili.com/video/BV1new000001", 1765764000000));
        let candidates = candidates(&root, "2026-12-15", false, "bilibili", Some(ACCOUNT)).unwrap();
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0].episode, "2026-12-15");
        assert_eq!(candidates[0].titles, vec!["新版标题".to_string()]);
        assert!(matches!(
            &candidates[0].publication,
            PublicationEvidence::Confirmed { url, time, .. }
                if url == "https://www.bilibili.com/video/BV1new000001" && *time == 1765764000000
        ));
        // 只有签发清单没有回执：交付已证实，发布未证实 → Missing，不得推定已发布。
        assert_eq!(candidates[1].episode, "2026-12-01");
        assert_eq!(candidates[1].titles, vec!["旧版标题".to_string()]);
        assert_eq!(candidates[1].publication, PublicationEvidence::Missing);
        assert_eq!(
            find(&root, "2026-12-15", false, "bilibili").unwrap(),
            Some(("2026-12-15".to_string(), vec!["新版标题".to_string()]))
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn multi_version_same_title_and_deep_nests_stay_out() {
        let root = fixture("multiver");
        // 12-17 形态：v3/v4 两版同标题，titles 去重为一条。
        put(&root, "2026-12-17-daily/daily-v3/delivery/publish.json",
            &manifest("yangmao-daily-2026-12-17", "同一期标题"));
        put(&root, "2026-12-17-daily/daily-v4/delivery/publish.json",
            &manifest("yangmao-daily-2026-12-17", "同一期标题"));
        // fixed/ 下的返修副本深度超过登记路径，不得混入标题发现。
        put(&root, "2026-12-17-daily/daily-v3/fixed/cut01/daily-v3/delivery/publish.json",
            &manifest("yangmao-daily-2026-12-17", "返修草稿标题"));
        let found = find(&root, "2026-12-17", true, "bilibili").unwrap().unwrap();
        assert_eq!(found.0, "2026-12-17");
        assert_eq!(found.1, vec!["同一期标题".to_string()]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn archived_cut_is_a_title_only_and_does_not_admit_other_drafts() -> Result<()> {
        let root=fixture("registered");
        let c=Connection::open_in_memory()?;
        crate::daily_production::schema(&c)?;
        let day="2026-12-23";
        let rel="2026-12-23-daily/daily-v7/fixed/cut03/daily-v7/delivery";
        put(&root, "2026-12-20-daily/delivery/publish.json",
            &manifest("yangmao-daily-2026-12-20","早一期"));
        put(&root, &format!("{rel}/publish.json"), &manifest("yangmao-daily-2026-12-23","本期签发"));
        put(&root, &format!("{}/publish.json",rel.replace("cut03","cut04")),
            &manifest("yangmao-daily-2026-12-23","草稿"));
        let snapshot=serde_json::json!({"status":"制作已验收","platforms":{"B站":{
            "archived":true,"archive_ref":format!("{}；留存件",root.join(rel).display())}}});
        c.execute("INSERT INTO daily_production_events VALUES(?1,1,'test','','{}',?2)",rusqlite::params![day,snapshot.to_string()])?;
        assert_eq!(find(&root,"2026-12-24",false,"bilibili")?.unwrap().0,"2026-12-20");
        let archive=registered(&c,"2026-12-24","B站")?.unwrap();
        let lookup=|a:&Archive|scan(&root,"2026-12-24",false,"bilibili",Some(ACCOUNT),Some(a),true);
        let current=lookup(&archive)?;
        assert_eq!(first_title(&current)?,Some((day.to_owned(),vec!["本期签发".to_owned()])));
        assert_eq!(current[0].publication,PublicationEvidence::Missing);
        assert!(registered(&c,"2026-12-24","视频号")?.is_none());
        let wrong=Archive{episode:day.into(),directory:root.join("2026-12-20-daily/delivery")};
        assert!(lookup(&wrong).is_err());
        put(&root,&format!("{rel}/publish.json"),&manifest("yangmao-daily-2026-12-20","错期"));
        assert!(lookup(&archive).is_err());
        Ok(())
    }

    #[test]
    fn wrong_account_and_failed_receipt_fail_closed() {
        let root = fixture("accounts");
        // 错账号回执：status 已发布但 account 与登记账号不符 → Conflict。
        put(&root, "2026-12-16-daily/delivery/daily-r1/发布记录.json",
            &receipt("已发布", "https://www.bilibili.com/video/BV1acc000001", 1765764000000)
                .replace("\"status\":\"已发布\"", "\"status\":\"已发布\",\"account\":\"9999999999\""));
        // 失败回执：status 非已发布 → 不证实发布，整期 Missing。
        put(&root, "2026-12-14-daily/delivery/daily-r1/发布记录.json",
            &receipt("未找到", "", 0));
        let got = candidates(&root, "2026-12-16", false, "bilibili", Some(ACCOUNT)).unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!(
            got[0].publication,
            PublicationEvidence::Conflict("account_mismatch")
        );
        assert_eq!(got[1].publication, PublicationEvidence::Missing);
        // account=None（youtube/wechat 发现路径）不做账号判定，但仍不证实发布。
        let open = candidates(&root, "2026-12-16", false, "bilibili", None).unwrap();
        assert!(matches!(
            open[0].publication,
            PublicationEvidence::Confirmed { .. }
        ));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_receipt_blocks_older_episode_fallback() {
        let root = fixture("corrupt");
        // 当期只有损坏回执、没有可读清单：titles 为空且 publication 为
        // receipt_invalid，find 必须 fail closed，不回退到 12-14 的旧标题。
        put(&root, "2026-12-15-daily/delivery/daily-r1/发布记录.json", "not JSON");
        put(&root, "2026-12-14-daily/delivery/daily-r1/publish.json",
            &manifest("yangmao-daily-2026-12-14", "旧标题"));
        let err = find(&root, "2026-12-15", false, "bilibili").unwrap_err();
        assert!(err.to_string().contains("不可读"));
        let _ = fs::remove_dir_all(&root);
    }
}
