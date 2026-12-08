# -*- coding: utf-8 -*-
import io
path = 'target/x-thread-transport-20261201/src/x_thread_transport.rs'
src = io.open(path, encoding='utf-8').read()

# Fix 1: real column name is `opened`, not `opens`
old_sql = '''"SELECT r.id,r.rev,r.task,r.opens,r.closes FROM x_thread_releases r
                 JOIN role_work w ON w.id=r.task
                 WHERE r.superseded_at IS NULL AND w.state=\'claimed\'
                 AND julianday(r.opens)<=julianday(?1) AND julianday(r.closes)>julianday(?1)
                 ORDER BY r.opens,r.id",'''
new_sql = '''"SELECT r.id,r.rev,r.task,r.opened,r.closes FROM x_thread_releases r
                 JOIN role_work w ON w.id=r.task
                 WHERE r.superseded_at IS NULL AND w.state=\'claimed\'
                 AND julianday(r.opened)<=julianday(?1) AND julianday(r.closes)>julianday(?1)
                 ORDER BY r.opened,r.id",'''
assert src.count(old_sql) == 1, 'sql count %d' % src.count(old_sql)
src = src.replace(old_sql, new_sql)

# Fix 2: worker envelope needs day + actor (publisher of the release)
old_build = '''    let mut job = json!({"task":task,"action":action,"operation":operation,"packet":packet});'''
new_build = '''    // 派发信封给执行者的身份与时间同源于原单:publisher 是放行单记录的
    // 唯一可办人,配对扩展只能以这个身份回传命令——服务端在 command 再核
    // 一致,信封只是如实转告,不是新授权。day 供媒体取件与业务命令寻址。
    let actor: String = tx
        .query_row("SELECT publisher FROM x_thread_releases WHERE id=?1", [release_id], |r| r.get(0))
        .map_err(sql)?;
    let mut job = json!({"task":task,"day":day,"actor":actor,"action":action,"operation":operation,"packet":packet});'''
assert src.count(old_build) == 1, 'build count %d' % src.count(old_build)
src = src.replace(old_build, new_build)

io.open(path, 'w', encoding='utf-8', newline='\n').write(src)
print('patched')
