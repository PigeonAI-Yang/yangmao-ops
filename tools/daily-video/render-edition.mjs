import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir, writeFile, readdir, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';

const [projectArg, outputArg, firstArg, lastArg, workersArg, phoneArg] = process.argv.slice(2);
function frameUsageError(param, received, expectation) {
  console.error(`render-edition 帧号参数错误：${param} 收到 ${JSON.stringify(received)}。${expectation}。正确示例：node render-edition.mjs <project> <out> "0:30" 0 1 full`);
  console.error(`render-edition frame argument error: ${param} received ${JSON.stringify(received)}. ${expectation}. Correct example: node render-edition.mjs <project> <out> "0:30" 0 1 full`);
  process.exit(2);
}
function nonNegativeFrame(value, param) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    frameUsageError(param, value, '必须是非负整数帧号 / must be a non-negative integer frame number');
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    frameUsageError(param, value, '必须是非负整数帧号 / must be a non-negative integer frame number');
  }
  return parsed;
}
if (!projectArg || !outputArg || !firstArg || lastArg === undefined) {
  frameUsageError('arguments', process.argv.slice(2), '必须提供 project、output、first/spans、last、workers、mode / project, output, first-or-spans, last, workers and mode are required');
}
const workers = Number(workersArg ?? 1);
if (!Number.isInteger(workers) || workers < 1) {
  frameUsageError('workers', workersArg, 'workers 必须是正整数，且 spans 数量必须等于 workers / must be a positive integer matching the span count');
}
let spans = null;
let first;
if (firstArg.includes(':')) {
  spans = firstArg.split(',').map((piece, index) => {
    const parts = piece.split(':');
    if (parts.length !== 2) {
      frameUsageError(`spans[${index}]`, piece, '每个区间必须是 start:stop / each span must be start:stop');
    }
    const start = nonNegativeFrame(parts[0], `spans[${index}].start`);
    const stop = nonNegativeFrame(parts[1], `spans[${index}].stop`);
    if (stop <= start) {
      frameUsageError(`spans[${index}]`, piece, 'stop 必须大于 start / stop must be greater than start');
    }
    return [start, stop];
  });
  if (spans.length !== workers) {
    frameUsageError('spans.length', `${spans.length} (workers=${workers})`, 'spans.length 必须等于 workers，例如 workers=2 时传 "0:30,30:60" / spans.length must equal workers');
  }
  first = spans[0][0];
} else {
  first = nonNegativeFrame(firstArg, 'first');
}
const last = nonNegativeFrame(lastArg, 'last');
if (!spans && last <= first) {
  frameUsageError('first,last', `${first}:${last}`, 'last 必须大于 first；如需分段请传 "0:30,30:60" / last must be greater than first');
}
const project = resolve(projectArg);
const out = resolve(outputArg);
const phone = phoneArg === "phone"; const fps = phone ? 15 : 30;
// hyperframes dist internals are hash-named build artifacts that change on every
// upgrade (0.10.52 refresh destroyed the pinned filenames). Discover the barrel
// file for each symbol by scanning export statements at runtime instead.
const distDir = 'J:/Users/yangda01/AppData/Local/npm-cache/_npx/702923228c2ce1e6/node_modules/hyperframes/dist';
const dist = pathToFileURL(distDir).href;
async function importSymbol(symbol) {
  const files = (await readdir(distDir)).filter(n => n.endsWith('.js')).sort();
  // Semantically named barrel files are the stable references across upgrades;
  // chunk-*.js internals are matched only as a fallback.
  const ordered = [...files.filter(n => !n.startsWith('chunk-')), ...files.filter(n => n.startsWith('chunk-'))];
  for (const name of ordered) {
    let source;
    try {
      source = await readFile(join(distDir, name), 'utf8');
    } catch {
      continue;
    }
    const exported = [...source.matchAll(/export\s*\{([^}]*)\}/gs)]
      .flatMap(m => m[1].split(',').map(s => s.trim().split(/\s+as\s+/).pop()));
    if (exported.includes(symbol)) {
      const mod = await import(dist + '/' + name);
      if (typeof mod[symbol] === 'function') return { [symbol]: mod[symbol] };
    }
  }
  throw new Error(`hyperframes dist no longer exports ${symbol}; renderer needs a maintainer`);
}
async function importSymbols(symbols) {
  const out = {};
  for (const symbol of symbols) Object.assign(out, await importSymbol(symbol));
  return out;
}
const { bundleWithLocalizedFonts } = await importSymbols(['bundleWithLocalizedFonts']);
const { serveStaticProjectHtml } = await importSymbols(['serveStaticProjectHtml']);
const { openSettledCompositionPage, seekCompositionTimelineOnly, settleCompositionSeek } =
  await importSymbols(['openSettledCompositionPage', 'seekCompositionTimelineOnly', 'settleCompositionSeek']);

