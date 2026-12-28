#!/usr/bin/env python3
# materialize-from-db.py：工作台签发库（ops.sqlite3 只读）→ material JSON
# 严格复刻服务端 article_delivery.rs 的 blocks()/inline() 语义（UTF-16 偏移、行级切分、内联标记）。
# 自检：与 cmcp 权威 receipts material 逐字节比对通过后，本脚本输出才可信（--selfcheck）。
# 用法: python materialize-from-db.py <db路径> <day> <fact> <rev> <输出material.json> [--selfcheck <权威json>]
import sys, json, sqlite3, hashlib, base64
from sqlite_path import sqlite_readonly_uri

def utf16_len(s):
    return len(s.encode("utf-16-le")) // 2

def inline(raw):
    """复刻 Rust inline()：返回 {text, marks} 或 None（无法保真）。"""
    # Rust 版逐字节 rest 消耗；python 里用 str 索引模拟，偏移按 UTF-16 计数
    text_parts = []
    marks = []
    offset = 0  # UTF-16 code units
    i = 0
    n = len(raw)

    def fail():
        return None

    while i < n:
        rest = raw[i:]
        parsed = None
        if rest.startswith("**"):
            j = rest.find("**", 2)
            if j >= 0:
                parsed = ("strong", rest[2:j], None, j + 2)
        elif rest.startswith("`"):
            j = rest.find("`", 1)
            if j >= 0:
                parsed = ("code", rest[1:j], None, j + 1)
        elif rest.startswith("*"):
            # em 条件：值不以空白开头结尾，且前一个字符不是 ASCII 字母数字
            j = rest.find("*", 1)
            if j >= 0:
                value = rest[1:j]
                prev_ok = not (text_parts and text_parts[-1] and text_parts[-1][-1].isascii() and text_parts[-1][-1].isalnum())
                # Rust 判断的是累积 text 的末字符
                acc = "".join(text_parts)
                prev_ok = not (acc and acc[-1].isascii() and acc[-1].isalnum())
                if value and not value[0].isspace() and not value[-1].isspace() and prev_ok:
                    parsed = ("em", value, None, j + 1)
        elif rest.startswith("["):
            close = rest.find("]")
            if close > 0 and rest[close + 1:close + 2] == "(":
                end = rest.find(")", close + 2)
                if end >= 0:
                    value = rest[1:close]
                    url = rest[close + 2:end]
                    host = None
                    for scheme in ("https://", "http://"):
                        if url.startswith(scheme):
                            hostpart = url[len(scheme):]
                            for sep in ("/", "#", "?"):
                                hostpart = hostpart.split(sep)[0]
                                break
                            host = hostpart.split("/")[0].split("#")[0].split("?")[0]
                            break
                    bad = (not host) or ("." not in host) or any(c in url for c in '"\'<>\\()@') or any(c.isspace() for c in url)
                    if not bad:
                        parsed = ("link", value, url, end + 1)
        if parsed:
            kind, value, href, consumed = parsed
            # strong 内套 code 的特判（Rust 原样）：value 含 ` 且不含 \n * ]( 时，要求内部全是 code
            if kind == "strong" and "`" in value and "\n" not in value and "*" not in value and "](" not in value:
                inner = inline(value)
                if inner is None or not inner["text"] or not inner["marks"] or any(m["kind"] != "code" for m in inner["marks"]):
                    return None
                # 内层必须覆盖全部字符（Rust 未显式判，但 marks 全 code 即等价原样行为）
                end = offset + utf16_len(inner["text"])
                marks.append({"kind": "strong", "start": offset, "end": end})
                for m in inner["marks"]:
                    mm = dict(m); mm["start"] += offset; mm["end"] += offset
                    marks.append(mm)
                text_parts.append(inner["text"])
                offset = end
                i += consumed
                continue
            if (not value) or "\n" in value or (kind != "code" and ("**" in value or "`" in value or "](" in value)):
                return None
            end = offset + utf16_len(value)
            m = {"kind": kind, "start": offset, "end": end}
            if href: m["href"] = href
            marks.append(m)
            text_parts.append(value)
            offset = end
            i += consumed
        else:
            if rest.startswith("]("):
                return None
            ch = rest[0]
            text_parts.append(ch)
            offset += utf16_len(ch)
            i += 1
    return {"text": "".join(text_parts), "marks": marks} if True else None

