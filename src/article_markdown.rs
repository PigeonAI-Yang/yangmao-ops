use crate::{article_delivery::{blocks,Block},connection,invalid,layout,same_host,valid_day,ApiError,ApiResult,App};
use axum::{extract::{Path,State},http::{HeaderMap,StatusCode},Json};
use base64::{engine::general_purpose::STANDARD,Engine};
use rusqlite::{params,Connection,OptionalExtension,TransactionBehavior};
use serde::Deserialize;
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::{collections::{BTreeMap,BTreeSet},sync::Arc};

pub(crate) const MAX_REQUEST:usize=32*1024*1024;
const MAX_IMAGE:usize=4*1024*1024;

pub(crate) fn schema(c:&Connection)->anyhow::Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS article_markdown_imports(
        day TEXT NOT NULL,fact TEXT NOT NULL,rev INTEGER NOT NULL,digest TEXT NOT NULL,
        PRIMARY KEY(day,fact,rev));")?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    markdown:String,
    cover:String,
    files:BTreeMap<String,String>,
    expected_revision:i64,
    #[serde(default)] preview:bool,
    #[serde(default)] quote_copy:Option<String>,
}

fn bad(msg:&str)->ApiError {invalid(StatusCode::BAD_REQUEST,msg)}
fn conflict(msg:&str)->ApiError {invalid(StatusCode::CONFLICT,msg)}
fn db(e:rusqlite::Error)->ApiError {anyhow::Error::from(e).into()}

fn relative(path:&str)->bool {
    !path.is_empty()&&path.len()<=240&&path.split('/').all(|p|p!="."&&p!=".."&&
        !p.trim().is_empty()&&p.trim()==p&&!p.ends_with('.')&&p.chars().all(|c|c.is_alphanumeric()||matches!(c,'-'|'_'|'.'|' ')))
}

#[derive(serde::Serialize)]
struct Placement {path:String,alt:String,id:String,after:usize}

