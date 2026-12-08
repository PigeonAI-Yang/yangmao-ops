path=r'target/x-thread-transport-20261201/src/main.rs'
src=open(path,encoding='utf-8').read()

# 1) mod 声明(与 article_transport 同组)
old='mod x_thread;'
assert old in src
src=src.replace(old,'mod x_thread;\nmod x_thread_transport;',1)

# 2) schema 注册
anchor='x_thread::schema(&c)?;'
assert anchor in src
src=src.replace(anchor,anchor+'\n    x_thread_transport::schema(&c)?;',1)

# 3) 路由(与 article-transport 同形)
anchor2='.route("/api/article-transport/media/:date/:fact/:id",get(article_transport::media))'
assert anchor2 in src
src=src.replace(anchor2,anchor2+'\n        .route("/api/x-thread-transport",axum::routing::post(x_thread_transport::apply))\n        .route("/api/x-thread-transport/media/:date/:fact/:id",get(x_thread_transport::media))',1)
open(path,'w',encoding='utf-8').write(src)
print('main.rs wired')
