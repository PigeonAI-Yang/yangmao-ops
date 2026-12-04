use anyhow::Result;
use serde_json::Value;
use std::{collections::BTreeSet,fs,path::Path};
pub(crate) fn find(root:&Path, day:&str, exact:bool, platform:&str)->Result<Option<(String,Vec<String>)>>{
    if !root.is_dir(){return Ok(None)}
    let root=fs::canonicalize(root)?; let mut episodes=vec![];
    for item in fs::read_dir(&root)? {
        let item=item?; if !item.file_type()?.is_dir(){continue}
        let name=item.file_name(); let Some(ep)=name.to_str().and_then(|s|s.strip_suffix("-daily")) else {continue};
        if ep<=day && (!exact || ep==day) && chrono::NaiveDate::parse_from_str(ep,"%Y-%m-%d").is_ok(){episodes.push((ep.to_string(),item.path()));}
    }
    episodes.sort_unstable_by(|a,b|b.0.cmp(&a.0));
    for (ep,base) in episodes {
        let dir=base.join("delivery"); if !dir.is_dir(){continue}
        let mut titles=BTreeSet::new();
        for rev in fs::read_dir(dir)? {
            let rev=rev?; if !rev.file_type()?.is_dir(){continue}
            let path=rev.path().join("publish.json"); if !path.is_file(){continue}
            let path=path.canonicalize()?; anyhow::ensure!(path.starts_with(&root),"交付文件不在素材库");
            let bytes=fs::read(&path)?; let data:Value=serde_json::from_slice(bytes.strip_prefix(&[239,187,191]).unwrap_or(&bytes))?;
            let (key,field)=if platform=="wechat"{("channels","shortTitle")}else{(platform,"title")};
            if let Some(title)=data["platforms"][key][field].as_str().map(str::trim).filter(|s|!s.is_empty()&&s.chars().count()<=200){titles.insert(title.to_owned());}
        }
        if !titles.is_empty(){return Ok(Some((ep,titles.into_iter().collect())))}
    }
    Ok(None)
}
