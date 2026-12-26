from pathlib import Path

import check_bulletin_copy as checker


def valid_daily_text() -> str:
    body = (
        "今天 3 件大事、免费工具和社区资讯一次看完👇\n\n"
        "01｜第一个主题\n"
        "→ 第一条事实，数字 123 与边界说明\n"
        "→ 第二条事实，数字 456 与适用条件\n"
        "→ 第三条事实，数字 789 与来源口径\n\n"
        "🛠 免费工具\n"
        "→ 工具甲：免费开放本地使用\n\n"
        "📌 社区资讯\n"
        "→ 社区观察仅作示例\n"
    )
    return body + "补充说明" * 180


def test_daily_x_structure_accepts_canonical_and_rejects_report_format():
    errors = []
    checker.check_daily_x_structure(valid_daily_text(), "valid", errors)
    assert errors == []

    report = (
        "12 月 23 日 AI 羊毛日报（文字版）\n\n"
        "【主线】\n"
        "1. 一段式摘要\n"
        "【免费实用工具精选】\n"
        "【社区资讯速览】\n"
        "关注羊毛团"
    )
    checker.check_daily_x_structure(report, "report", errors)
    assert any("报告体" in e for e in errors)
    assert any("正文" in e or "字符数" in e for e in errors)


def test_three_piece_consistency_uses_single_canonical_x_section(tmp_path: Path):
    daily = valid_daily_text()
    errors = []
    (tmp_path / checker.X_DAILY_NAME).write_text(daily, encoding="utf-8")
    (tmp_path / checker.X_COMPANION_NAME).write_bytes(
        (daily.replace("\n", "\r\n") + "\r\n").encode("utf-8")
    )
    (tmp_path / "分发文案.txt").write_bytes(
        ("==B站==\n简介\n\n== X （ 日报配套帖文 ） ==\r\n" + daily + "\r\n").encode("utf-8")
    )
    checker.check_three_piece_consistency(tmp_path, errors)
    assert errors == []

    (tmp_path / checker.X_COMPANION_NAME).write_text("缩水摘要", encoding="utf-8")
    checker.check_three_piece_consistency(tmp_path, errors)
    assert any("不一致" in e and checker.X_COMPANION_NAME in e for e in errors)


def test_legacy_x_headers_cannot_impersonate_daily_companion():
    text = "==X（简体）==\n一段正文\n\n==X（繁體）==\n另一段正文\n"
    body, section_error = checker.daily_x_section(text)
    assert body is None
    assert "旧/禁用" in section_error
    assert checker.is_forbidden_x_header("X（简体）")
    assert checker.is_daily_x_header(" X ( 日报配套帖文 ) ")


def test_manifest_rejects_video_ppt_missing_nonascii_and_ignores_explanations(tmp_path: Path):
    static = tmp_path / "concepts" / "ok.png"
    static.parent.mkdir()
    static.write_bytes(b"png")
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"mp4")
    nonascii = tmp_path / "concepts" / "概念.png"
    nonascii.write_bytes(b"png")
    manifest = tmp_path / "画面素材清单.md"
    manifest.write_text(
        "# 清单（全 ASCII 静态图机器令牌）\n\n"
        "## 总说明\n"
        "模板支持 `.png`，拒绝 `.mp4`，旧稿曾有 `PPT` 占位。\n\n"
        "## 主线\n"
        "1. **主线01 测试**\n"
        f"   - 图片：`{static}`（说明里的 `.mp4` 与 `PPT` 不是首个机器令牌）\n"
        f"   - 视频：`{video}`\n"
        "   - 占位：`PPT`\n"
        f"   - 缺图：`{tmp_path / 'missing.jpg'}`\n"
        f"   - 概念：`{nonascii}`\n",
        encoding="utf-8",
    )
    errors = []
    checker.check_manifest(manifest, errors)
    joined = "\n".join(errors)
    assert "视频不是静态图" in joined
    assert "PPT 占位" in joined
    assert "文件不存在" in joined
    assert "非 ASCII" in joined
    assert not any(str(static) in error for error in errors)


def test_manifest_accepts_existing_ascii_static_files(tmp_path: Path):
    static = tmp_path / "concepts" / "ok.png"
    static.parent.mkdir()
    static.write_bytes(b"png")
    manifest = tmp_path / "画面素材清单.md"
    manifest.write_text(
        "# 清单（全 ASCII 静态图机器令牌）\n\n"
        "## 总说明\n当前模板仅支持 `.png`，说明里的 `.mp4` 和 `PPT` 不是机器令牌。\n\n"
        "## 主线\n"
        "1. **主线01 测试**\n"
        f"   - 图片：`{static}`\n",
        encoding="utf-8",
    )
    errors = []
    checker.check_manifest(manifest, errors)
    assert errors == []
    assert checker.X_STATIC_MANIFEST_MARKER in manifest.read_text(encoding="utf-8")


def test_video_titles_reject_splice_date_tail_overlong_and_missing_candidates(tmp_path: Path):
    (tmp_path / "标题-B站.txt").write_text(
        "圣诞重置季连环炸：OpenAI 明早8点前第二轮重置，腾讯三连送+Grok 4.8 官宣：12 月 26 日 AI 羊毛日报",
        encoding="utf-8",
    )
    (tmp_path / "短标题-视频号.txt").write_text(
        "OpenAI明早8点免费额度重置来了赶紧看",
        encoding="utf-8",
    )
    errors: list[str] = []
    warns: list[str] = []
    checker.check_video_titles(tmp_path, errors, warns)
    joined = "\n".join(errors)
    assert "过长" in joined
    assert "硬拼" in joined
    assert "废尾巴" in joined
    assert "標題-YouTube.txt" in joined
    assert "英文厂商/模型名" in joined
    assert "title-candidates.md" in joined


def test_video_titles_accept_high_ctr_five_pick_one_pack(tmp_path: Path):
    (tmp_path / "标题-B站.txt").write_text(
        "OpenAI 又悄悄把额度拉满了！但明早 8 点前不用就作废？",
        encoding="utf-8",
    )
    (tmp_path / "標題-YouTube.txt").write_text(
        "OpenAI 額度又悄悄拉滿了！明早 8 點前不用就過期？三家聖誕重置規則差太大",
        encoding="utf-8",
    )
    (tmp_path / "短标题-视频号.txt").write_text(
        "AI额度又回满了！明早8点清零",
        encoding="utf-8",
    )
    (tmp_path / "title-candidates.md").write_text(
        "# 标题 5 选 1 候选\n"
        "1. [损失倒计时] OpenAI 又悄悄把额度拉满了！但明早 8 点前不用就作废？\n"
        "2. [反差冲突] 同样是圣诞免费重置，OpenAI、谷歌这波有人白赚有人亏麻了\n"
        "3. [极限结果] 圣诞全员满血复活！OpenAI 二轮重置，腾讯直接砸 100 亿 Token\n"
        "4. [价格落差] 别再傻傻交月费！OpenAI、谷歌齐放水，年底这波直接白嫖\n"
        "5. [封面互补] 为什么你的 OpenAI 突然回满 100%？但选错顺序可能血亏\n",
        encoding="utf-8",
    )
    errors: list[str] = []
    warns: list[str] = []
    checked = checker.check_video_titles(tmp_path, errors, warns)
    assert errors == []
    assert set(checked) == {
        "标题-B站.txt",
        "標題-YouTube.txt",
        "短标题-视频号.txt",
        "title-candidates.md",
    }
