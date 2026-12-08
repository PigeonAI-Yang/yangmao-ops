import io
p = r"J:\PigeonYang\yangmao-ops\src\main.rs"
s = io.open(p, encoding="utf-8").read()

# mod 注册(跟在 article_transport 后)
a1 = "mod article_transport;"
b1 = "mod article_transport;\nmod x_post_metrics;"
assert s.count(a1) == 1, "mod anchor"
s = s.replace(a1, b1, 1)

# schema 注册
a2 = "    article_transport::schema(&c)?;"
b2 = "    article_transport::schema(&c)?;\n    x_post_metrics::schema(&c)?;"
assert s.count(a2) == 1, "schema anchor"
s = s.replace(a2, b2, 1)

# 路由:POST apply + GET read
a3 = '.route("/api/days/:date/x-list-intake",get(morning_round::x_lists::intake_read))'
b3 = a3 + '\n                .route("/api/x-post-metrics",axum::routing::post(x_post_metrics::apply))\n                .route("/api/days/:date/x-post-metrics",get(x_post_metrics::read))'
assert s.count(a3) == 1, "route anchor"
s = s.replace(a3, b3, 1)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("main.rs wired")
