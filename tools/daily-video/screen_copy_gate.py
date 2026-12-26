# -*- coding: utf-8 -*-
"""screen_copy_gate.py — 屏显完整文案层机器校验（站长 2026-12-09 定案）

规则（storyboard-assembly.md 一之三节）：
- 屏显文字必须逐行是签发稿 screen-captions.txt 原文行的组成部分，一字不压；
- 压缩/改写/自创词组即拒装；
- 被分镜引用的新闻块，其细节行单元必须在全片屏显中完整覆盖（整条漏掉=压缩）。

用法：assemble_daily.py build() 阶段 1 调用 validate_screen_copy(board, captions_path)。
"""
import json
import re
import unicodedata
from pathlib import Path

# 结构性字段豁免逐字校验：频道黄标、来源行、素材元数据
EXEMPT_KEYS = {"kicker", "sourceLine", "media", "source", "caption"}
# 包装行/非正文行豁免覆盖检查
EXEMPT_BLOCKS = {"片头钩子", "开场", "片尾"}

_PUNCT = "，。！？；：、（）【】《》「」『』〈〉“”‘’\"'·…—–~～"
_TRANS = str.maketrans("", "", _PUNCT)


def norm(s):
    """比对用归一化：NFKC 全半角统一 + 大小写折叠 + 去空白 + 去中文标点。
    数字、百分号、斜杠、货币符号、小数点保留（画面数字铁律要求逐字一致）。"""
    s = unicodedata.normalize("NFKC", str(s)).casefold()
    s = s.translate(_TRANS)
    return re.sub(r"\s+", "", s)


_BLOCK_HEADING_RE = re.compile(r"^\[([^\[\]]+)\]\s*(.*)$")
_BULLET_RE = re.compile(r"^[·•\-\*]\s*(.+)$")
_KEY_NUM_RE = re.compile(r"^(主[线線]|快[讯訊]|工具|速[览覽]|[资資][讯訊]|社[区區])(\d+)$")
_PIPE_KEY_RE = re.compile(
    r"^(?:主[线線]\d+|快[讯訊]\d+|工具\d+|速[览覽]\d+|[资資][讯訊]\d+|社[区區]\d+|摘要|片[头頭][钩鉤]子|[开開][场場]|片尾)(?:·[^\｜]+)?$"
)


def _normalize_block_key(raw_key):
    """规范化块键：去尾部子标（如 主线01·头条 -> 主线01），单数字补零（工具1 -> 工具01）。"""
    base = str(raw_key).split("·")[0].strip()
    m = _KEY_NUM_RE.match(base)
    if m:
        return f"{m.group(1)}{int(m.group(2)):02d}"
    return base


def parse_caption_rows(text):
    """兼容两种签发屏显格式，统一返回有序 [(block_key, content)] 列表：
    1) 单行管道格式：主线01｜标题 / 主线01·01｜要点1｜要点2
    2) 多行区块格式：[主线01·头条] 标题 + 后续「· 要点」行 / [工具1] 内容
    """
    rows = []
    active_key = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        heading = _BLOCK_HEADING_RE.match(line)
        if heading:
            active_key = _normalize_block_key(heading.group(1))
            content = heading.group(2).strip()
            if content:
                rows.append((active_key, content))
            continue
        bullet = _BULLET_RE.match(line)
        if bullet and active_key is not None:
            content = bullet.group(1).strip()
            if content:
                rows.append((active_key, content))
            continue
        if "｜" in line:
            key, content = line.split("｜", 1)
            key, content = key.strip(), content.strip()
            if _PIPE_KEY_RE.match(key):
                active_key = _normalize_block_key(key)
                if content:
                    rows.append((active_key, content))
                continue
        if active_key is not None and not line.startswith("#"):
            rows.append((active_key, line))
    return rows


def parse_captions(text):
    """screen-captions.txt -> 有序块列表 [{key, title, detail_units, lines}]。
    原生兼容：
    - 管道格式：条目键｜标题行 / 条目键·子键｜细节行（细节行内用 ｜ 分单元）；
    - 区块格式：[主线01·头条] 标题行 + 后续「· 细节行」。"""
    blocks = {}
    order = []
    active_block = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        heading = _BLOCK_HEADING_RE.match(line)
        if heading:
            base = _normalize_block_key(heading.group(1))
            content = heading.group(2).strip()
            active_block = base
            if base not in blocks:
                blocks[base] = {"key": base, "title": None, "lines": [], "detail_units": []}
                order.append(base)
            blk = blocks[base]
            if content:
                blk["lines"].append(content)
                if blk["title"] is None and base not in EXEMPT_BLOCKS:
                    blk["title"] = content
            continue
        bullet = _BULLET_RE.match(line)
        if bullet and active_block is not None:
            content = bullet.group(1).strip()
            if content:
                blk = blocks[active_block]
                blk["lines"].append(content)
                blk["detail_units"].extend(u.strip() for u in content.split("｜") if u.strip())
            continue
        if "｜" in line:
            key, content = line.split("｜", 1)
            key, content = key.strip(), content.strip()
            if _PIPE_KEY_RE.match(key):
                base = _normalize_block_key(key)
                active_block = base
                if base not in blocks:
                    blocks[base] = {"key": base, "title": None, "lines": [], "detail_units": []}
                    order.append(base)
                blk = blocks[base]
                blk["lines"].append(content)
                if "·" in key:
                    blk["detail_units"].extend(u.strip() for u in content.split("｜") if u.strip())
                elif blk["title"] is None and base not in EXEMPT_BLOCKS:
                    blk["title"] = content
                continue
    return [blocks[k] for k in order]


