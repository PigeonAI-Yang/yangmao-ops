import io
p=r'src/x_thread.rs'
s=io.open(p,encoding='utf-8').read()

# 1) Make key helpers crate-visible (no behavior change)
for a,b in [
    ('fn release(c: &Connection, day: &str, task: i64, id: i64) -> ApiResult<Release> {',
     'pub(crate) fn release(c: &Connection, day: &str, task: i64, id: i64) -> ApiResult<Release> {'),
]:
    assert a in s, a[:60]
    s=s.replace(a,b,1)

# struct Release needs field access from transport: expose fields
old='''struct Release {
    id: i64,
    rev: i64,
    source_task: i64,
    source_seq: i64,
    publisher: String,
    approved: String,
    opens: String,
    closes: String,
    superseded: bool,
}'''
assert old in s
new='''pub(crate) struct Release {
    pub(crate) id: i64,
    pub(crate) rev: i64,
    pub(crate) source_task: i64,
    pub(crate) source_seq: i64,
    pub(crate) publisher: String,
    pub(crate) approved: String,
    pub(crate) opens: String,
    pub(crate) closes: String,
    pub(crate) superseded: bool,
}'''
s=s.replace(old,new,1)

old='''struct Role {
    fact: String,
    publisher: String,
    dispatcher: String,
    state: String,
}'''
assert old in s
new='''pub(crate) struct Role {
    pub(crate) fact: String,
    pub(crate) publisher: String,
    pub(crate) dispatcher: String,
    pub(crate) state: String,
}'''
s=s.replace(old,new,1)

old='''fn role(c: &Connection, day: &str, task: i64) -> ApiResult<Role> {'''
assert old in s
s=s.replace(old,'pub(crate) fn role(c: &Connection, day: &str, task: i64) -> ApiResult<Role> {',1)

old='''fn time(value: &str) -> ApiResult<DateTime<FixedOffset>> {'''
assert old in s
s=s.replace(old,'pub(crate) fn time(value: &str) -> ApiResult<DateTime<FixedOffset>> {',1)

io.open(p,'w',encoding='utf-8',newline='\n').write(s)
print('visibility patch ok')
