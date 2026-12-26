#!/usr/bin/env python3
"""羊毛团日报 & X 文案交稿前自动体检脚本。

用法：
    # 日报整包体检（口播方案 B 中文数字 + 画面/标题/简介 100% 阿拉伯数字 + 固定开场片尾 + 去法务腔/复读）
    python -X utf8 tools/daily-video/check_bulletin_copy.py video/episodes/YYYY-MM-DD/revisions/<rev>
    python -X utf8 tools/daily-video/check_bulletin_copy.py path/to/分发文案.txt
    python -X utf8 tools/daily-video/check_bulletin_copy.py --script path/to/script.txt

    # X 单工具/单资讯/引流帖体检（默认 2500 字符硬上限，收藏型中长干货帖放行；极速短帖加 --x-short 才校验 280 加权上限 + 主帖零外链 + 100% 阿拉伯数字 + 禁日报尾标 + 去内部词）
    python -X utf8 tools/daily-video/check_bulletin_copy.py --x-post docs/operations/x-handoff/YYYY-MM-DD/batch-1030
    python -X utf8 tools/daily-video/check_bulletin_copy.py --x-post path/to/post.txt
    python -X utf8 tools/daily-video/check_bulletin_copy.py --x-post path/to/roundup.txt --x-long

退出码：
    0 = 无硬错误（允许存在提示型 WARN）
    1 = 存在硬错误（ERROR），修复后再交审稿 / 入台
"""

from __future__ import annotations

import argparse
import pathlib
import re
import sys
import unicodedata

BANNED_PHRASES = [
    "速冲",
    "血赚",
    "家人们谁懂啊",
    "错过拍大腿",
    "颠覆认知",
    "太炸裂了",
    "全网首发",
    "总而言之",
    "综上所述",
    "值得一提的是",
    "不可否认的是",
]

INTERNAL_LEAK_TERMS = [
    "官方实证",
    "官方實證",
    "官网归档实证",
    "官網歸檔實證",
    "官网模型页实证",
    "官網模型頁實證",
    "活动弹窗原文",
    "活動彈窗原文",
    "核验状态",
    "pending_review",
    "素材卡",
    "未经我们亲核",
    "未亲核",
    "四次采样",
    "三次采样",
    # 2026-12-12 站长定：核验状态标签族禁止进正文（写进 verification-notes.md），12-12 六篇漏稿实录词
    "未实测",
    "未独立实测",
    "未经官方确认",
    "官方自报",
    "仅社区口径",
    "原文未核",
]

INTERNAL_ID_RE = re.compile(r"\bP-20\d{6}-\d+\b")

# 视觉文本（画面/标题/封面/简介/X 文案）禁止出现的中文口语数字
# 放行：五折/七折/八五折、每百万 token、最后一天/一天 50 次、第一/第二/两条路 等自然表达
CN_NUM = r"[零一二两兩三四五六七八九十百千万萬亿億点點]+"
VISUAL_CN_NUM_RE = re.compile(
    rf"(?<!每)(?P<hit>"
    rf"{CN_NUM}\s*(?:美元|美金|元|块|塊|美分|小时|小時|个月|個月|倍|%|GB|TB|MB|亿|億)"
    rf"|(?:[二两兩三四五六七八九十百千万萬]|[零一二两兩三四五六七八九十百千万萬]{{2,}})\s*天"
    rf"|[零一二两兩三四五六七八九十]+[百千万萬]\s*(?:token|Token|次|人|积分|積分|元|块|塊)?"
    rf"|{CN_NUM}\s*月\s*{CN_NUM}\s*[号號日]"
    rf"|{CN_NUM}\s*点\s*{CN_NUM}\s*分"
    rf"|社区消息\s*{CN_NUM}\s*条|社區消息\s*{CN_NUM}\s*條"
    rf")"
)

# 额外捕捉 X 帖常见纯中文金额/大数写法，如「原价二百二」「到一万二」「每秒两千两百」
X_EXTRA_CN_NUM_RE = re.compile(
    r"(?:原价|到|锁|每秒|积分|输入|输出|限额)\s*[一二两兩三四五六七八九十][零一二两兩三四五六七八九十百千万萬点點]+"
)

# 机械日报尾标（严禁出现在 X 短帖/合集/引流帖）
X_BULLETIN_FOOTER_RE = re.compile(r"(?:羊毛团日报|羊毛團日報)\s*\d{1,2}/\d{1,2}")

# 口播稿里禁止混入的阿拉伯日期、货币或数量（放行型号/版本号/分辨率如 Xing 4.1, MAGI-2, 1080p, 2K, GPT-5, o3）
SPOKEN_ARABIC_DATE_RE = re.compile(r"\b(?:1[0-2]|0?[1-9])\s*月\s*(?:[12]\d|3[01]|0?[1-9])\s*[号號日]")
SPOKEN_ARABIC_CURRENCY_RE = re.compile(r"(?:US\$|\$|￥|¥)\s*\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s*(?:美元|美金|美分|元|块|塊)")
SPOKEN_ARABIC_QTY_RE = re.compile(r"\b\d+(?:[.,]\d+)?\s*(?:天|小时|小時|次|倍|%|GB|TB|MB|万|萬|亿|億|条|條)")