def _unit_index(blocks):
    """全片单元索引：归一化（单元或同行连续单元拼接） -> (块键, 覆盖单元归一化集合)。
    覆盖集合用于覆盖率判定：一条屏显命中多单元拼接时，各组成单元都算已上屏。"""
    idx = {}
    for blk in blocks:
        for line in blk["lines"]:
            units = [u.strip() for u in line.split("｜") if u.strip()]
            if len(units) <= 1:
                idx.setdefault(norm(line), (blk["key"], {norm(line)}))
                continue
            for span in range(1, len(units) + 1):
                for i in range(0, len(units) - span + 1):
                    part = units[i:i + span]
                    joined = "".join(part)
                    idx.setdefault(norm(joined), (blk["key"], {norm(u) for u in part}))
            idx.setdefault(norm(line), (blk["key"], {norm(u) for u in units}))
    return idx


_ID_PREFIX = re.compile(r"^([mqc])(\d+)")
_ID_KIND = {"m": "主线", "q": "快讯", "c": "社区"}


def _infer_block(shot_id):
    m = _ID_PREFIX.match(shot_id or "")
    if not m:
        return None
    return f"{_ID_KIND[m.group(1)]}{int(m.group(2)):02d}"


def _shot_display_texts(shot):
    """镜头里需要逐字校验的屏显文字（headline + fields 字符串值，豁免结构性键）。"""
    texts = []
    if shot.get("headline"):
        texts.append(("headline", shot["headline"]))
    for key, val in sorted((shot.get("fields") or {}).items()):
        if key in EXEMPT_KEYS:
            continue
        if isinstance(val, str) and val.strip():
            texts.append((key, val))
        elif isinstance(val, (list, tuple)):
            for v in val:
                if isinstance(v, str) and v.strip():
                    texts.append((key, v))
    return texts


def validate_screen_copy(board, captions_path):
    """对 storyboard 做屏显文案校验。返回问题列表（空=通过）。
    captions_path 不存在本身即问题（签发稿缺屏显文案=供稿缺口）。"""
    problems = []
    path = Path(captions_path)
    if not path.exists():
        return [f"签发稿缺 screen-captions.txt（{captions_path}）——上游供稿缺口，报 CEO 补齐重签"]
    blocks = parse_captions(path.read_text(encoding="utf-8-sig"))
    idx = _unit_index(blocks)
    if not idx:
        return ["screen-captions.txt 解析为空——格式异常，停下上报"]
    block_map = {b["key"]: b for b in blocks}

    verbatim_hits = {}   # 块键 -> 该块被逐字命中的归一化单元集合
    for shot in board.get("shots", []):
        sid = shot.get("id", "?")
        block_key = shot.get("captions_key") or _infer_block(sid)
        for key, text in _shot_display_texts(shot):
            n = norm(text)
            if not n:
                continue
            hit = idx.get(n)
            if hit is None:
                problems.append(f"{sid}.{key}: 屏显文字不是签发稿原文行的组成部分（压缩/改写/自创即拒装）: {text[:50]!r}")
            elif block_key and block_key not in EXEMPT_BLOCKS:
                verbatim_hits.setdefault(hit[0], set()).update(hit[1])

    # 覆盖检查：被引用的块，细节单元必须全部在屏显中出现（整条漏掉=压缩）
    for block_key, hit_norms in sorted(verbatim_hits.items()):
        blk = block_map.get(block_key)
        if blk is None or not blk["detail_units"]:
            continue
        missing = [u for u in blk["detail_units"] if norm(u) not in hit_norms]
        if missing:
            problems.append(
                f"{block_key}: 细节单元未上屏（完整文案缺条=压缩，拒装）: " +
                " / ".join(m[:30] for m in missing[:4]) + (" …" if len(missing) > 4 else ""))
    return problems


if __name__ == "__main__":
    import sys
    board = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8-sig"))
    probs = validate_screen_copy(board, sys.argv[2])
    if probs:
        print("屏显文案校验未过：")
        for p in probs:
            print("  -", p)
        sys.exit(1)
    print("屏显文案校验通过")

def extract_scene_text_chunks(html_src):
    """Extract visible text chunks from a hand-authored scene file for verbatim
    validation. Script/style contents are ignored; pure-symbol or latin brand
    noise is skipped by the caller."""
    import re as _re
    body = _re.sub(r"<script[\s\S]*?</script>", "", html_src, flags=_re.I)
    body = _re.sub(r"<style[\s\S]*?</style>", "", body, flags=_re.I)
    body = _re.sub(r"<!--[\s\S]*?-->", "", body)
    from html import unescape
    chunks = []
    for piece in _re.split(r"<[^>]+>", body):
        piece = unescape(piece).strip()
        if piece:
            chunks.append(piece)
    return chunks


def scene_text_problems(html_src, corpus_lines, sid):
    """Verbatim validation for scene kind: every meaningful visible text chunk
    must be a substring of the declared signed lines (normalized)."""
    problems = []
    corpus = norm("".join(corpus_lines))
    for chunk in extract_scene_text_chunks(html_src):
        n = norm(chunk)
        if len(n) < 2:
            continue
        # pure ascii/number noise (units, latin brands) shorter than 4 chars is layout furniture
        if n.isascii() and len(n) < 4:
            continue
        if n not in corpus:
            problems.append(f"{sid}: 场景文字不是签发原文组成部分: {chunk[:40]!r}")
    return problems
