"""固定工作台入口：长文文件交付包一键导入 x_article 稿位。

交付包目录（`longreads/<业务日>/<slug>/`）：

```text
FINAL-TEXT.md            首行 `# 标题`；正文图 `![图注](images/…)` 独占一行
cover/cover-21x9.png     X 长文封面（也接受同规格 jpg / jpeg / webp）
images/                  正文图
hook-x.txt               quote 钩帖文案；缺省回退同目录 quote-copy.txt
```

只调用工作台本机 HTTP API（与 `article-markdown.py` 同一套同源 Origin
头）：`PUT /api/days/<day>/draft-slots` 定稿位、`POST
/api/days/<day>/drafts/<fact>/x_article/markdown` 写正文与图、并生成本地
HTML 预览。脚本不直连数据库，也不签审、不装版、不排期。
"""
import argparse
import importlib.util
import re
import sys
from datetime import date
from pathlib import Path

DEFAULT_ROOT = Path('J:/PigeonYang/yangmao-assets/longreads')
COVER_NAME = 'cover-21x9'
COVER_EXTS = ('png', 'jpg', 'jpeg', 'webp')
HOOK_NAMES = ('hook-x.txt', 'quote-copy.txt')


def sibling(name: str):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), Path(__file__).with_name(name))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# 与 article-markdown.py 共用同一套读写：不复制格式规则，也不另开后门。
am = sibling('article-markdown.py')


def delivery_root(args) -> Path:
    if args.dir is not None:
        if args.slug is not None:
            raise ValueError('--dir 与 --slug 只能二选一。')
        root = args.dir
    else:
        if not args.slug:
            raise ValueError('请给 --dir 交付包目录，或给 --slug 以在 --root/<业务日>/ 下定位。')
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}', args.slug):
            raise ValueError('选项 --slug 只能填交付包目录名。')
        root = args.root / args.day / args.slug
    try:
        resolved = root.resolve(strict=True)
    except FileNotFoundError:
        raise ValueError(f'交付包目录不存在：{root}') from None
    if not resolved.is_dir():
        raise ValueError(f'交付包路径不是目录：{resolved}')
    return resolved


def find_cover(root: Path) -> str:
    found = [f'cover/{COVER_NAME}.{ext}' for ext in COVER_EXTS
             if (root / 'cover' / f'{COVER_NAME}.{ext}').is_file()]
    if not found:
        raise ValueError('交付包缺封面：需要 cover/cover-21x9.png（或同规格 jpg / jpeg / webp）。')
    if len(found) > 1:
        raise ValueError('交付包有多个候选封面：' + '、'.join(found) + '；只留一张再导入。')
    return found[0]


def find_hook(root: Path, override) -> Path:
    if override is not None:
        if not override.is_file():
            raise ValueError(f'quote 钩帖文案不是文件：{override}')
        return override
    for name in HOOK_NAMES:
        candidate = root / name
        if candidate.is_file():
            return candidate
    raise ValueError('交付包缺 quote 钩帖文案：hook-x.txt（或 quote-copy.txt）必须存在；'
                     '缺钩帖的审定版不能排期，也不从导入入口带过。')


def plan_items(args):
    offset = 0
    while True:
        page = am.api(args, f'creative-plan?offset={offset}', 'GET')
        rows = page['items']
        yield from rows
        offset += len(rows)
        if not rows or offset >= page['page']['total'] or page['page']['offset'] != offset - len(rows):
            return


def external_plan_row(args):
    """无卡 mode="external" 长文的清单行：显式指认，或当日唯一无卡长文行。"""
    if args.plan is not None:
        if args.plan_version is None:
            raise ValueError('给 --plan 时须同时给 --plan-version。')
        return args.plan, args.plan_version
    rows = [row for row in plan_items(args)
            if row.get('carrier') == 'X' and row.get('format') == '长文'
            and not row.get('withdrawn') and not row.get('superseded_by')
            and not (row.get('materials') or [])]
    if len(rows) != 1:
        raise ValueError(f'当日无卡「X / 长文」清单行有 {len(rows)} 条，无法唯一确定；'
                         '请用 --plan 与 --plan-version 指认原清单行。')
    row = rows[0]
    if row.get('draft'):
        raise ValueError('该无卡清单行已有稿件；续交请改用 --draft <稿号> --revision <当前版本>。')
    return row['plan_item_id'], row['plan_item_version']


def external_draft(args) -> str:
    if args.revision:
        raise ValueError('无卡外部来源铸槽只接受 --revision 0。')
    plan_item_id, plan_item_version = external_plan_row(args)
    if args.preview:
        return 'PREVIEW'
    slot = am.api(args, 'draft-slots', 'PUT', dict(
        channel='x_article', mode='external',
        source_kind=args.external_source_kind, source_ref=args.external_source_ref,
        plan_item_id=plan_item_id, plan_item_version=plan_item_version))
    key = slot['key']
    if not re.fullmatch(r'D-[0-9]{8}-[0-9]+', key):
        raise ValueError('工作台没有返回独立稿号，须核对原清单。')
    return key