# 型号被误写成中文小数/数字的预警（如 Xing 四点一）
SPOKEN_MODEL_CN_NUM_RE = re.compile(r"\b[A-Za-z][A-Za-z0-9_-]{1,}\s*[零一二三四五六七八九十]+(?:点|點)[零一二三四五六七八九十]+")

# 链接/裸域检查（用于视频简介、视频随帖与 X 主帖）
LINK_OR_DOMAIN_RE = re.compile(r"https?://|www\.|\bymtuan\.live\b", re.I)

DISTRIBUTION_NAMES = ("分发文案.txt", "分發文案.txt")
X_COMPANION_NAME = "x-video-post.txt"
X_DAILY_NAME = "x-daily-text-only.txt"
DAILY_COPY_NAMES = (*DISTRIBUTION_NAMES, X_COMPANION_NAME)
DISTRIBUTION_HEADER_RE = re.compile(r"^[ \t]*==[ \t]*([^\r\n=]+?)[ \t]*==[ \t]*$", re.M)
X_DAILY_SECTION_TITLE = "X(日报配套帖文)"
X_FORBIDDEN_SECTIONS = {"X(简体)", "X(繁體)", "X(繁体)"}
X_REPORT_PHRASES = (
    "【主线】",
    "【免费实用工具精选】",
    "【社区资讯速览】",
    "关注羊毛团",
    "（文字版）",
)
X_STATIC_MANIFEST_MARKER = "静态图机器令牌"
INLINE_CODE_RE = re.compile(r"`([^`\r\n]+)`")
VIDEO_SUFFIXES = {".mp4", ".mov", ".webm"}
MANIFEST_LABEL_RE = re.compile(r"(主线|快讯|工具|速览|社区)\s*0*(\d+)")
X_COMPANION_MIN_HAN = 120

# 2026-12-26 站主拍板：日报视频高点击标题硬门禁（配套 formats/bulletin/title-hooks.md）
BILI_TITLE_MAX_LEN = 44
YOUTUBE_TITLE_MAX_LEN = 48
WECHAT_SHORT_TITLE_MIN_LEN = 6
WECHAT_SHORT_TITLE_MAX_LEN = 16
VIDEO_TITLE_PLUS_SPLICE_RE = re.compile(r"(?<!C)[+＋](?!\+)")
VIDEO_TITLE_DATE_TAIL_RE = re.compile(
    r"(?:AI\s*羊毛[日曰][报報]|羊毛[团團][日曰][报報]|\d{1,2}\s*月\s*\d{1,2}\s*[日号號])"
)
VIDEO_TITLE_COMMA_RE = re.compile(r"[，,、]")
WECHAT_BRAND_EN_RE = re.compile(
    r"(?<![A-Za-z0-9])(?:OpenAI|ChatGPT|Claude|Anthropic|Gemini|Google|Grok|xAI|Devin|DeepSeek|Kimi|Cursor|"
    r"Antigravity|Codex|GPT|Opus|Sonnet|Replit|OpenCode|Firecrawl|GLM|Qwen|Llama|Mistral|"
    r"Perplexity|Midjourney|Sora|Veo|Kling|Runway|NVIDIA)(?![A-Za-z0-9])",
    re.I,
)
TITLE_CANDIDATES_NAME = "title-candidates.md"
TITLE_CANDIDATE_ITEM_RE = re.compile(r"^\s*\d+[.、)]\s+\S", re.M)
X_COMPANION_MIN_HAN_RATIO = 1 / 3
X_COMPANION_OLD_LIMIT_RE = re.compile(
    r"(?:(?:≤|≦|<=|不超(?:过|過)?|最多|至多|限(?:制)?(?:在)?|上限(?:为|為)?)\s*:?\s*280(?!\d)"
    r"|(?<!\d)280\s*(?:加[权權]|weighted\b|字(?:符)?\s*(?:[以之][内內]|上限)))",
    re.I,
)
X_COMPANION_LENGTH_NOTE_RE = re.compile(
    r"^(?:[【\[]?(?:(?:写作|撰写|发布|发帖)?提示|旧限制|長度|长度|字[数數]|字[符元][数數]|上限|[备備]注|[备備]註)"
    r"|[≤≦]|<=|280(?!\d))"
)

