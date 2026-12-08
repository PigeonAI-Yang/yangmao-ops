exe = open("state/runtime/workbench/yangmao-ops.exe","rb").read()
# probe strings unique-ish to each candidate lineage
tests = {
  # in coverage tree only?
  "不能在其他标签或已有停点时重绑配图": "rebind-guard",
  # check which cap of rescan logic, article precedence error
  "请用声明有序多图能力的扩展回读该单": "ordered-cap-gate",
  "排队单原样保留": "switch-pause-semantics",
  # manual_x atomic release
  "找不到这位负责人已签收的唯一短帖交付单": "atomic-release",
  # newer versions?
  "请在 Chrome 扩展管理页重载原扩展": "ext-reload-hint",
  # pacing panel
  "关注采样节奏": "pacing-panel",
  # thread transport
  "x-thread-transport": "thread-transport",
  # metrics
  "x_post_metrics_jobs": "metrics",
  # bili account identity fix (today 04:27 work)
  "video_bili_chrome": "bili",
}
for s, label in tests.items():
    print(exe.count(s.encode("utf8")), label, "|", s[:30])