def resolve_target(args, external: bool) -> str:
    if args.draft is not None:
        return args.draft
    if external:
        return external_draft(args)
    # 有卡长文沿用 article-markdown.py 的清单核对与空槽复用规则。
    return am.plan_draft(args)


def validate(args, external: bool) -> None:
    if args.draft is not None:
        if (args.plan is not None or args.plan_version is not None
                or args.source_key is not None or external):
            raise ValueError('--draft 不能与 --plan / --plan-version / --source-key 或外部来源参数合用。')
        if not re.fullmatch(r'[A-Za-z0-9-]{1,64}', args.draft):
            raise ValueError('稿号只能由字母、数字和连字符组成。')
    elif external:
        if not (args.external_source_kind and args.external_source_ref):
            raise ValueError('无卡外部来源须同时给 --external-source-kind 与 --external-source-ref。')
        if args.source_key is not None:
            raise ValueError('无卡外部来源不能带 --source-key：外部来源不是素材卡。')
        if args.plan is None and args.plan_version is not None:
            raise ValueError('--plan-version 只能与 --plan 合用。')
        if args.revision:
            raise ValueError('无卡外部来源铸槽只接受 --revision 0。')
    elif not (args.plan and args.plan_version and args.plan_version > 0
              and re.fullmatch(r'[CP]-[0-9]{8}-[0-9]+', args.source_key or '')):
        raise ValueError('有卡长文按清单交稿须给 --plan、--plan-version 与 --source-key；'
                         '无卡长文改给 --external-source-kind 与 --external-source-ref。')
    if not (str(date.fromisoformat(args.day)) == args.day and args.revision >= 0
            and 1 <= args.port <= 65535):
        raise ValueError('请核对原业务日、版本和本机端口。')
    if args.html.exists() or not args.html.parent.is_dir():
        raise ValueError('请提供不存在的新预览文件，且父目录应已存在。')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--day', required=True, help='原工作单业务日 YYYY-MM-DD')
    parser.add_argument('--dir', type=Path, help='长文文件交付包目录，例如 J:/.../longreads/<业务日>/<slug>')
    parser.add_argument('--slug', help='交付包目录名；与 --root、--day 一起定位')
    parser.add_argument('--root', type=Path, default=DEFAULT_ROOT,
                        help=f'长文交付包根目录（缺省 {DEFAULT_ROOT}）')
    parser.add_argument('--draft', help='原工作单草稿号，例如 D-YYYYMMDD-0001')
    parser.add_argument('--plan', help='按该业务日已有的 X 长文清单行定位稿号')
    parser.add_argument('--plan-version', type=int, help='交稿对应的清单行版本')
    parser.add_argument('--source-key', help='有卡清单行引用的原素材卡号')
    parser.add_argument('--external-source-kind', help='无卡直出来源类型；与 --external-source-ref 合用')
    parser.add_argument('--external-source-ref', help='无卡直出来源引用或 URL')
    parser.add_argument('--revision', type=int, default=0, help='原工作台当前版；新空稿位填 0')
    parser.add_argument('--hook', type=Path, help='quote 钩帖文案；缺省读交付包 hook-x.txt 或 quote-copy.txt')
    parser.add_argument('--html', required=True, type=Path, help='新的本地预览文件路径')
    parser.add_argument('--preview', action='store_true', help='只生成预览，不入库')
    parser.add_argument('--port', type=int, default=8774)
    args = parser.parse_args()
    # 卡号口径与工作台一致：去掉首尾空白后再校对与发送，清单 materials 里的是
    # 无空格编号，粘贴来的带空白卡号不该改变判定。
    if args.source_key is not None:
        args.source_key = args.source_key.strip()
    external = args.external_source_kind is not None or args.external_source_ref is not None
    validate(args, external)
    root = delivery_root(args)
    args.markdown = root / 'FINAL-TEXT.md'
    if not args.markdown.is_file():
        raise ValueError(f'交付包缺 FINAL-TEXT.md：{args.markdown}')
    args.cover = find_cover(root)
    args.hook = find_hook(root, args.hook)
    body, files = am.read_bundle(args.markdown, args.cover)
    quote_copy = am.read_hook(args)
    if not quote_copy:
        raise ValueError('交付包缺 quote 钩帖文案：hook-x.txt（或 quote-copy.txt）必须存在且非空。')
    args.draft = resolve_target(args, external)
    packet = am.call(args, body, files, quote_copy)
    am.preview(packet, files, args.html)
    label = '只预览，未入库' if args.preview else ('复用原版' if packet['unchanged'] else '已存新草稿版')
    revision = 'rev' + str(packet['revision']) if packet['revision'] else '预览'
    print(f'交付包：{root}')
    print(f"{label}：{packet['fact']} / {revision}")
    print(f"正文 {len(packet['blocks'])} 块，封面 1 张，正文图 {len(packet['images'])} 张，"
          f"图位 {[m['after'] for m in packet['images']]}，quote 钩帖 {packet.get('quote_copy_chars', 0)} 字符。")
    print(f"内容指纹 {packet['digest']}\n本地预览：{args.html.resolve()}")
    print('下一步仍是原长文工作单的审核、approve_layout 与原发布单排期；导入本身不签审、不排期。')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError) as e:
        print(e, file=sys.stderr)
        sys.exit(1)
