const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const url = require("node:url");
const { spawnSync } = require("node:child_process");

const converterPath = path.join(__dirname, "../tools/x-article-publish/final-text-to-note.mjs");
const quotePathHelper = path.join(__dirname, "../tools/x-article-publish/quote-copy-path.mjs");
const mdPath = path.join(__dirname, "../tools/x-article-publish/md.js");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ym-file-delivery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writePackage(dir, finalText, hook = "钩帖第一段。\n\n钩帖第二段。") {
  fs.mkdirSync(path.join(dir, "cover"), { recursive: true });
  fs.mkdirSync(path.join(dir, "images"), { recursive: true });
  fs.writeFileSync(path.join(dir, "FINAL-TEXT.md"), finalText);
  fs.writeFileSync(path.join(dir, "cover", "cover-21x9.png"), png);
  fs.writeFileSync(path.join(dir, "hook-x.txt"), hook);
}

test("canonical FINAL-TEXT package converts into note.md, images and quote-copy.txt through the CLI", async (t) => {
  const root = tempRoot(t);
  const input = path.join(root, "delivery");
  const output = path.join(root, "out");
  fs.mkdirSync(input, { recursive: true });
  writePackage(input, [
    "# 测试标题：文件交付一键转换",
    "",
    "第一段 **保留加粗**。",
    "",
    "![示意图 1](<images/fig one (1).png>)",
    "",
    "## 小节",
    "",
    "- 甲",
    "- 乙",
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(input, "images", "fig one (1).png"), png);

  const run = spawnSync(process.execPath, [converterPath, input, output], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.inline_images, 1);
  assert.equal(report.image_refs, 1);

  const notePath = path.join(output, "note.md");
  const note = fs.readFileSync(notePath, "utf8");
  assert.match(note, /^---\ntitle: 测试标题：文件交付一键转换\ncover: images\/cover-21x9\.png\n---/);
  assert.match(note, /!\[示意图 1\]\(images\/fig-one-1\.png\)/);
  assert.equal(fs.readFileSync(path.join(output, "quote-copy.txt"), "utf8"), "钩帖第一段。\n\n钩帖第二段。\n");
  assert.ok(fs.existsSync(path.join(output, "images", "cover-21x9.png")));
  assert.ok(fs.existsSync(path.join(output, "images", "fig-one-1.png")));
  assert.ok(fs.existsSync(path.join(output, "file-delivery-report.json")));

  const { parseNote } = await import(url.pathToFileURL(mdPath).href);
  const parsed = parseNote(note);
  assert.equal(parsed.title, "测试标题：文件交付一键转换");
  assert.equal(parsed.coverRef, "images/cover-21x9.png");
  assert.equal(parsed.segments.filter((s) => s.type === "image").length, 1);
  const texts = parsed.segments.flatMap((s) => (s.texts || []).map((x) => x.t));
  assert.equal(texts.includes("测试标题：文件交付一键转换"), false);
  assert.ok(texts.some((x) => x.includes("第一段 保留加粗。")));

  const rerun = spawnSync(process.execPath, [converterPath, input, output], { encoding: "utf8" });
  assert.equal(rerun.status, 0, rerun.stderr);
});

test("default conversion runs in place without mutating FINAL-TEXT.md or hook-x.txt", async (t) => {
  const root = tempRoot(t);
  const { convertFileDelivery } = await import(url.pathToFileURL(converterPath).href);
  const input = path.join(root, "in-place");
  fs.mkdirSync(input, { recursive: true });
  const finalText = "# 原地标题\n\n正文。\n";
  writePackage(input, finalText, "原地钩帖");
  const report = convertFileDelivery(input);
  assert.equal(report.output_dir, input);
  assert.ok(fs.existsSync(path.join(input, "note.md")));
  assert.ok(fs.existsSync(path.join(input, "images", "cover-21x9.png")));
  assert.equal(fs.readFileSync(path.join(input, "quote-copy.txt"), "utf8"), "原地钩帖\n");
  assert.equal(fs.readFileSync(path.join(input, "FINAL-TEXT.md"), "utf8"), finalText);
  assert.equal(fs.readFileSync(path.join(input, "hook-x.txt"), "utf8"), "原地钩帖");
});

test("missing and remote images fail before any publish packet is written", async (t) => {
  const root = tempRoot(t);
  const { convertFileDelivery } = await import(url.pathToFileURL(converterPath).href);

  const missingInput = path.join(root, "missing");
  const missingOutput = path.join(root, "missing-out");
  fs.mkdirSync(missingInput, { recursive: true });
  writePackage(missingInput, "# 标题\n\n正文。\n\n![缺图](images/not-there.png)\n");
  assert.throws(() => convertFileDelivery(missingInput, missingOutput), /missing_image/);
  assert.equal(fs.existsSync(path.join(missingOutput, "note.md")), false);

  const remoteInput = path.join(root, "remote");
  const remoteOutput = path.join(root, "remote-out");
  fs.mkdirSync(remoteInput, { recursive: true });
  writePackage(remoteInput, "# 标题\n\n正文。\n\n![远程](https://example.com/a.png)\n");
  assert.throws(() => convertFileDelivery(remoteInput, remoteOutput), /remote_image_unsupported/);
  assert.equal(fs.existsSync(path.join(remoteOutput, "note.md")), false);
});

test("in-place conversion fails closed instead of overwriting a different existing image", async (t) => {
  const root = tempRoot(t);
  const { convertFileDelivery } = await import(url.pathToFileURL(converterPath).href);
  const input = path.join(root, "collision");
  fs.mkdirSync(input, { recursive: true });
  writePackage(input, "# 标题\n\n正文。\n");
  fs.writeFileSync(path.join(input, "images", "cover-21x9.png"), Buffer.from("different existing image"));
  assert.throws(() => convertFileDelivery(input, input), /output_image_collision/);
  assert.equal(fs.existsSync(path.join(input, "note.md")), false);
  assert.equal(fs.readFileSync(path.join(input, "images", "cover-21x9.png"), "utf8"), "different existing image");
});

test("quote copy resolution prefers quote-copy.txt and falls back to hook-x.txt", async (t) => {
  const root = tempRoot(t);
  const { resolveQuoteCopy } = await import(url.pathToFileURL(quotePathHelper).href);
  const note = path.join(root, "note.md");
  fs.writeFileSync(note, "# x\n");
  fs.writeFileSync(path.join(root, "hook-x.txt"), "hook");
  assert.equal(resolveQuoteCopy(note).source, "hook-x.txt");
  assert.equal(resolveQuoteCopy(note).path, path.join(root, "hook-x.txt"));
  fs.writeFileSync(path.join(root, "quote-copy.txt"), "quote");
  assert.equal(resolveQuoteCopy(note).source, "quote-copy.txt");
  assert.equal(resolveQuoteCopy(note).path, path.join(root, "quote-copy.txt"));
  assert.equal(resolveQuoteCopy(note, path.join(root, "custom.txt")).source, "--quote-copy");
});