# 法务腔与机械复读预警（日报口播用）
LEGALESE_PATTERNS = [
    ("官网常见问题", "法务/归档腔过重，直接说结论即可"),
    ("实际价格以结账页为准", "免责套话过长，非必要不念进口播"),
    ("實際價格以結帳頁為準", "免责套话过长，非必要不念进口播"),
    ("逐行都标着", "归档细节腔，改用「全免/全都不收钱」"),
    ("有三件事要提醒", "单条新闻边界提醒限 1 句人话，别开一二三提醒会"),
    ("上午，官网显示", "归档时间戳腔，改为自然口语"),
    ("上午，官網顯示", "归档时间戳腔，改为自然口语"),
]

REPEAT_ATTRIBUTION_RE = re.compile(r"同样是这位作者|同樣是這位作者|还是他在|還是他在|的帖子里说|的帖子裡說")
ABSTRACT_OPENING_RE = re.compile(r"(?:先讲两件|先講兩件|两件不用花钱|兩件不用花錢).{0,60}(?:有一家平台|一件给|一件給)")


def count_han(text: str) -> int:
    return len(re.findall(r"[\u4e00-\u9fff]", text))


def x_weighted_len(text: str) -> int:
    return sum(2 if ord(ch) > 127 else 1 for ch in text.strip())


def normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").strip()


def normalized_section_key(raw: str) -> str:
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", raw)).casefold()


def is_daily_x_header(raw: str) -> bool:
    return normalized_section_key(raw) == normalized_section_key(X_DAILY_SECTION_TITLE)


def is_forbidden_x_header(raw: str) -> bool:
    return normalized_section_key(raw) in {normalized_section_key(x) for x in X_FORBIDDEN_SECTIONS}


def daily_x_section(text: str) -> tuple[str | None, str | None]:
    """Return the proper daily-X companion body and an optional duplicate/legacy error."""
    headers = list(DISTRIBUTION_HEADER_RE.finditer(text))
    matches: list[str] = []
    legacy: list[str] = []
    for i, header in enumerate(headers):
        heading = header[1].strip()
        if is_forbidden_x_header(heading):
            legacy.append(heading)
        if not is_daily_x_header(heading):
            continue
        end = headers[i + 1].start() if i + 1 < len(headers) else len(text)
        matches.append(normalize_newlines(text[header.end():end]))
    if legacy:
        return (matches[0] if len(matches) == 1 else None), (
            f"发现旧/禁用 X 段名 {', '.join(legacy)}；必须只用「==X（日报配套帖文）==」"
        )
    if len(matches) > 1:
        return None, "「==X（日报配套帖文）==」段重复，无法确定唯一正本"
    return (matches[0] if matches else None), None


def check_daily_x_structure(text: str, label: str, errors: list[str]) -> None:
    normalized = normalize_newlines(text)
    missing = []
    if "01｜" not in normalized:
        missing.append("01｜")
    arrow_lines = sum(1 for line in normalized.splitlines() if line.lstrip().startswith("→ "))
    if arrow_lines < 3:
        missing.append(f"至少 3 行 → （当前 {arrow_lines}）")
    for marker in ("🛠", "📌"):
        if marker not in normalized:
            missing.append(marker)
    first_paragraph = normalized.split("\n\n", 1)[0]
    if "👇" not in first_paragraph:
        missing.append("首段 👇")
    if missing:
        errors.append(f"[{label}] 日报 X 正本版式缺结构标记：{', '.join(missing)}")
    report_terms = [term for term in X_REPORT_PHRASES if term in normalized]
    if report_terms:
        errors.append(f"[{label}] 日报 X 配套误用报告体：{', '.join(report_terms)}")
    if not 600 <= len(normalized) <= 2500:
        errors.append(f"[{label}] 日报 X 配套字符数越界（{len(normalized)}，硬边界 600..2500）")


def first_difference(left: str, right: str) -> str:
    limit = min(len(left), len(right))
    index = next((i for i in range(limit) if left[i] != right[i]), limit)
    return f"首个差异位置 {index}，长度 {len(left)} vs {len(right)}"


