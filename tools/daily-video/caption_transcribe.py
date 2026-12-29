# -*- coding: utf-8 -*-
"""Spoken-script numeral transcription for captions.

The signed narration script writes quantities in Chinese characters so the TTS
voice reads them with the correct pronunciation (两百多万 token, 九十分钟).
Those spoken forms are correct for the ear but wrong for the eye: on-screen
captions must show the written arabic form a reader expects (200 多万, 90 分钟).
This module transcribes spoken quantity words into their written form while
leaving idioms, ordinals-as-names and approximate magnitudes untouched.

The transcription is understanding-based, not a blind digit swap:
  - magnitudes convert (三百五十亿参数 -> 350 亿参数, keeping 万/亿 as units)
  - ordinals convert (第四条 -> 第 4 条, 十二月十七号 -> 12 月 17 号)
  - durations convert (一个半小时 -> 1.5 小时, 八点 -> 8 点)
  - fractions convert (十分之一 -> 1/10)
  - money slang converts (一毛钱 -> 0.1 元)
  - idioms never convert (一键, 一站式, 十几家, 唯一, 千年, 归零)
  - approximate numbers never convert (十几家, 数百, 几千)
  - measure-of-action 一遍/一次-as-in-逐家实测了一遍 stay verbatim
"""
import re

ONES = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
        "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
NUMCHAR = "零一二三四五六七八九十百千万亿两"
NUMRUN = re.compile(f"[{NUMCHAR}]+")

_UNIT = {"十": 10, "百": 100, "千": 1000}
_BIGUNIT = {"万": 10000, "亿": 100000000}


def parse_cjk_number(token):
    """Parse a CJK numeral token into (value:int, trailing_big_unit:str).

    A trailing 万/亿 is reported as a display unit rather than expanded, so
    三百五十亿 parses to (350, "亿") and renders as "350 亿" rather than a long
    digit string. Returns None when the token is not a plain number.
    """
    if not token:
        return None
    # digit-reading style, e.g. 二零二七 (year): each char is a bare digit.
    if re.fullmatch(r"[零一二三四五六七八九]{3,}", token):
        return int("".join(str(ONES[c]) for c in token)), ""
    total = 0
    section = 0
    number = 0
    used_unit = False
    trailing = ""
    for pos, ch in enumerate(token):
        if ch in ONES:
            number = ONES[ch]
        elif ch in _UNIT:
            # implicit leading one, e.g. 十五 -> 1*10 + 5
            section += (number if number else 1) * _UNIT[ch]
            number = 0
            used_unit = True
        elif ch in _BIGUNIT:
            section += number
            number = 0
            if pos == len(token) - 1 and section:
                trailing = ch
                total += section
                section = 0
            else:
                total += section * _BIGUNIT[ch]
                section = 0
            used_unit = True
        else:
            return None
    value = total + section + number
    if trailing:
        return value, trailing
    if not used_unit and len(token) == 1:
        return ONES[token], ""
    if not used_unit:
        return None
    return value, ""


# Expressions whose numerals are lexicalised, not magnitudes. They are matched
# by context overlap so a numeral token that is part of one is left verbatim.
IDIOMS = sorted([
    "一键", "一站式", "一锅", "一口气", "一图一句", "一句话", "一分为二", "一线", "一斑",
    "千年", "唯一", "零数据", "一分钱",
    "另一家", "另一款", "另一条", "另一件", "另一边",
    "第三方", "二次", "两岸", "两可",
    "喜加一",
    "十几", "几十", "数百", "数千", "数万", "几百", "几千", "几万",
    "一个", "一条", "一批", "一项", "一张", "一份", "一套", "一遍",
], key=len, reverse=True)

# Time-of-day cyclers whose quantities still mean something when multi-digit.
_CYCLERS = ("每天", "每周", "每年", "每月", "每小时", "每秒")

_MEASURE = "件款条颗个次家种名倍数天岁年层周楼份额度批"
_TIME_WORDS = ("分钟", "小时")


def _overlaps_idiom(text, start, end):
    lo = max(0, start - 3)
    hi = min(len(text), end + 3)
    ctx = text[lo:hi]
    for idiom in IDIOMS:
        idx = ctx.find(idiom)
        while idx != -1:
            abs_s = lo + idx
            abs_e = abs_s + len(idiom)
            if not (end <= abs_s or start >= abs_e):
                return idiom
            idx = ctx.find(idiom, idx + 1)
    return None


def _fmt(value, trailing):
    coef = f"{value:,}" if value >= 1000 else str(value)
    if trailing:
        return coef + " " + trailing
    return coef


