import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderNote } from "./render.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function fixture(markdown) {
  const dir = mkdtempSync(join(tmpdir(), "wx-render-test-"));
  mkdirSync(join(dir, "images"), { recursive: true });
  writeFileSync(join(dir, "images", "cover.png"), PNG);
  writeFileSync(join(dir, "images", "inline.png"), PNG);
  writeFileSync(join(dir, "note.md"), markdown);
  mkdirSync(join(dir, "out"), { recursive: true });
  return dir;
}

function sampleNote(title = "公众号渲染验收标题") {
  return `---\ntitle: ${title}\ncover: images/cover.png\n---\n\n第一段 **重点** 内容。\n\n![[images/inline.png]]\n\n## 小标题\n\n- 条目一\n- 条目二\n`;
}

test("渲染真实 note.md 结构：内联 CSS、无 style 标签、无 Obsidian 残留并产出图片清单", async () => {
  const dir = fixture(sampleNote());
  const payload = await renderNote(join(dir, "note.md"), { out: join(dir, "out"), dryRun: true, author: "羊毛团" });
  assert.equal(payload.title, "公众号渲染验收标题");
  assert.equal(payload.author, "羊毛团");
  assert.equal(payload.images.length, 1);
  assert.equal(payload.cover.mime, "image/jpeg");
  assert.equal(payload.cover.width, 900);
  assert.equal(payload.cover.height, 383);
  assert.equal(payload.cover.crop_ratio, "2.35:1");
  assert.match(payload.html, /<section id="wenyan" style=/);
  assert.match(payload.html, /<img src="images\/inline\.png"[^>]*style=/);
  assert.equal(/<style\b/i.test(payload.html), false);
  assert.equal(/!\[\[/.test(payload.html), false);
  assert.equal(payload.validation.external_style_tag, false);
  assert.equal(payload.validation.obsidian_embed_residue, false);
  assert.equal(payload.validation.local_images, 1);
  assert.ok(payload.cover.sha256.match(/^[a-f0-9]{64}$/));
  assert.ok(existsSync(join(dir, "out", "wechat-article.html")));
  assert.ok(existsSync(join(dir, "out", "wechat-payload.json")));
  assert.ok(existsSync(join(dir, "out", payload.cover.package_file)));
});

test("标题超过 64 字硬失败", async () => {
  const longTitle = "长".repeat(65);
  const dir = fixture(sampleNote(longTitle));
  await assert.rejects(
    renderNote(join(dir, "note.md"), { out: join(dir, "out"), dryRun: true }),
    /超过 64 字硬限制/
  );
});

test("缺失正文图片或封面会硬失败，不产生半吊子投递包", async () => {
  const dir = fixture(`---\ntitle: 缺图测试\ncover: images/cover.png\n---\n\n![图](images/missing.png)\n`);
  await assert.rejects(
    renderNote(join(dir, "note.md"), { out: join(dir, "out"), dryRun: true }),
    /图片不存在/
  );

  const noCover = fixture(`---\ntitle: 无封面测试\n---\n\n正文\n`);
  await assert.rejects(
    renderNote(join(noCover, "note.md"), { out: join(noCover, "out"), dryRun: true }),
    /缺少 cover/
  );
});

test("Markdown 图片语法封面同样接受，外链正文图片被拒绝", async () => {
  const dir = fixture(`---\ntitle: 外链拒绝测试\ncover: ![cover](images/cover.png)\n---\n\n![外链](https://example.com/a.png)\n`);
  await assert.rejects(
    renderNote(join(dir, "note.md"), { out: join(dir, "out"), dryRun: true }),
    /不允许外链或 data 图片/
  );
});

test("首个 H1 与 frontmatter 标题重复时不会在正文重复渲染", async () => {
  const dir = fixture(`---\ntitle: 同一标题\ncover: images/cover.png\n---\n\n# 同一标题\n\n正文。\n`);
  const payload = await renderNote(join(dir, "note.md"), { out: join(dir, "out"), dryRun: true });
  assert.equal((payload.html.match(/<h1\b/g) || []).length, 0);
  assert.match(payload.html, /正文。/);
  const written = JSON.parse(readFileSync(join(dir, "out", "wechat-payload.json"), "utf8"));
  assert.equal(written.schema, "yangmao.wechat_mp_article.v1");
});

test("首个 H1 与 frontmatter 标题不同则保留为正文内容", async () => {
  const dir = fixture(`---\ntitle: 草稿标题\ncover: images/cover.png\n---\n\n# 正文自己的标题\n\n正文。\n`);
  const payload = await renderNote(join(dir, "note.md"), { out: join(dir, "out"), dryRun: true });
  assert.equal(payload.title, "草稿标题");
  assert.match(payload.html, /正文自己的标题/);
});