def check_script(path: pathlib.Path, is_hant: bool, errors: list[str], warns: list[str]) -> None:
    text = path.read_text(encoding="utf-8")
    name = path.name
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]

    # 1. 固定开场与片尾
    opener1 = "歡迎收看羊毛團日報。" if is_hant else "欢迎收看羊毛团日报。"
    opener2 = "以下是今天的主要內容。" if is_hant else "以下是今天的主要内容。"
    closing_core = "要查AI羊毛資訊來逛逛羊毛團" if is_hant else "要查AI羊毛资讯来逛逛羊毛团"
    if opener1 not in text or opener2 not in text:
        errors.append(f"[{name}] 缺少固定开场两句（需各占一行：{opener1} / {opener2}）")
    tail_norm = re.sub(r"[\s，,。！？!?.、]+", "", "".join(lines[-3:]))
    if closing_core.lower() not in tail_norm.lower():
        errors.append(f"[{name}] 缺少固定片尾台词（必须包含：{closing_core}）")

    # 2. 禁用词与破折号
    for term in BANNED_PHRASES:
        if term in text:
            errors.append(f"[{name}] 命中禁用营销/AI 腔词汇：「{term}」")
    if "——" in text:
        errors.append(f"[{name}] 出现破折号「——」，口播禁止用破折号代替逻辑连接")
    for leak in INTERNAL_LEAK_TERMS:
        if leak in text:
            errors.append(f"[{name}] 泄露内部审计词：「{leak}」")
    if INTERNAL_ID_RE.search(text):
        errors.append(f"[{name}] 泄露内部素材卡编号：{INTERNAL_ID_RE.findall(text)[:3]}")

    # 3. 方案 B 口播数字检查（金额/日期/数量应写中文口语字）
    for label, pat in [
        ("阿拉伯日期", SPOKEN_ARABIC_DATE_RE),
        ("阿拉伯货币/金额", SPOKEN_ARABIC_CURRENCY_RE),
        ("阿拉伯数量/单位", SPOKEN_ARABIC_QTY_RE),
    ]:
        hits = pat.findall(text)
        if hits:
            errors.append(f"[{name}] 口播混入{label}（应写中文口语字）：{', '.join(hits[:6])}")

    # 4. 型号误转中文预警
    model_hits = SPOKEN_MODEL_CN_NUM_RE.findall(text)
    if model_hits:
        warns.append(f"[{name}] 疑似把型号版本号改成了中文数字（型号应保原样）：{', '.join(model_hits[:4])}")

    # 5. 法务腔 / 复读机 / 抽象开场预警
    for phrase, reason in LEGALESE_PATTERNS:
        if phrase in text:
            warns.append(f"[{name}] 命中「{phrase}」→ {reason}")

    repeat_hits = REPEAT_ATTRIBUTION_RE.findall(text)
    if len(repeat_hits) >= 3:
        warns.append(f"[{name}] 社区消息疑似机械复读报幕（命中 {len(repeat_hits)} 次：{', '.join(repeat_hits[:4])}），建议同平台/同博主合引，来源放屏幕")

    if len(lines) >= 3 and ABSTRACT_OPENING_RE.search(lines[2]):
        warns.append(f"[{name}] 开场疑似「抽象预告体」（没报具体产品名和硬数字），请在前 15 秒直给核心产品与数字")

    # 6. 字数与时长预算
    han = count_han(text)
    est_sec = round(han / 5.7)
    if han < 400:
        warns.append(f"[{name}] 口播正文偏短（{han} 汉字，约 {est_sec} 秒），请确认非加更短片")


def check_visual(path: pathlib.Path, check_links: bool, errors: list[str], warns: list[str]) -> None:
    text = path.read_text(encoding="utf-8")
    name = path.name

    cn_hits = [m.group("hit") for m in VISUAL_CN_NUM_RE.finditer(text)]
    if cn_hits:
        errors.append(f"[{name}] 画面/标题/简介混入中文数字（必须一律阿拉伯数字）：{', '.join(cn_hits[:8])}")

    for leak in INTERNAL_LEAK_TERMS:
        if leak in text:
            errors.append(f"[{name}] 画面/标题/简介泄露内部审计词：「{leak}」")
    if INTERNAL_ID_RE.search(text):
        errors.append(f"[{name}] 泄露内部素材卡编号：{INTERNAL_ID_RE.findall(text)[:3]}")

    for term in BANNED_PHRASES:
        if term in text:
            errors.append(f"[{name}] 命中禁用词：「{term}」")

    if check_links:
        link_hits = LINK_OR_DOMAIN_RE.findall(text)
        if link_hits:
            errors.append(f"[{name}] 视频简介/随帖必须零外链、零裸域名，发现：{', '.join(link_hits[:5])}")


def check_x_companion(text: str, label: str, errors: list[str], heading: str = "") -> None:
    normalized = unicodedata.normalize("NFKC", text).strip()
    title = unicodedata.normalize("NFKC", heading)
    notes = (line.strip() for line in normalized.splitlines())
    if X_COMPANION_OLD_LIMIT_RE.search(title) or any(
        X_COMPANION_LENGTH_NOTE_RE.match(line) and X_COMPANION_OLD_LIMIT_RE.search(line)
        for line in notes
    ):
        errors.append(f"[{label}] 残留旧的 280 加权上限提示；日报 X 配套中长帖没有这个上限")

    if not normalized:
        errors.append(f"[{label}] 缺少 X 配套帖正文")
        return
    han = count_han(normalized)
    letters = sum(ch.isalpha() for ch in normalized)
    if not han or han / letters < X_COMPANION_MIN_HAN_RATIO:
        errors.append(f"[{label}] X 配套帖必须以简体中文为主（{han} 个汉字，{letters} 个文字字符）")
    elif han < X_COMPANION_MIN_HAN:
        errors.append(f"[{label}] X 配套帖明显偏短（{han} 个汉字，至少 {X_COMPANION_MIN_HAN}）；请补充要点、入口和适用边界")