def transcribe(text):
    """Transcribe spoken-script numerals in one caption line to written form."""
    # Protect 《》 titles from conversion and keep them tight (no inner spaces).
    protected = []

    def _hold(match):
        protected.append(match.group(0))
        return f"\x00{len(protected) - 1}\x00"

    work = re.sub(r"《[^》]*》", _hold, text)

    def _monthday(match):
        month = parse_cjk_number(match.group(1))
        day = parse_cjk_number(match.group(2))
        if month and day:
            return f"{month[0]} 月 {day[0]} {match.group(3)}"
        return match.group(0)

    work = re.sub(r"([一二两三四五六七八九十]{1,3})月([一二两三四五六七八九十]{1,3})(号|日)",
                  _monthday, work)

    def _monthend(match):
        month = parse_cjk_number(match.group(1))
        if month:
            return f"{month[0]} 月底"
        return match.group(0)

    work = re.sub(r"([一二两三四五六七八九十]{1,3})月底", _monthend, work)

    def _duration_range(match):
        start_value = parse_cjk_number(match.group(1))
        end_value = parse_cjk_number(match.group(2))
        if start_value and end_value:
            return f"{start_value[0]} 到 {end_value[0]}"
        return match.group(0)

    work = re.sub(r"([一二两三四五六七八九十]{1,3})到([一二两三四五六七八九十]{1,3})(?=(?:分钟|小时|秒钟|秒|天|周|个月))",
                  _duration_range, work)

    edits = []
    for m in NUMRUN.finditer(work):
        token = m.group()
        start, end = m.start(), m.end()
        prev = work[start - 1] if start else ""
        nxt = work[end] if end < len(work) else ""
        parsed = parse_cjk_number(token)
        if parsed is None:
            continue
        value, trailing = parsed
        single = len(token) == 1
        has_unit = any(c in "十百千万亿" for c in token)

        # A bare 万/亿 with value 0 is not a number at all: it is the display
        # unit suffix of an already-arabic coefficient (4,100 亿, 200 多万).
        # parse_cjk_number reads the lone suffix as (0, ""), which would otherwise
        # be rewritten to "0" and corrupt a correct caption. Skip it entirely.
        if single and token in "万亿" and value == 0:
            continue

        # Year digit-reading: 二零二七年 -> 2027 年
        if re.fullmatch(r"[零一二三四五六七八九]{4}", token) and nxt == "年":
            edits.append((start, end, "".join(str(ONES[c]) for c in token)))
            continue
        # Fraction parts: digitize now, combine in post-pass.
        if nxt == "分" and work[end:end + 2] == "分之":
            edits.append((start, end, str(value)))
            continue
        if prev == "之" and work[max(0, start - 3):start].endswith("分之"):
            edits.append((start, end, str(value)))
            continue

        idiom = _overlaps_idiom(work, start, end)
        if prev == "第":
            if idiom and idiom.startswith("第") and work[start - 1:start - 1 + len(idiom)] == idiom:
                continue
            edits.append((start, end, _fmt(value, trailing)))
            continue
        if idiom:
            # Quantities inside cyclers (每天两百多万, 每周送一小时) are real
            # magnitudes when they carry units or are multi-digit.
            if idiom in _CYCLERS and (has_unit or trailing or len(token) > 1):
                pass
            else:
                continue
        # Cardinal carrying explicit units
        if trailing or (has_unit and not single):
            edits.append((start, end, _fmt(value, trailing)))
            continue
        # Single digit cardinal only when measured or a duration/time
        # (nxt must be non-empty: "" is a substring of every string, so a trailing
        # single-digit number at end-of-line would always look "measured".)
        if single and ((nxt and nxt in _MEASURE) or any(work[end:].startswith(u) for u in _TIME_WORDS)):
            edits.append((start, end, str(value)))
            continue
        if single and nxt == "点":
            edits.append((start, end, str(value)))
            continue
        # Multi-digit plain cardinal (十五, 二十四, 一百一十)
        if not single and not has_unit and len(token) >= 2:
            edits.append((start, end, _fmt(value, "")))
            continue

    result = work
    for start, end, rep in sorted(edits, key=lambda e: e[0], reverse=True):
        result = result[:start] + rep + result[end:]

    # Fractions: X分之Y -> Y/X  (十分之一 -> 1/10)
    result = re.sub(r"(\d+) ?分之 ?(\d+)", lambda mm: f"{mm.group(2)}/{mm.group(1)}", result)
    # Half hours: N个半小时 -> N.5 小时
    def _halfhour(match):
        n = match.group(1)
        v = ONES.get(n, n) if len(n) == 1 else n
        return f"{v}.5 小时"

    result = re.sub(r"([一二两三四五六七八九]) ?个半小时", _halfhour, result)
    # Money slang: 一毛钱 -> 0.1 元
    result = result.replace("一毛钱", "0.1 元")
    # Restore protected titles.
    def _unhold(match):
        return protected[int(match.group(1))]

    result = re.sub(r"\x00(\d+)\x00", _unhold, result)
    # Spacing: separate digits from adjacent CJK characters.
    result = re.sub(r"([一-鿿])(\d)", r"\1 \2", result)
    result = re.sub(r"(\d)([一-鿿])", r"\1 \2", result)
    # Book titles stay tight regardless.
    result = re.sub(r"《[^》]*》", lambda mm: mm.group(0).replace(" ", ""), result)
    # Tech capacity units stay tight to their digits (17GB).
    result = re.sub(r"(\d) (GB|MB|TB|KB)\b", r"\1\2", result)
    result = re.sub(r" {2,}", " ", result).strip()
    return result


def residual_numerals(text):
    """Return the CJK-numeral tokens still present after transcription.

    Tokens that survive by design (idioms, approximations, measure-of-action)
    are fine; this exists so the gate can list what was deliberately left.
    """
    return NUMRUN.findall(transcribe(text))
