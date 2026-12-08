# compare worktree ui/short-queue-panel.tsx content against what's inside the deployed bundle (search distinctive strings)
bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
src = open("ui/short-queue-panel.tsx", encoding="utf8").read()
tests = {
  "deployed-has-sq-filters": "sq-filters" in bundle,
  "deployed-has-核对原帖": "核对原帖" in bundle,
  "deployed-has-未投出": "未投出" in bundle,
  "deployed-has-稿件与交接": "稿件与交接" in bundle,
  "deployed-has-重新放行就地更新授权并入队": "重新放行就地更新授权并入队" in bundle,
  "worktree-has-重新放行": "重新放行就地更新授权并入队" in src,
  "deployed-has-冻结旧版原文暂不可读": "冻结旧版原文暂不可读" in bundle,
  "worktree-has-冻结旧版": "冻结旧版原文暂不可读" in src,
}
for k, v in tests.items(): print(v, k)
print("bundle size:", len(bundle))