def check_single_video_title(
    title_text: str,
    label: str,
    max_len: int,
    errors: list[str],
) -> None:
    line = " ".join(part.strip() for part in title_text.splitlines() if part.strip())
    if not line:
        errors.append(f"[{label}] 视频标题为空")
        return
    if len(line) > max_len:
        errors.append(
            f"[{label}] 视频标题过长（{len(line)}/{max_len} 字符），请聚焦 1 个最强爆点（见 title-hooks.md）"
        )
    if VIDEO_TITLE_PLUS_SPLICE_RE.search(line):
        errors.append(
            f"[{label}] 视频标题禁止用「+」硬拼多条新闻成公告栏（当前：{line}）"
        )
    date_tail = VIDEO_TITLE_DATE_TAIL_RE.search(line)
    if date_tail:
        errors.append(
            f"[{label}] 视频标题禁止拖日期/栏目废尾巴「{date_tail.group(0)}」（封面右上角已有日期徽标）"
        )
    if len(VIDEO_TITLE_COMMA_RE.findall(line)) >= 3:
        errors.append(
            f"[{label}] 视频标题塞入过多逗号/顿号拼接目录，请只打 1 个最强爆点（最多 1 主 + 1 补刀）"
        )


def check_wechat_short_title(title_text: str, label: str, errors: list[str]) -> None:
    line = " ".join(part.strip() for part in title_text.splitlines() if part.strip())
    if not line:
        errors.append(f"[{label}] 微信视频号短标题为空")
        return
    if not (WECHAT_SHORT_TITLE_MIN_LEN <= len(line) <= WECHAT_SHORT_TITLE_MAX_LEN):
        errors.append(
            f"[{label}] 微信视频号短标题长度须在 {WECHAT_SHORT_TITLE_MIN_LEN}–{WECHAT_SHORT_TITLE_MAX_LEN} 字符（当前 {len(line)} 字符：{line}）"
        )
    brand_hits = WECHAT_BRAND_EN_RE.findall(line)
    if brand_hits:
        errors.append(
            f"[{label}] 微信视频号短标题禁止英文厂商/模型名：{', '.join(dict.fromkeys(brand_hits))}"
        )
    if VIDEO_TITLE_PLUS_SPLICE_RE.search(line):
        errors.append(f"[{label}] 微信视频号短标题禁止用「+」拼接")


def check_video_titles(
    directory: pathlib.Path,
    errors: list[str],
    warns: list[str],
) -> list[str]:
    checked_titles: list[str] = []
    bili_path = directory / "标题-B站.txt"
    yt_path = directory / "標題-YouTube.txt"
    if not yt_path.is_file():
        alt_yt = directory / "标题-YouTube.txt"
        if alt_yt.is_file():
            yt_path = alt_yt
    wechat_path = directory / "短标题-视频号.txt"

    if bili_path.is_file():
        check_visual(bili_path, True, errors, warns)
        check_single_video_title(
            bili_path.read_text(encoding="utf-8-sig"),
            bili_path.name,
            BILI_TITLE_MAX_LEN,
            errors,
        )
        checked_titles.append(bili_path.name)

    if yt_path.is_file():
        check_visual(yt_path, True, errors, warns)
        check_single_video_title(
            yt_path.read_text(encoding="utf-8-sig"),
            yt_path.name,
            YOUTUBE_TITLE_MAX_LEN,
            errors,
        )
        checked_titles.append(yt_path.name)
    elif bili_path.is_file():
        errors.append(
            "[標題-YouTube.txt] 缺少独立繁中 YouTube 标题文件（须与 B 站分开起题，严禁缺位）"
        )

    if wechat_path.is_file():
        check_visual(wechat_path, True, errors, warns)
        check_wechat_short_title(
            wechat_path.read_text(encoding="utf-8-sig"),
            wechat_path.name,
            errors,
        )
        checked_titles.append(wechat_path.name)

    if bili_path.is_file():
        cand_path = directory / TITLE_CANDIDATES_NAME
        if not cand_path.is_file():
            errors.append(
                f"[{TITLE_CANDIDATES_NAME}] 缺少 5 选 1 标题候选表（须按 title-hooks.md 写出 5 种不同角度候选后由哈基米择优签发）"
            )
        else:
            cand_text = cand_path.read_text(encoding="utf-8-sig")
            items = TITLE_CANDIDATE_ITEM_RE.findall(cand_text)
            if len(items) < 5:
                errors.append(
                    f"[{TITLE_CANDIDATES_NAME}] 标题候选不足 5 条（当前 {len(items)} 条），须按 5 种不同角度各出 1 组候选"
                )
            checked_titles.append(TITLE_CANDIDATES_NAME)

    return checked_titles


