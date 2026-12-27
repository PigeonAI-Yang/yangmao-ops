"""固定工作台入口：原位 Markdown + 稿件目录内的图片。"""
import argparse
import base64
import hashlib
import html
import json
import re
import sys
from datetime import date
from pathlib import Path, PurePosixPath
from urllib import error, request

LIMIT = 4 * 1024 * 1024
IMAGE = re.compile(r'^!\[([^\]\n]*)\]\(([^)\n]+)\)$')


def read_bundle(markdown: Path, cover: str):
    root = markdown.resolve(strict=True).parent
    if markdown.stat().st_size > 128 * 1024:
        raise ValueError('Markdown 正文超过 128 KB。')
    body = markdown.read_bytes().decode('utf-8-sig')
    names = [cover]
    for line in body.splitlines():
        if '![' not in line:
            continue
        match = IMAGE.fullmatch(line.strip())
        if not match:
            raise ValueError('配图须另起一行：![图注](相对路径)。')
        names.append(match[2])
    if len(names) != len(set(names)) or len(names) > 25:
        raise ValueError('图片引用重复，或正文图超过 24 张。')
    files = {}
    total = 0
    for name in names:
        parts = name.split('/')
        if not name or len(name.encode()) > 240 or any(
            not p or p in ('.', '..') or p.strip() != p or p.endswith('.') or
            not all(c.isalnum() or c in ' ._-' for c in p) for p in parts
        ):
            raise ValueError(f'非法图片路径：{name}。只接受稿件目录内相对路径。')
        try:
            file = (root / PurePosixPath(name)).resolve(strict=True)
        except FileNotFoundError:
            raise ValueError(f'缺图：{name}') from None
        if not file.is_relative_to(root) or not file.is_file():
            raise ValueError(f'图片不在稿件目录内：{name}')
        size = file.stat().st_size
        total += size
        if not 0 < size <= LIMIT or total > 23 * 1024 * 1024:
            raise ValueError(f'图片过大或空文件：{name}。单图 4 MB，合计 23 MB。')
        data = file.read_bytes()
        if len(data) != size:
            raise ValueError(f'读取时图片在变化：{name}')
        if data.startswith(b'\x89PNG\r\n\x1a\n'):
            mime = 'image/png'
        elif data.startswith(b'\xff\xd8\xff'):
            mime = 'image/jpeg'
        elif data[:4] == b'RIFF' and data[8:12] == b'WEBP':
            mime = 'image/webp'
        else:
            raise ValueError(f'图片格式无效：{name}。接受 PNG、JPEG、WebP。')
        files[name] = (mime, data)
    return body, files


def api(args, suffix, method, data=None):
    base = f'http://127.0.0.1:{args.port}'
    payload = None if data is None else json.dumps(data, ensure_ascii=False).encode()
    url = f'{base}/api/days/{args.day}' + ('/' + suffix if suffix else '')
    post = request.Request(url, data=payload, method=method,
                           headers={'Content-Type': 'application/json', 'Origin': base})
    client = request.build_opener(request.ProxyHandler({}))
    try:
        with client.open(post, timeout=25) as res:
            return json.load(res)
    except error.HTTPError as exc:
        raw = exc.read(4096).decode(errors='replace')
        try:
            raw = json.loads(raw).get('error', raw)
        except ValueError:
            pass
        raise ValueError(f'工作台未导入（{exc.code}）：{raw}') from None


def plan_draft(args):
    offset = 0
    while True:
        page = api(args, f'creative-plan?offset={offset}', 'GET')
        rows = page['items']
        item = next((row for row in rows if row['plan_item_id'] == args.plan), None)
        if item:
            break
        offset += len(rows)
        if not rows or offset >= page['page']['total'] or page['page']['offset'] != offset - len(rows):
            raise ValueError('当日清单没有指定行。')
    if (item.get('withdrawn') or item.get('superseded_by') or item.get('carrier') != 'X'
            or item.get('format') != '长文' or item['plan_item_version'] != args.plan_version
            or args.source_key not in item['materials']):
        raise ValueError('清单行与本稿的渠道、长文格式、素材或版本不符。')
    draft = item.get('draft')
    if draft:
        if draft['channel'] != 'x_article' or not re.fullmatch(r'[A-Za-z0-9-]{1,64}', draft['fact']):
            raise ValueError('清单已有其他渠道或无效的稿件绑定。')
        existing = next((r for r in api(args, '', 'GET')['drafts']
                         if r['channel'] == 'x_article' and r['fact'] == draft['fact']), None)
        if not existing or (existing.get('slot_source') or {}).get('source_key') != args.source_key:
            raise ValueError('原长文稿位与所选素材不一致，停止交稿。')
        return draft['fact']
    if args.revision:
        raise ValueError('这条清单还没有稿件，当前版本应为 0。')
    if args.preview:
        return 'PREVIEW'
    source_day = date.fromisoformat(args.source_key.split('-')[1]).isoformat()
    slot = api(args, 'draft-slots', 'PUT', dict(channel='x_article', source_day=source_day,
               source_key=args.source_key, plan_item_id=args.plan, plan_item_version=args.plan_version))
    key = slot['key']
    if not re.fullmatch(r'D-[0-9]{8}-[0-9]+', key):
        raise ValueError('工作台没有返回独立稿号，须核对原清单。')
    return key


