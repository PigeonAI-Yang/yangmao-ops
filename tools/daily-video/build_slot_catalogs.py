import os
"""Build/rebuild slot catalogs for all modern templates into video/templates/slots/.

Deterministic extraction: data-var-text slots + data-composition-variables
schema + media references + animation durations. Capacities are measured in
CJK-weighted width units using the sample text as proven-fit baseline
(soft cap 1.25x, hard cap 1.5x). Curated per-template metadata (intent,
content types, fit windows) lives in CURATED below and is the human/AI-facing
selection guide.
"""
import json
import re
from pathlib import Path

ROOT = Path(os.environ.get("YANGMAO_WORKSPACE", r"J:/PigeonYang/yangmao-workspace"))
BASE = ROOT / "video/templates/openmotion-projects"
OUTDIR = ROOT / "video/templates/slots"

MODERN = ["miejiang-choice", "miejiang-claim", "miejiang-deadline", "miejiang-eligibility",
          "miejiang-factcheck", "miejiang-find", "miejiang-product-update", "miejiang-quota",
          "miejiang-receipt", "miejiang-summary", "miejiang-tool-call", "sketch-explainer-review",
          "miejiang-evidence", "miejiang-compare", "miejiang-community",
          "miejiang-ppt-big", "miejiang-ppt-mid", "miejiang-ppt-text"]