def check_distribution(path: pathlib.Path, errors: list[str], warns: list[str]) -> None:
    check_visual(path, True, errors, warns)
    text = path.read_text(encoding="utf-8-sig")
    if path.name == X_DAILY_NAME:
        check_daily_x_structure(text, path.name, errors)
        return
    if path.name == X_COMPANION_NAME:
        check_x_companion(text, path.name, errors)
        check_daily_x_structure(text, path.name, errors)
        return

    headers = list(DISTRIBUTION_HEADER_RE.finditer(text))
    found = False
    for i, header in enumerate(headers):
        heading = header[1].strip()
        if is_forbidden_x_header(heading):
            errors.append(
                f"[{path.name}] 禁用旧/变形段名「{heading}」；日报配套必须用「==X（日报配套帖文）==」"
            )
            continue
        if not is_daily_x_header(heading):
            continue
        found = True
        end = headers[i + 1].start() if i + 1 < len(headers) else len(text)
        body = text[header.end():end]
        check_x_companion(body, f"{path.name} / {heading}", errors, heading)
        check_daily_x_structure(body, f"{path.name} / {heading}", errors)
    if not found:
        errors.append(f"[{path.name}] 缺少 X 配套帖段（用「==X（日报配套帖文）==」标记）")
    elif sum(is_daily_x_header(h[1].strip()) for h in headers) > 1:
        errors.append(f"[{path.name}] 「==X（日报配套帖文）==」段重复，无法确定唯一正本")


def check_x_post(path: pathlib.Path, x_short: bool, allow_long: bool, errors: list[str], warns: list[str]) -> None:
    text = path.read_text(encoding="utf-8").strip()
    name = path.name
    lname = name.lower()
    is_long = allow_long or (any(k in lname for k in ("roundup", "longread", "article")) and "promo" not in lname)
    wlen = x_weighted_len(text)
    clen = len(text)

    # 1. 长度上限（2026-12-09 站主拍板：单工具/单资讯/引流帖全面改走 200-700 汉字
    #    收藏型中长干货帖，不再死卡 280 加权）
    #    默认：正文 2500 字符硬上限（len() 按 Unicode 码点计，X 平台的代码点语义），
    #    防发布端静默截断；仅极速短帖显式 --x-short 时校验 280 加权上限。
    if x_short:
        if not is_long and wlen > 280:
            errors.append(f"[{name}] 极速短帖超过 X 标准 280 加权字符上限（当前 {wlen}/280）")
        elif not is_long and wlen < 80:
            warns.append(f"[{name}] X 短帖偏短（{wlen}/280），请确认信息密度充足")
    elif not is_long:
        if clen > 2500:
            errors.append(f"[{name}] 超过 2500 字符硬上限（当前 {clen}/2500），发布端会静默截断，必须压缩")
        elif clen < 200:
            warns.append(f"[{name}] 中长干货帖偏短（{clen}/2500 字符），请确认信息密度充足；若确为一句话倒计时快讯，交稿时应显式加 --x-short 校验")

    # 2. 主帖正文零外链
    link_hits = LINK_OR_DOMAIN_RE.findall(text)
    if link_hits:
        errors.append(f"[{name}] X 主帖正文必须零外链（链接放评论区一楼或主页简介），发现 {len(link_hits)} 处：{', '.join(link_hits[:4])}")

    # 3. 100% 阿拉伯数字（防口播中文数字串台）
    cn_hits = [m.group("hit") for m in VISUAL_CN_NUM_RE.finditer(text)]
    extra_hits = X_EXTRA_CN_NUM_RE.findall(text)
    all_cn = list(dict.fromkeys(cn_hits + extra_hits))
    if all_cn:
        errors.append(f"[{name}] X 文案混入中文口语数字（必须 100% 阿拉伯数字）：{', '.join(all_cn[:8])}")

    # 4. 禁止机械贴「羊毛团日报 MM/DD」尾标
    footer_hits = X_BULLETIN_FOOTER_RE.findall(text)
    if footer_hits:
        errors.append(f"[{name}] 禁止在 X 帖末尾机械挂日报尾标：{', '.join(footer_hits)}")

    # 5. 内部审计/采集词 & 禁用营销词
    for leak in INTERNAL_LEAK_TERMS:
        if leak in text:
            errors.append(f"[{name}] 泄露内部审计/采集词：「{leak}」")
    if INTERNAL_ID_RE.search(text):
        errors.append(f"[{name}] 泄露内部素材卡编号：{INTERNAL_ID_RE.findall(text)[:3]}")
    for term in BANNED_PHRASES:
        if term in text:
            errors.append(f"[{name}] 命中禁用营销/AI 腔词汇：「{term}」")


def locate_distribution(directory: pathlib.Path) -> pathlib.Path | None:
    for folder in (directory, directory / "分发元数据", directory / "分發元數據"):
        for name in DISTRIBUTION_NAMES:
            candidate = folder / name
            if candidate.is_file():
                return candidate
    return None