def read_hook(args):
    path = args.hook
    if path is None:
        for name in ('quote-copy.txt', 'hook-x.txt'):
            candidate = args.markdown.resolve(strict=True).parent / name
            if candidate.is_file():
                path = candidate
                break
    if path is None:
        return None
    text = path.read_bytes().decode('utf-8-sig').replace('\r\n', '\n').strip()
    if not text or len(text) > 2500 or '\r' in text or any(ord(c) < 32 and c not in '\n\t' for c in text):
        raise ValueError('quote 钩帖文案须为 2500 字符以内的非空纯文本。')
    return text


def call(args, body, files, quote_copy):
    payload = {'markdown': body, 'cover': args.cover,
               'files': {name: base64.b64encode(data).decode() for name, (_, data) in files.items()},
               'expected_revision': args.revision, 'preview': args.preview}
    if quote_copy is not None:
        payload['quote_copy'] = quote_copy
    return api(args, f'drafts/{args.draft}/x_article/markdown', 'POST', payload)


def rendered_block(block):
    text = block['text'].encode('utf-16-le')
    safe = lambda a, b: html.escape(text[a * 2:b * 2].decode('utf-16-le'))
    pos = 0
    pieces = []
    stack = []
    for mark in block.get('marks', []):
        a, b = mark['start'], mark['end']
        while stack and a >= stack[-1][0]:
            end, tag = stack.pop()
            pieces.extend((safe(pos, end), f'</{tag}>'))
            pos = end
        pieces.append(safe(pos, a))
        kind = mark['kind']
        if kind in ('em', 'strong', 'code'):
            pieces.append(f'<{kind}>')
            stack.append((b, kind))
        elif kind == 'link':
            pieces.append(f'<a href="{html.escape(mark["href"], quote=True)}">')
            stack.append((b, 'a'))
        pos = a
    while stack:
        end, tag = stack.pop()
        pieces.extend((safe(pos, end), f'</{tag}>'))
        pos = end
    pieces.append(safe(pos, len(text)//2))
    return ''.join(pieces)


def preview(packet, files, path):
    def figure(asset, kind):
        mime, data = files[asset['path']]
        if hashlib.sha256(data).hexdigest() != asset['id']:
            raise ValueError('图片指纹和工作台回执不一致。')
        alt = html.escape(asset.get('alt', ''), quote=True)
        return f'<figure class="{kind}"><img alt="{alt}" src="data:{mime};base64,{base64.b64encode(data).decode()}"></figure>'

    heading = html.escape(packet['title'])
    rows = [f'<h1>{heading}</h1>', figure(packet['cover'], 'cover')]
    positions = {item['after']: item for item in packet['images']}
    group = None
    for i, block in enumerate(packet['blocks'], start=1):
        kind = block['kind']
        content = rendered_block(block)
        if group and group != kind:
            rows.append(f'</{group}>')
            group = None
        if kind in ('ol', 'ul'):
            if not group:
                rows.append(f'<{kind}>')
                group = kind
            rows.append(f'<li data-block="{i}">{content}</li>')
        elif kind == 'hr':
            rows.append(f'<hr data-block="{i}">')
        else:
            rows.append(f'<{kind} data-block="{i}">{content}</{kind}>')
        if i in positions:
            if group:
                rows.append(f'</{group}>')
                group = None
            rows.append(figure(positions[i], 'inline'))
    if group:
        rows.append(f'</{group}>')
    revision = f"rev{packet['revision']}" if packet['revision'] else '仅预览'
    rows.append(f'<footer>{html.escape(packet["day"])} / {html.escape(packet["fact"])} / {revision}<br>{packet["digest"]}</footer>')
    style = 'body{font:18px/1.68 system-ui;margin:0 auto;max-width:760px;padding:1rem 1.5rem;color:#18202a}img{max-width:100%;height:auto}figure{margin:2rem 0}p,li,footer{white-space:pre-wrap;overflow-wrap:anywhere}footer{border-top:1px solid #ccc;color:#555;font-size:13px}code{background:#f1f3f5}h1{line-height:1.2}'
    markup = f'<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><title>{heading}</title><style>{style}</style><main>'+'\n'.join(rows)+'</main>'
    with path.open('x', encoding='utf-8', newline='\n') as f:
        f.write(markup)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--day', required=True, help='原工作单业务日 YYYY-MM-DD')
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--draft', help='原工作单草稿号，例如 D-YYYYMMDD-0001')
    target.add_argument('--plan', help='按该业务日已有的 X 长文清单行定位稿号')
    target.add_argument('--inventory', help='从库存条目生成原生清单行；填库存目录名，例如 diagram-design')
    parser.add_argument('--plan-version', type=int, help='交稿对应的清单行版本')
    parser.add_argument('--source-key', help='清单引用的原素材卡号')
    parser.add_argument('--revision', required=True, type=int, help='原工作台当前版，空稿位填 0')
    parser.add_argument('--markdown', required=True, type=Path)
    parser.add_argument('--cover', required=True, help='相对于 Markdown 目录的封面路径')
    parser.add_argument('--hook', type=Path, help='quote 钩帖文案；缺省自动读取 Markdown 同目录 quote-copy.txt 或 hook-x.txt')
    parser.add_argument('--html', required=True, type=Path, help='新的本地预览文件路径')
    parser.add_argument('--preview', action='store_true', help='只生成预览，不入库')
    parser.add_argument('--port', type=int, default=8774)
    args = parser.parse_args()
    if args.inventory is not None:
        if (not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,63}', args.inventory)
                or not re.fullmatch(r'[CP]-[0-9]{8}-[0-9]+', args.source_key or '')
                or args.plan_version is not None or args.revision != 0 or not args.preview):
            raise ValueError('库存转清单须提供库存目录名、原素材号、--revision 0 和 --preview。')
        row_path = args.html.with_suffix('.plan.json')
        if row_path.exists() or row_path == args.html:
            raise ValueError('库存清单文件已存在或与预览文件同名。')
        args.draft = 'PREVIEW'
    elif args.plan is not None:
        if not (args.plan and args.plan_version and args.plan_version > 0 and re.fullmatch(r'[CP]-[0-9]{8}-[0-9]+', args.source_key or '')):
            raise ValueError('按清单交稿须提供清单版本和原素材卡号。')
    elif args.plan_version is not None or args.source_key is not None:
        raise ValueError('清单版本和素材卡号只能与 --plan 合用。')
    if not (str(date.fromisoformat(args.day)) == args.day and (args.plan or re.fullmatch(r'[A-Za-z0-9-]{1,64}', args.draft))
            and args.revision >= 0 and 1 <= args.port <= 65535):
        raise ValueError('请核对原业务日、稿号、版本和本机端口。')
    if args.html.exists() or not args.html.parent.is_dir():
        raise ValueError('请提供不存在的新预览文件，且父目录应已存在。')
    body, files = read_bundle(args.markdown, args.cover)
    quote_copy = read_hook(args)
    if args.plan:
        args.draft = plan_draft(args)
    packet = call(args, body, files, quote_copy)
    preview(packet, files, args.html)
    if args.inventory:
        item = dict(request_key=f'inventory-{args.source_key}-{args.inventory}',
                    carrier='X', section='X', format='长文', title=packet['title'],
                    materials=[args.source_key])
        with row_path.open('x', encoding='utf8') as out:
            json.dump({'items': [item]}, out, ensure_ascii=False, indent=2)
            out.write('\n')
        print(f'已生成每日清单接口可接收的条目（尚未提交）：{row_path}')
    label = '只预览，未入库' if args.preview else ('复用原版' if packet['unchanged'] else '已存新草稿版')
    revision = 'rev'+str(packet['revision']) if packet['revision'] else '预览'
    print(f"{label}：{packet['fact']} / {revision}")
    print(f"正文 {len(packet['blocks'])} 块，封面 1 张，正文图 {len(packet['images'])} 张，图位 {[m['after'] for m in packet['images']]}，quote 钩帖 {packet.get('quote_copy_chars', 0)} 字符。")
    print(f"内容指纹 {packet['digest']}\n本地预览：{args.html.resolve()}")


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError) as e:
        print(e, file=sys.stderr)
        sys.exit(1)
