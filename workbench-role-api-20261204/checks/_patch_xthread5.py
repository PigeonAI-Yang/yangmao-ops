path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()

# 1) observer_packet 的 parent_url 以意图台账记录为准(单一事实源)
old='''        "parent_url":(index>1).then(||parent_permalink(c,r.id,index)).flatten(),'''
new='''        "parent_url":(index>1).then(||recorded_parent(c,r.id,index)).flatten(),'''
assert old in src
src=src.replace(old,new,1)

old2='''fn parent_permalink(c: &Connection, release_id: i64, index: usize) -> Option<String> {
    c.query_row(
        "SELECT permalink FROM x_thread_segments WHERE release_id=?1 AND segment=?2",
        params![release_id, index - 1],
        |z| z.get::<_, Option<String>>(0),
    )
    .optional()
    .ok()
    .flatten()
    .flatten()
}'''
new2='''fn recorded_parent(c: &Connection, release_id: i64, index: usize) -> Option<String> {
    c.query_row(
        "SELECT parent_url FROM x_thread_segments WHERE release_id=?1 AND segment=?2",
        params![release_id, index],
        |z| z.get::<_, Option<String>>(0),
    )
    .optional()
    .ok()
    .flatten()
    .flatten()
}'''
assert old2 in src
src=src.replace(old2,new2,1)

# 2) ReplyObservation 结构 + BeginReply 变体:回复段与首段同构的实证换意图。
#    不把意图登记提前到派发时刻——浏览器没接活、没填好编辑器就不存在意图,
#    幽灵意图会把整串永久卡死在只对账。
obs_anchor='''fn segment_packet('''
obs='''#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReplyObservation {
    account: String,
    url: String,
    body: String,
    form: String,
    observed_at: String,
    tab_id: i64,
    document_id: String,
    media_ids: Vec<String>,
    image_count: usize,
    loaded_image_count: usize,
    upload_error: bool,
}

fn check_native_reply(o: &ReplyObservation, segment: &Segment, parent: &str, now: DateTime<Utc>) -> ApiResult<()> {
    let observed = time(&o.observed_at)?;
    let doc = o.document_id.as_bytes();
    if o.form != "thread_reply"
        || o.account != ACCOUNT
        || o.url != parent
        || o.tab_id < 0
        || !(doc.len() == 32 || doc.len() == 36)
        || !doc.iter().all(|b| b.is_ascii_hexdigit() || *b == b'-')
        || o.body != segment.body
        || o.media_ids != segment.media_ids
        || o.image_count != segment.media_ids.len()
        || o.loaded_image_count != segment.media_ids.len()
        || o.upload_error
        || observed < now - Duration::seconds(45)
        || observed > now + Duration::seconds(5)
    {
        return Err(no("回复段的账号、父帖页、正文或原图未核齐，未登记意图"));
    }
    Ok(())
}

fn segment_packet('''
assert obs_anchor in src
src=src.replace(obs_anchor,obs,1)

# 3) BeginReply 加进 Action 枚举(紧跟 BeginSegment 后)
enum_anchor='''    BeginSegment {
        actor: String,
        release_id: i64,
        index: usize,
    },'''
enum_new='''    BeginSegment {
        actor: String,
        release_id: i64,
        index: usize,
    },
    BeginReply {
        actor: String,
        release_id: i64,
        index: usize,
        revision: i64,
        fingerprint: String,
        observed: ReplyObservation,
    },'''
assert enum_anchor in src
src=src.replace(enum_anchor,enum_new,1)
open(path,'w',encoding='utf-8').write(src)
print('part A patched')