def check_three_piece_consistency(directory: pathlib.Path, errors: list[str]) -> None:
    daily_path = directory / X_DAILY_NAME
    if not daily_path.is_file():
        return
    daily = normalize_newlines(daily_path.read_text(encoding="utf-8-sig"))
    check_daily_x_structure(daily, X_DAILY_NAME, errors)
    video_path = directory / X_COMPANION_NAME
    if not video_path.is_file():
        errors.append(f"[{directory.name}] {X_DAILY_NAME} 已存在，但缺 {X_COMPANION_NAME}")
    else:
        video = normalize_newlines(video_path.read_text(encoding="utf-8-sig"))
        if video != daily:
            errors.append(
                f"[{directory.name}] {X_COMPANION_NAME} 与 {X_DAILY_NAME} 不一致"
                f"（{first_difference(video, daily)}）"
            )
    dist_path = locate_distribution(directory)
    if dist_path is None:
        errors.append(f"[{directory.name}] {X_DAILY_NAME} 已存在，但缺 分发文案.txt")
        return
    body, section_error = daily_x_section(dist_path.read_text(encoding="utf-8-sig"))
    if section_error:
        # check_distribution 会对实际文件报错；这里只补三件一致性所需的定位结果。
        pass
    if body is None:
        errors.append(
            f"[{directory.name}] 分发文案.txt 缺唯一的「==X（日报配套帖文）==」段，"
            f"无法与 {X_DAILY_NAME} 对正本"
        )
    elif body != daily:
        errors.append(
            f"[{directory.name}] 分发文案.txt 的 X（日报配套帖文）段与 {X_DAILY_NAME} 不一致"
            f"（{first_difference(body, daily)}）"
        )


def manifest_machine_tokens(text: str) -> list[tuple[int, str]]:
    """Extract the media token that assemble_daily._manifest_entry would consume."""
    tokens: list[tuple[int, str]] = []
    active_mainline = None
    for lineno, line in enumerate(text.splitlines(), 1):
        if line and not line[0].isspace():
            active_mainline = None
        cells = [value.strip() for value in line.split("|")]
        parsed = None
        token = None
        if len(cells) >= 5:
            match = MANIFEST_LABEL_RE.fullmatch(cells[1])
            if match:
                parsed = match.groups()
                token = cells[3].strip("`")
        if parsed is None and re.match(r"^\s*(?:[-*+]\s+|\d+[.)]\s+)", line):
            bold = re.search(r"\*\*([^*]+)\*\*", line)
            if bold:
                match = MANIFEST_LABEL_RE.search(bold.group(1))
                if match:
                    parsed = match.groups()
                    code = re.search(r"`([^`]+)`", line)
                    token = code.group(1) if code else None
        if parsed and parsed[0] == "主线":
            active_mainline = parsed
        elif parsed is None and active_mainline and re.match(r"^\s+-\s+", line):
            code = re.search(r"`([^`]+)`", line)
            token = code.group(1) if code else None
        if token is not None and (parsed is not None or active_mainline):
            tokens.append((lineno, token))
    return tokens


def check_manifest(path: pathlib.Path, errors: list[str]) -> None:
    text = path.read_text(encoding="utf-8-sig")
    for lineno, token in manifest_machine_tokens(text):
        token = token.strip()
        label = f"{path.name}:{lineno} `{token}`"
        suffix = pathlib.PurePosixPath(token.replace("\\", "/")).suffix.lower()
        if suffix in VIDEO_SUFFIXES:
            errors.append(f"[{label}] 视频不是静态图；daily_picture.py 仅支持静态图片")
            continue
        if token.upper() == "PPT":
            errors.append(f"[{label}] PPT 占位不是可渲染静态图片")
            continue
        parts = pathlib.PurePosixPath(token.replace("\\", "/")).parts
        if any(part.casefold() == "concepts" for part in parts) and any(
            ord(ch) > 127 for ch in pathlib.PurePosixPath(token.replace("\\", "/")).name
        ):
            errors.append(f"[{label}] concepts 下机器令牌含非 ASCII 字符，clone_hant 后会失配")
        candidate = pathlib.Path(token)
        if not candidate.is_absolute():
            candidate = path.parent / candidate
        if not candidate.exists():
            errors.append(f"[{label}] 机器令牌指向的文件不存在：{candidate}")


def iter_x_files(target: pathlib.Path) -> list[pathlib.Path]:
    if target.is_file():
        return [target]
    skip_prefixes = ("archive-", "withdrawn-")
    files: list[pathlib.Path] = []
    for p in sorted(target.glob("*.txt")):
        if p.name.lower().startswith(skip_prefixes) or p.name.lower() == "english-x-copy.txt":
            continue
        files.append(p)
    return files


