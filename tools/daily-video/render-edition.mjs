import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir, writeFile, readdir, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';

const [projectArg, outputArg, firstArg, lastArg, workersArg, phoneArg] = process.argv.slice(2);
const project = resolve(projectArg);
const out = resolve(outputArg);
const spans = firstArg.includes(":") ? firstArg.split(",").map(s => s.split(":").map(Number)) : null; const first = Number(firstArg);
const last = Number(lastArg);
const workers = Number(workersArg ?? 1); const phone = phoneArg === "phone"; const fps = phone ? 15 : 30;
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
