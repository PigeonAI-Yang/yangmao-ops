## 长文交稿

在原长文工作单选择素材，沿正常入口建立或打开对应的草稿，记下**业务日、草稿号、当前版本**。一个新空稿的版本是 0。

已有当日 X 长文清单行时，也可以把下方命令中的 `--draft <稿号>` 换成 `--plan <清单行ID> --plan-version <清单行版本> --source-key <素材卡号>`。程序核对渠道、格式、素材和清单版本，从原行找回已绑定的稿件。首次交稿填 `--revision 0`；正式导入时由工作台分配独立稿号，加 `--preview` 则不会分配。此命令不会创建或签审清单行。

把发布正文保存为 `body.md`，首行用 `# 标题`。封面及正文图放在稿件同一目录或子目录。正文图的 Markdown 独占一行，前后各留一空行。图的位置就是插图行所在的位置，图注可以另留正文一行。交稿文件只放发布内容，把内部分工、落位说明和审校备注留在单独文件里。

```md
# 标题

图前的正文。

![图片说明](visuals/figure-01.png)

图后的正文。
```

运行一次固定命令（将尖括号内内容换成原单值，输出路径必须是一个新文件）：

```powershell
python -X utf8 J:/PigeonYang/yangmao-ops/scripts/article-markdown.py --day <业务日> --draft <稿号> --revision <当前版本> --markdown '<body.md的完整路径>' --cover visuals/cover.png --html '<新预览文件.html>'
```

只想看图文时加 `--preview`，工作台不写稿。正式导入后，把生成的 HTML 和工作台显示的**同一稿号、同一版**交给审稿人。预览页包含正文、封面、所有正文图和内容指纹，打开本地文件就能审，不需自己数段落、传 JSON 或重新配图。已正式交接、审核或进入装版的版本不能从此入口覆盖；同一份文件再交只返回原版本。要更新尚未交审的导入稿，填原工作台最新版本。

工作台只接受本稿目录下的相对图片路径；支持 PNG、JPEG、WebP。每张不超过 4 MB，命令单次合计不超过 23 MB。遇缺图、路径越界或修改了已冻结的稿版时，修正本地文件或走原岗裁断，不伪造新稿号。

审定后走原工作单的建稿、装版、私有预览和保存重开。新导入且符合图位要求的稿，仅在原工作单首次创建并绑定的新空草稿上走分段装版；既有草稿、有装版记录、无正文图、最后一张图在全文末尾或图位拆开同一列表的稿仍走原有路径。任何实际 X 控件或图位未核实，不自动重做。此入口不排期、不提交发布。

## 文件交付包一键导入

长文 T+1 流水线产出的交付包（`longreads/<业务日>/<slug>/`：`FINAL-TEXT.md` + `cover/cover-21x9.*` + `images/` + `hook-x.txt`）用同目录的另一支固定命令一次导入稿位：

```powershell
python -X utf8 scripts/article-delivery-import.py --day <业务日> --dir '<交付包目录>' --draft <稿号> --revision <当前版本> --html '<新预览文件.html>'
python -X utf8 scripts/article-delivery-import.py --day <业务日> --dir '<交付包目录>' --plan <清单行ID> --plan-version <清单行版本> --source-key <素材卡号> --html '<新预览文件.html>'
python -X utf8 scripts/article-delivery-import.py --day <业务日> --slug <交付包目录名> --external-source-kind <来源类型> --external-source-ref '<原始引用或URL>' --html '<新预览文件.html>'
```

第三条用于无卡（`mode:"external"`）长文：缺 `--plan` 时按当日唯一的无卡「X / 长文」清单行铸槽，不唯一或该行已绑稿件就拒绝，改用 `--draft` 或显式指认。有卡交稿的 `--source-key` 两端空白先去掉再与清单 `materials`（无空格 `P-` 编号）和 `PUT draft-slots` 的卡号口径对齐，粘来的带空白卡号不会变成 404 或「来源编号无效」。交付包缺封面、缺 `hook-x.txt`（回退 `quote-copy.txt`）或目录不对时，在调用任何 API 之前就非零退出。它与 `article-markdown.py` 共用同一套读取与校验，仍只走工作台 HTTP API：先 `PUT /api/days/:date/draft-slots`，再 `POST /api/days/:date/drafts/:fact/x_article/markdown`（`quote_copy` 取自交付包钩帖文件），最后生成本地预览。导入不签审、不装版、不排期。

审定并 `approve_layout` 之后，从未开始旧装版办理的稿件在原发布单用 `schedule_direct` 直接排期即可，不必先补旧装版、私有预览与重开核对；`schedule` 仍只服务已经办过旧装版的原 operation。两条路径都写同一条 `x_local_dispatch` 排期，到点由工作台业务时钟跑薄壳链并闭环 quote 钩帖，详见 [ARTICLE-WORKBENCH.md](../ARTICLE-WORKBENCH.md) 与 [skills/yangmao-workbench/references/publishing-and-video.md](../skills/yangmao-workbench/references/publishing-and-video.md)。