def main() -> int:
    parser = argparse.ArgumentParser(description="羊毛团日报 & X 文案交稿前自动体检")
    parser.add_argument("target", nargs="?", help="日报修订目录路径，例如 video/episodes/2026-12-02/revisions/daily-v6")
    parser.add_argument("--script", help="单文件体检口播稿路径")
    parser.add_argument("--visual", action="append", default=[], help="附加体检的画面/标题/封面文件（可多次指定）")
    parser.add_argument("--x-post", action="append", default=[], help="体检单个 X 帖文件或目录（可多次指定）")
    parser.add_argument("--x-long", action="store_true", help="放行全部长度上限（用于 X 合集/长文）")
    parser.add_argument("--x-short", action="store_true", help="极速短帖模式：校验 280 加权字符上限（仅一句话倒计时快讯用）")
    parser.add_argument("--manifest", action="append", default=[], help="体检画面素材清单.md（可多次指定；目录模式自动体检新的静态图机器令牌清单）")
    args = parser.parse_args()

    errors: list[str] = []
    warns: list[str] = []
    checked: list[str] = []

    for xp in args.x_post:
        p = pathlib.Path(xp)
        if not p.exists():
            print(f"路径不存在：{p}", file=sys.stderr)
            return 2
        for xf in iter_x_files(p):
            if xf.name in DAILY_COPY_NAMES:
                check_distribution(xf, errors, warns)
            else:
                check_x_post(xf, args.x_short, args.x_long, errors, warns)
            checked.append(xf.name)

    if args.script:
        sp = pathlib.Path(args.script)
        if not sp.exists():
            print(f"文件不存在：{sp}", file=sys.stderr)
            return 2
        check_script(sp, "hant" in sp.name.lower(), errors, warns)
        checked.append(str(sp))

    for vf in args.visual:
        vp = pathlib.Path(vf)
        if not vp.exists():
            print(f"文件不存在：{vp}", file=sys.stderr)
            return 2
        if vp.name in DAILY_COPY_NAMES:
            check_distribution(vp, errors, warns)
        else:
            check_visual(vp, False, errors, warns)
        checked.append(str(vp))

    for mf in args.manifest:
        mp = pathlib.Path(mf)
        if not mp.is_file():
            print(f"文件不存在：{mp}", file=sys.stderr)
            return 2
        check_manifest(mp, errors)
        checked.append(str(mp))

    if args.target:
        d = pathlib.Path(args.target)
        if not d.exists():
            print(f"目录不存在：{d}", file=sys.stderr)
            return 2
        if d.is_file():
            if d.name in DAILY_COPY_NAMES or d.name == X_DAILY_NAME:
                check_distribution(d, errors, warns)
            else:
                check_script(d, "hant" in d.name.lower(), errors, warns)
            checked.append(str(d))
        else:
            for fname, is_hant in [("script.txt", False), ("script-zh-hant.txt", True)]:
                p = d / fname
                if p.exists():
                    check_script(p, is_hant, errors, warns)
                    checked.append(fname)
            visual_specs = [
                ("screen-captions.txt", False),
                ("screen-captions-zh-hant.txt", False),
                ("標題.txt", False),
                ("標題-zh-hant.txt", False),
                ("标题.txt", False),
                ("标题-zh-hant.txt", False),
                ("封面文字.txt", False),
                ("封面文字-zh-hant.txt", False),
                ("简介-B站.txt", True),
                ("简介-视频号.txt", True),
                ("簡介-YouTube.txt", True),
            ]
            for fname, check_links in visual_specs:
                p = d / fname
                if p.exists():
                    check_visual(p, check_links, errors, warns)
                    checked.append(fname)
            checked.extend(check_video_titles(d, errors, warns))
            for folder in (d, d / "分发元数据"):
                for fname in DAILY_COPY_NAMES:
                    p = folder / fname
                    if p.is_file():
                        check_distribution(p, errors, warns)
                        checked.append(str(p.relative_to(d)))
            check_three_piece_consistency(d, errors)
            manifest = d / "画面素材清单.md"
            if manifest.is_file():
                manifest_text = manifest.read_text(encoding="utf-8-sig")
                if X_STATIC_MANIFEST_MARKER in manifest_text:
                    check_manifest(manifest, errors)
                    checked.append(str(manifest.relative_to(d)))

    if not checked:
        parser.print_help()
        return 2

    print(f"已检查文件（{len(checked)} 个）：{', '.join(checked)}")
    if errors:
        print(f"\n❌ 硬错误（{len(errors)} 项，必须修改后再交审稿/入台）：")
        for e in errors:
            print(f"  - {e}")
    else:
        print("\n✅ 硬错误：0 项")

    if warns:
        print(f"\n⚠️ 节奏与表达预警（{len(warns)} 项，建议人工复核）：")
        for w in warns:
            print(f"  - {w}")
    else:
        print("✅ 节奏与表达预警：0 项")

    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