// T5 render input lock (2026-12-10 remediation): refuse to render any project
// whose inputs drifted after assembly. Patching after assembly is the retired
// route — a drifted file must go back through assemble_daily, never here.
{
  const gate = spawn('python', ['-X', 'utf8', fileURLToPath(new URL('verify_render_input.py', import.meta.url)), project], { stdio: 'inherit' });
  const [code] = await once(gate, 'exit');
  if (code !== 0) {
    console.error('render-edition: T5 input lock refused render — reassemble, do not patch');
    process.exit(2);
  }
}

await mkdir(out, { recursive: true });
const html = await bundleWithLocalizedFonts(project);
const server = await serveStaticProjectHtml(project, html, undefined, [], false);

// Continuous-canvas episodes turn the player's full-timeline warmup scan into
// tens of thousands of canvas redraws per browser (~2 min software, ~20s GPU).
// Parallel scan startups oversubscribe the CPU and every browser times out
// together, so scans run strictly one at a time; captures still overlap.
const scanGate = (() => {
  let chain = Promise.resolve();
  return (slot) => {
    const run = chain.then(async () => {
      console.log(`Part ${slot}: warmup scan started`);
      return openSettledCompositionPage(html, server.url, {
        renderReadyTimeoutMs: Number(process.env.RENDER_READY_TIMEOUT_MS ?? 300000), renderReadyWarningSuffix: 'scan', browserGpuMode: process.env.RENDER_BROWSER_GPU_MODE ?? 'hardware',
      });
    });
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
})();

async function capture(slot) {
  const start = spans ? spans[slot][0] : first + Math.floor((last - first) * slot / workers);
  const stop = spans ? spans[slot][1] : first + Math.floor((last - first) * (slot + 1) / workers);
  const t0 = Date.now();
  const { browser, page, renderReadyTimedOut } = await scanGate(slot);
  console.log(`Part ${slot}: warmup ready in ${((Date.now() - t0) / 1000).toFixed(0)}s timeout=${renderReadyTimedOut}`);
  try {
    if (renderReadyTimedOut) throw new Error('Reviewed timeline did not load');
    if (phone) await page.setViewport({ width:1920, height:1080, deviceScaleFactor:390/1920 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map(image => image.decode().catch(() => {})));
    });
    const part = join(out, `part-${slot}.mp4`);
    const encoder = spawn('ffmpeg', [
      '-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-vcodec', 'mjpeg', '-i', '-',
      '-vf', (phone ? 'scale=390:220:in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p,setsar=1' : 'scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p'),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15', '-threads', '3',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-an', part,
    ], { stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true });
    const result = once(encoder, 'exit');
    try {
      console.log(`Part ${slot}: loop start ${start}..${stop}`);
      for (let frame = start; frame < stop; frame++) {
        if (frame === start) console.log(`Part ${slot}: first frame seek`);
        await seekCompositionTimelineOnly(page, frame / fps, { exactTime: true });
        await settleCompositionSeek(page, {
          waitForVideoFrames: true, waitForFontsMs: 0, waitForImagesMs: frame === start ? 3000 : 0,
          animationFrameSettle: frame === start ? 'race' : 'none', seekSettleTimeoutMs: 1000,
        });
        const jpg = await page.screenshot({ type: 'jpeg', quality: 93 });
        if ((frame - start) < 3) console.log(`Part ${slot}: frame ${frame} shot ${jpg.length}b`);
        if (!encoder.stdin.write(jpg)) await once(encoder.stdin, 'drain');
        if ((frame-start+1) % 300 === 0) console.log(`Part ${slot}: ${frame-start+1}/${stop-start}`);
      }
      encoder.stdin.end();
      const [code] = await result;
      console.log(`Part ${slot}: encoder exit ${code}`);
      if (code !== 0) throw new Error(`Encoder exited with ${code}`);
      return part;
    } catch (error) {
      console.error(`Part ${slot}: capture error`, error);
      encoder.kill();
      throw error;
    }
  } finally {
    await browser.close();
  }
}

try {
  const settled = await Promise.allSettled(Array.from({ length: workers }, (_, slot) => capture(slot)));
  for (const item of settled) if (item.status === 'rejected') throw item.reason;
  await writeFile(join(out, 'parts.ffconcat'),
    'ffconcat version 1.0\n' + settled.map((_, slot) => `file part-${slot}.mp4`).join('\n') + '\n');
} finally {
  await server.close();
}