CURATED = {
    "miejiang-choice": {"title": "咩酱帮你选", "intent": "恰好两种读者处境对应两条建议",
                        "content_types": ["两种处境对比", "选购/订阅决策"],
                        "anim_seconds": 10.4, "voiced": False,
                        "fit": "10-13s；超13s后画面停在两条建议上可接受"},
    "miejiang-claim": {"title": "咩酱带你领", "intent": "有领取条件、步骤与到账结果的优惠",
                       "content_types": ["领取教程", "新人礼/积分活动"],
                       "anim_seconds": 14.8, "voiced": False,
                       "fit": "13-17s；券面数字和步骤文字短，容量风险低"},
    "miejiang-deadline": {"title": "咩酱盯截止", "intent": "原时区与读者时区双标截止日",
                          "content_types": ["活动截止", "跨时区时间换算"],
                          "anim_seconds": 6.8, "voiced": True,
                          "fit": "6.5-9s；有声模板，口播节奏已嵌入"},
    "miejiang-eligibility": {"title": "咩酱验资格", "intent": "顺序核验 3 条领取条件",
                             "content_types": ["资格核验", "门槛逐条检查"],
                             "anim_seconds": 6.9, "voiced": True,
                             "fit": "6.5-9s；固定3条，拒绝点不在第3项时要改闸门动作（见 TEMPLATE.md）"},
    "miejiang-factcheck": {"title": "咩酱对答案", "intent": "用原始记录核对并纠正 AI 回答",
                           "content_types": ["事实核对", "费用纠错"],
                           "anim_seconds": 9.4, "voiced": True,
                           "fit": "9-11s"},
    "miejiang-find": {"title": "咩酱帮你找（固定片尾）", "intent": "全部新日报统一片尾",
                      "content_types": ["固定片尾"], "anim_seconds": 8.6, "voiced": False,
                      "fit": "固定8.6s，不参数化内容；邀请语走音频模板"},
    "miejiang-product-update": {"title": "咩酱看更新", "intent": "有具体例子的产品/模型更新",
                                "content_types": ["产品更新", "模型发布", "版本变化"],
                                "anim_seconds": 12.8, "voiced": False,
                                "fit": "12-15s"},
    "miejiang-quota": {"title": "咩酱盯额度", "intent": "额度上限与下次重置时间",
                       "content_types": ["额度/配额提醒", "用量重置"],
                       "anim_seconds": 10.2, "voiced": True,
                       "fit": "10-12s"},
    "miejiang-receipt": {"title": "咩酱拆账单", "intent": "费用按两种费率分段计算、最后省了多少",
                         "content_types": ["费用拆解", "省钱算账"],
                         "anim_seconds": 18.0, "voiced": False,
                         "fit": "16-19s"},
    "miejiang-summary": {"title": "摘要舞台", "intent": "1～6 条当期摘要",
                         "content_types": ["固定摘要位"], "anim_seconds": 18.4, "voiced": False,
                         "fit": "已由 openmotion_summary.py 机器生成，作为参照实现"},
    "miejiang-tool-call": {"title": "咩酱接工具", "intent": "展示 AI 调工具、收回执并转回复",
                           "content_types": ["工具调用演示", "agent 流程"],
                           "anim_seconds": 6.8, "voiced": True,
                           "fit": "6.5-8.5s"},
    "sketch-explainer-review": {"title": "手绘流程讲解", "intent": "三条要点+一条易漏回查",
                                "content_types": ["流程讲解", "公告要点提炼"],
                                "anim_seconds": 7.8, "voiced": False,
                                "fit": "7.5-9.5s"},
    "miejiang-evidence": {"title": "咩酱看证据", "intent": "官方页面截图配结论字幕",
                          "content_types": ["官方 FAQ/定价页", "迁移/帮助中心截图"],
                          "anim_seconds": 12.0, "voiced": False,
                          "fit": "10-14s；全景→推近→总结，尾部定格"},
    "miejiang-compare": {"title": "咩酱算一笔", "intent": "数字对照与截图证据同框",
                          "content_types": ["费率对比", "价格/分数/倍数"],
                          "anim_seconds": 9.0, "voiced": False,
                          "fit": "8-11s；文字为主、图作侧证，静态构图"},
    "miejiang-community": {"title": "咩酱看实测", "intent": "社区帖截图配一句引述与判断",
                            "content_types": ["NodeSeek/V2EX/LinuxDo", "网友实测/翻车"],
                            "anim_seconds": 10.0, "voiced": False,
                            "fit": "9-12s；竖图侧证，尾部定格"},
    "miejiang-ppt-big": {"title": "\u54a9\u9171\u5927\u56fe\u9875", "intent": "\u56fe\u672c\u8eab\u662f\u4e3b\u89d2\uff08\u56fe\u8868/\u754c\u9762/\u4ef7\u76ee\u9875\uff09\uff0c\u6587\u5b57\u53ea\u8d77\u6807\u9898\u6ce8\u811a\u4f5c\u7528",
                          "content_types": ["\u6709\u770b\u5934\u7684\u622a\u56fe", "\u56fe\u8868", "\u754c\u9762\u5b9e\u62cd"],
                          "anim_seconds": 12.0, "voiced": False,
                          "fit": "\u4efb\u610f\u65f6\u957f\uff1b\u9759\u6001\u9875+\u5165\u573a\u6de1\u5165\uff0c\u5c3e\u90e8\u5b9a\u683c\uff0c\u65e0\u8fd0\u955c"},
    "miejiang-ppt-mid": {"title": "\u54a9\u9171\u56fe\u6587\u9875", "intent": "\u56fe\u4e00\u822c\u4f46\u9700\u5bf9\u7167\u8bb2\u89e3\uff0c\u56fe\u6587\u5e76\u91cd",
                          "content_types": ["\u8981\u70b9\u5bf9\u7167\u622a\u56fe", "\u4e09\u9879\u4ee5\u5185\u77ed\u53e5\u8bb2\u89e3"],
                          "anim_seconds": 12.0, "voiced": False,
                          "fit": "\u4efb\u610f\u65f6\u957f\uff1b\u9759\u6001\u9875+\u5165\u573a\u6de1\u5165\uff0c\u5c3e\u90e8\u5b9a\u683c\uff0c\u65e0\u8fd0\u955c"},
    "miejiang-ppt-text": {"title": "\u54a9\u9171\u9605\u8bfb\u9875", "intent": "\u56fe\u662f\u6dfb\u5934\uff0c\u6587\u5b57\u662f\u753b\u9762\u4e3b\u89d2\uff0c\u8fb9\u542c\u8fb9\u8bfb",
                           "content_types": ["\u5feb\u8baf\u6761\u76ee", "\u793e\u533a\u6761\u76ee", "\u591a\u884c\u8bf4\u660e"],
                           "anim_seconds": 12.0, "voiced": False,
                           "fit": "\u4efb\u610f\u65f6\u957f\uff1b\u9759\u6001\u9875+\u5165\u573a\u6de1\u5165\uff0c\u5c3e\u90e8\u5b9a\u683c\uff0c\u65e0\u8fd0\u955c"},
}