def split_blocks(body):
    """复刻 Rust blocks()：返回 blocks 列表或抛错。"""
    out = []
    paragraph = []

    def flush():
        if paragraph:
            joined = "\n".join(paragraph)
            blk = inline(joined)
            if blk is None:
                raise ValueError("本稿含无法保真转换的格式(p)")
            out.append({"kind": "p", "text": blk["text"], **({"marks": blk["marks"]} if blk["marks"] else {})})
            paragraph.clear()

    for line in body.split("\n"):
        text = line.strip()
        if not text:
            flush()
            continue
        heading = 0
        for ch in text:
            if ch == "#": heading += 1
            else: break
        ordered = None
        if ". " in text:
            num, t = text.split(". ", 1)
            if num and num.isdigit() and num.isascii() and t:
                ordered = ("ol", t)
        interpreted = None
        if heading > 0:
            if heading == 2: kind = "h2"
            elif heading == 3: kind = "h3"
            else: raise ValueError("本稿含无法保真转换的格式(h)")
            rest = text[heading:]
            if rest.startswith(" ") and rest[1:]:
                interpreted = (kind, rest[1:])
            else:
                raise ValueError("本稿含无法保真转换的格式(h2)")
        elif ordered:
            interpreted = ordered
        elif text == "---":
            interpreted = ("hr", "")
        elif text.startswith("- "):
            interpreted = ("ul", text[2:])
        if ("~~" in text or text[0] in (">", "<", "|", "+") or text.startswith("* ")
                or text.startswith("```") or (line[:1].isspace() and interpreted)):
            raise ValueError("本稿含无法保真转换的格式(reject)")
        if interpreted:
            flush()
            kind, item = interpreted
            blk = inline(item) if kind != "hr" else {"text": "", "marks": []}
            if blk is None:
                raise ValueError("本稿含无法保真转换的格式(inline)")
            out.append({"kind": kind, "text": blk["text"], **({"marks": blk["marks"]} if blk["marks"] else {})})
        else:
            paragraph.append(text)
    flush()
    if not out or len(out) > 100 or any(sum(1 for _ in b["text"]) and len(b["text"].encode("utf-16-le"))//2 > 4000 for b in out):
        raise ValueError("块数或长度越界")
    return out

def main():
    dbpath, day, fact, rev, outp = sys.argv[1:6]
    rev = int(rev)
    db = sqlite3.connect(sqlite_readonly_uri(dbpath), uri=True)
    body, title = db.execute(
        "select body,title from draft_versions where day=? and fact=? and channel=\"x_article\" and rev=?",
        (day, fact, rev)).fetchone()
    layout = json.loads(db.execute(
        "select body from draft_layouts where day=? and fact=? and channel=\"x_article\" and rev=?",
        (day, fact, rev)).fetchone()[0])
    blocks = split_blocks(body)
    # 服务端校验：after 1-based、递增、<=len、且引用 local_media 真实存在且 sha 一致
    images = []
    last_after = 0
    for row in layout.get("images", []):
        mid, after = row["media"], row["after"]
        if not (0 < after <= len(blocks)) or after <= last_after:
            raise ValueError("正文图位须是各不相同的审定正文块之后")
        last_after = after
        r = db.execute("select mime,bytes from local_media where day=? and fact=? and id=?", (day, fact, mid)).fetchone()
        if not r: raise ValueError(f"缺审定正文图 {mid[:8]}")
        mime, blob = r
        if len(blob) > 4*1024*1024 or mime not in ("image/webp","image/png","image/jpeg") or hashlib.sha256(blob).hexdigest() != mid:
            raise ValueError("正文图大小或指纹不能核实")
        images.append({"after": after, "id": mid, "mime": mime,
                       "href": f"/api/days/{day}/media/{fact}/{mid}",
                       "data": base64.b64encode(blob).decode()})
    cover = None
    if layout.get("cover"):
        cid = layout["cover"]
        r = db.execute("select mime,bytes from local_media where day=? and fact=? and id=?", (day, fact, cid)).fetchone()
        if not r: raise ValueError("签收封面缺媒体")
        mime, blob = r
        if hashlib.sha256(blob).hexdigest() != cid: raise ValueError("封面指纹不符")
        cover = {"id": cid, "mime": mime, "href": f"/api/days/{day}/media/{fact}/{cid}",
                 "data": base64.b64encode(blob).decode()}
    quote_copy = (layout.get("quote_copy") or "").strip()
    if not quote_copy and "--allow-missing-quote" not in sys.argv[6:]:
        raise ValueError("长文交付缺 quote 钩帖文案；先补入审定稿版，不能 materialize")
    material = {
        "title": title, "blocks": blocks, "images": images, "cover": cover,
        "markdown_stream": True, "fact": fact, "rev": rev, "day": day,
        "quote_copy": quote_copy,
    }
    # blocks 里空 marks 的键规整：与权威形状一致（无 marks 不输出键）
    for b in blocks:
        if "marks" in b and not b["marks"]: del b["marks"]
    with open(outp, "w", encoding="utf8", newline="\n") as f:
        json.dump(material, f, ensure_ascii=False, indent=1)
    print(f"material 写出 {outp}: blocks={len(blocks)} images={len(images)} cover={'yes' if cover else 'no'}")

    # 自检：与权威 receipts material 比对（blocks/images/title 逐字节）
    if len(sys.argv) > 6 and sys.argv[6] == "--selfcheck":
        auth = json.load(open(sys.argv[7], encoding="utf8"))
        diffs = []
        if material["title"] != auth["title"]: diffs.append("title")
        if len(material["blocks"]) != len(auth["blocks"]): diffs.append(f"blocks len {len(material['blocks'])} vs {len(auth['blocks'])}")
        else:
            for i, (a, b) in enumerate(zip(material["blocks"], auth["blocks"])):
                if a != b:
                    diffs.append(f"block[{i}] kind={a.get('kind')}: mine={json.dumps(a,ensure_ascii=False)[:120]} auth={json.dumps(b,ensure_ascii=False)[:120]}")
                    if len(diffs) > 3: break
        for x, y in zip(material["images"], auth["images"]):
            for k in ("after", "id", "mime"):
                if x.get(k) != y.get(k): diffs.append(f"image {k}: {x.get(k)} vs {y.get(k)}")
        print("SELFCHECK", "PASS" if not diffs else "FAIL")
        for d in diffs[:6]: print(" diff:", d)
        sys.exit(0 if not diffs else 1)

if __name__ == "__main__":
    main()