struct Input {
    title:String, body:String, blocks:Vec<Block>, cover_id:String, placements:Vec<Placement>,
    media:BTreeMap<String,(&'static str,Vec<u8>)>, digest:String, stream:bool,
}

fn compile(request:&Request)->ApiResult<Input> {
    if request.markdown.len()>128*1024||request.files.len()>25{return Err(bad("正文或图片数量超出工作台限制"));}
    let markdown=request.markdown.trim_start_matches('\u{feff}').replace("\r\n","\n");
    let mut lines=markdown.trim_start_matches('\n').split_inclusive('\n').peekable();
    let title=lines.next().and_then(|l|l.strip_prefix("# ")).map(str::trim)
        .filter(|x|!x.is_empty()).ok_or_else(||bad("首行请用 # 标题，随后只交发布正文"))?.to_owned();
    crate::content_gates::validate_x_article_title(&title).map_err(|msg|bad(&msg))?;
    if lines.peek().is_some_and(|x|x.trim().is_empty()){lines.next();}
    let mut body=String::new();
    let mut marks=Vec::new();
    let mut previous_blank=true;
    while let Some(line)=lines.next() {
        let trimmed=line.trim();
        if trimmed.contains("![") {
            let (alt,path)=trimmed.strip_prefix("![").and_then(|s|s.strip_suffix(')'))
                .and_then(|s|s.split_once("](")).ok_or_else(||bad("配图必须另起一行：![图注](相对路径)，前后各留空行"))?;
            if !previous_blank||!lines.peek().is_none_or(|next|next.trim().is_empty()) {
                return Err(bad("配图前后各留一空行，不能把图片写在段落或列表项中"));
            }
            if !relative(path)||alt.chars().count()>300{return Err(bad("配图路径非法或图注过长；只允许稿件目录内的相对文件名"));}
            let prefix=blocks(&body).map_err(|_|bad("每张正文图须跟在一个正文块后面，且此前正文须可保真导入"))?;
            if marks.last().is_some_and(|(_,_,prior):&(_,_,Vec<Block>)|prior.len()>=prefix.len()){
                return Err(bad("每张正文图须跟在一个不同的正文块后面"));
            }
            marks.push((path.to_owned(),alt.to_owned(),prefix));
            lines.next();
            previous_blank=true;
            continue;
        }else{body.push_str(line);}
        previous_blank=trimmed.is_empty();
    }
    crate::content_gates::validate_no_verification_tags(&title,&body,None).map_err(|msg|bad(&msg))?;
    let shape=blocks(&body)?;
    if marks.iter().any(|(_,_,prefix)|!shape.starts_with(prefix)){return Err(bad("图片切开了正文结构，无法保持原图位"));}
    if !relative(&request.cover)||marks.len()>24{return Err(bad("封面路径不合法或正文图超过 24 张"));}
    let mut all=BTreeSet::from([request.cover.as_str()]);
    for (path,_,_) in &marks {if !all.insert(path){return Err(bad("封面和正文图必须各用一个文件，不能重复引用"));}}
    let mut assets=BTreeMap::new();
    let mut media=BTreeMap::new();
    for path in &all {
        let encoded=request.files.get(*path).ok_or_else(||bad(&format!("缺图：{path}")))?;
        if encoded.len().div_ceil(4)*3>MAX_IMAGE+2{return Err(bad(&format!("图片超过 4 MB：{path}")));}
        let bytes=STANDARD.decode(encoded).map_err(|_|bad(&format!("图片无法解码：{path}")))?;
        let mime=layout::image_type(&bytes).filter(|_|bytes.len()<=MAX_IMAGE).ok_or_else(||bad(&format!("图片格式或大小无效：{path}（仅 PNG、JPEG、WebP）")))?;
        let id=format!("{:x}",Sha256::digest(&bytes));
        if media.insert(id.clone(),(mime,bytes)).is_some(){return Err(bad("不同文件名指向了同一张图，请检查图序"));}
        assets.insert(*path,id);
    }
    if all.len()!=request.files.len(){return Err(bad("交稿包含未在正文或封面引用的图片"));}
    let cover_id=assets[request.cover.as_str()].clone();
    let placements=marks.iter().map(|(path,alt,prefix)|Placement{path:path.clone(),alt:alt.clone(),id:assets[path.as_str()].clone(),after:prefix.len()}).collect::<Vec<_>>();
    let stream=!placements.is_empty()&&placements.iter().all(|m|{
        let k=shape[m.after-1].kind;
        !shape[m.after-1].text.is_empty()&&m.after<shape.len()&&!(matches!(k,"ul"|"ol")&&shape[m.after].kind==k)
    });
    if let Some(copy)=request.quote_copy.as_deref(){
        if copy.trim().is_empty()||copy.chars().count()>2500||copy.contains('\r')||
            copy.chars().any(|c|c.is_control()&&!matches!(c,'\n'|'\t')){
            return Err(bad("quote 钩帖文案须为 2500 字符以内的非空纯文本"));
        }
    }
    let digest=format!("{:x}",Sha256::digest(serde_json::to_vec(&json!([title,body,cover_id,
        placements.iter().map(|p|(&p.id,p.after,&p.alt)).collect::<Vec<_>>(),request.quote_copy])).map_err(anyhow::Error::from)?));
    Ok(Input{title,body,blocks:shape,cover_id,placements,media,digest,stream})
}

pub(crate) async fn import(State(app):State<Arc<App>>,Path((day,fact)):Path<(String,String)>,h:HeaderMap,
    Json(request):Json<Request>)->ApiResult<Json<Value>> {
    same_host(&app,&h)?;valid_day(&day)?;
    if fact.is_empty()||fact.len()>64||!fact.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'-')||request.expected_revision<0{
        return Err(bad("稿号或原版本不合法"));
    }
    let input=compile(&request)?;
    let result=|rev:Option<i64>,reused:bool,registered:bool|Json(json!({"day":day,"fact":fact,"preview":request.preview,"revision":rev,"registered":registered,
        "unchanged":reused,"digest":input.digest,"title":input.title,"blocks":input.blocks,
        "cover":{"id":input.cover_id,"path":request.cover},"images":input.placements,"stream_eligible":input.stream,
        "quote_copy_chars":request.quote_copy.as_deref().map(|s|s.chars().count()).unwrap_or(0)}));
    if request.preview{return Ok(result(None,false,false));}
    let mut c=connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
    let rev:Option<i64>=tx.query_row("SELECT coalesce((SELECT max(v.rev) FROM draft_versions v
        WHERE v.day=d.day AND v.fact=d.fact AND v.channel=d.channel),0) FROM drafts d
        WHERE d.day=?1 AND d.fact=?2 AND d.channel='x_article' AND d.owner='X 长文编辑'",params![day,fact],|r|r.get(0)).optional().map_err(db)?;
    let rev=rev.ok_or_else(||invalid(StatusCode::NOT_FOUND,"请先在原长文工作单选择素材并建立本稿的草稿位"))?;
    let prior:Option<String>=tx.query_row("SELECT digest FROM article_markdown_imports WHERE day=?1 AND fact=?2 AND rev=?3",
        params![day,fact,rev],|r|r.get(0)).optional().map_err(db)?;
    if prior.as_deref()==Some(input.digest.as_str()){return Ok(result(Some(rev),true,true));}
    let target_layout=layout::Layout::article_markdown(input.cover_id.clone(),input.placements.iter().map(|p|(p.id.clone(),p.after,p.alt.clone())).collect(),request.quote_copy.clone());
    let identical=rev>0&&tx.query_row("SELECT EXISTS(SELECT 1 FROM draft_versions WHERE day=?1 AND fact=?2 AND channel='x_article'
        AND rev=?3 AND title=?4 AND body=?5)",params![day,fact,rev,input.title,input.body],|r|r.get::<_,bool>(0)).map_err(db)?&&
        target_layout==layout::Layout::read(&tx,&day,&fact,"x_article",rev)?;
    if request.expected_revision!=rev||rev>0&&prior.is_none()&&!identical{return Err(conflict("稿版已变化或该版不是文件导入稿；未覆盖，请在原单核版本"));}
    let locked:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM draft_reviews WHERE day=?1 AND fact=?2 AND channel='x_article' AND rev=?3
       UNION ALL SELECT 1 FROM role_work_packages WHERE day=?1 AND fact=?2 AND channel='x_article' AND rev=?3
       UNION ALL SELECT 1 FROM firefox_article_work WHERE day=?1 AND fact=?2
       UNION ALL SELECT 1 FROM firefox_draft_create_journal j JOIN role_work w ON w.id=j.task
          WHERE w.day=?1 AND w.fact=?2)",params![day,fact,rev],|r|r.get(0)).map_err(db)?;
    if locked{return if identical{Ok(result(Some(rev),true,false))}else{Err(conflict("该稿已交接、审核或进入装版，不能从导入入口替换现版"))};}
    if identical {
        for (id,(mime,bytes)) in &input.media {
            let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM local_media WHERE day=?1 AND fact=?2 AND id=?3 AND mime=?4 AND bytes=?5)",
                params![day,fact,id,mime,bytes],|r|r.get(0)).map_err(db)?;
            if !exists{return Err(conflict("原版图片和交稿文件不一致，不登记、不补写"));}
        }
        tx.execute("INSERT INTO article_markdown_imports(day,fact,rev,digest) VALUES(?1,?2,?3,?4)",params![day,fact,rev,input.digest]).map_err(db)?;
        tx.commit().map_err(db)?;
        return Ok(result(Some(rev),true,true));
    }
    for (id,(mime,bytes)) in &input.media {
        tx.execute("INSERT OR IGNORE INTO local_media(day,fact,id,mime,bytes) VALUES(?1,?2,?3,?4,?5)",
            params![day,fact,id,mime,bytes]).map_err(db)?;
    }
    let next=rev+1;
    tx.execute("INSERT INTO draft_versions(day,fact,channel,rev,title,body,saved_at) VALUES(?1,?2,'x_article',?3,?4,?5,?6)",
        params![day,fact,next,input.title,input.body,chrono::Utc::now().to_rfc3339()]).map_err(db)?;
    target_layout.save(&tx,&day,&fact,"x_article",next)?;
    tx.execute("INSERT INTO article_markdown_imports(day,fact,rev,digest) VALUES(?1,?2,?3,?4)",params![day,fact,next,input.digest]).map_err(db)?;
    tx.commit().map_err(db)?;
    Ok(result(Some(next),false,true))
}