def width_units(text):
    w = 0.0
    for ch in text:
        o = ord(ch)
        if o >= 0x2E80 or 0xFF01 <= o <= 0xFF5E or ch == "　":
            w += 1.0
        elif ch == " ":
            w += 0.3
        else:
            w += 0.55
    return w


def extract(template):
    cdir = BASE / template / "compositions"
    comps = {}
    for f in sorted(cdir.iterdir()):
        if f.suffix != ".html":
            continue
        src = f.read_text(encoding="utf-8-sig", errors="ignore")
        dur = re.search(r'data-duration="([\d.]+)"', src)
        schema_vars = {}
        m = re.search(r"data-composition-variables='([^']+)'", src)
        if m:
            try:
                for var in json.loads(m.group(1)):
                    schema_vars[var["id"]] = var.get("label", "")
            except Exception:
                pass
        slots = []
        image_slots = []
        for sm in re.finditer(r'<(\w+)((?:[^>"]|"[^"]*")*?)data-var-text="([^"]+)"((?:[^>"]|"[^"]*")*)>([^<]*)', src):
            example = sm.group(5).strip()
            w = width_units(example)
            slots.append({
                "key": sm.group(3), "tag": sm.group(1), "label": schema_vars.get(sm.group(3), ""),
                "example": example, "example_width": round(w, 1),
                "cap_soft": round(max(w * 1.25, w + 1.0), 1), "cap_hard": round(max(w * 1.5, w + 2.0), 1),
            })
        for im in re.finditer(r'<(\w+)([^>]*?)data-var-src="([^"]+)"([^>]*)>', src):
            attrs = im.group(2) + im.group(4)
            key = im.group(3)
            ratio = re.search(r'data-slot-aspect-ratio="([^"]+)"', attrs)
            image_slots.append({"key": key, "tag": im.group(1),
                                "aspect_ratio": ratio.group(1) if ratio else None,
                                "required": True})
        media = []
        for im in re.finditer(r"<img([^>]*)>", src):
            srcm = re.search(r'src="([^"]+)"', im.group(1))
            idm = re.search(r'id="([^"]+)"', im.group(1))
            if srcm:
                media.append({"src": srcm.group(1), "id": idm.group(1) if idm else None})
        comps[f.name] = {"data_duration": dur.group(1) if dur else None,
                         "text_slots": slots, "image_slots": image_slots, "media": media,
                         "schema_var_count": len(schema_vars)}
    return comps


def main():
    OUTDIR.mkdir(parents=True, exist_ok=True)
    index_rows = []
    for name in MODERN:
        cur = CURATED[name]
        comps = extract(name)
        cat = {
            "template": name, "title": cur["title"], "intent": cur["intent"],
            "content_types": cur["content_types"], "anim_seconds": cur["anim_seconds"],
            "voiced": cur["voiced"], "tail_behaviour": "hold", "fit_window": cur["fit"],
            "source_dir": f"video/templates/openmotion-projects/{name}",
            "compositions": comps,
        }
        (OUTDIR / f"{name}.json").write_text(json.dumps(cat, ensure_ascii=False, indent=2), encoding="utf-8")
        n_slots = sum(len(c["text_slots"]) for c in comps.values())
        n_media = sum(len(c["media"]) + len(c.get("image_slots", [])) for c in comps.values())
        index_rows.append({"template": name, "title": cur["title"], "intent": cur["intent"],
                           "content_types": cur["content_types"], "anim_seconds": cur["anim_seconds"],
                           "text_slots": n_slots, "media_refs": n_media, "voiced": cur["voiced"],
                           "fit_window": cur["fit"]})
    (OUTDIR / "index.json").write_text(json.dumps(index_rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"catalogs: {len(index_rows)} templates -> {OUTDIR}")
    for r in index_rows:
        print(f"  {r['template']}: {r['text_slots']} slots, {r['media_refs']} media, {r['anim_seconds']}s")


if __name__ == "__main__":
    main()
