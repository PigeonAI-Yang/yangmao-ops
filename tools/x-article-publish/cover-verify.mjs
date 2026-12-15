// B-014 修复：封面核验只吃服务端证据，不吃前端编辑器态。
//
// 事故机制（2026-12-14 外挂大合集）：装版 verify 报 cover_ok=true，发布后文章
// 在网无封面，编辑器里草稿也无封面——封面从未持久化到服务端，但前端 React state
// 里「Remove photo/移除照片」按钮存在，旧校验把这个前端按钮当成了成功证据。
//
// 装期闸门的机制变迁（2026-12-15 探针化重写）：
//   旧版 editorServerReadback 靠整页 reload 编辑标签获取服务端持久化证据。
//   该设计有结构性原罪：reload 既是取证手段又是破坏动作——X 编辑器 autosave
//   是异步节流的，大段粘贴存上服务端要数秒到十几秒，装稿刚完成就 reload 会把
//   尚未存上服务端的客户端内容整段打回服务端旧态，逐字核对在残缺草稿上进行
//   （pub-02 deveco 两跑实证：跑1 缺 28/66 块 missing，跑2 verify actual=0，
//   后者还是 reload 后水合竞速的假读数）。
//   新版 probeServerReadback 改用非破坏性服务端探针：另开一个一次性探针标签
//   加载同一草稿编辑 URL，编辑器水合时从服务端草稿重建，读到的就是纯服务端
//   真相；编辑标签全程零 reload，内容永远不会被打回，核对失败时草稿完好可救。
//   本设计前提：2026-12-15 实验证实 X 文章编辑器无跨标签实时同步（live sync）
//   ——对照标签从服务端读到全部新内容而先开的探针标签 5.5 分钟零渗入，
//   实验证据见 J:\Users\yangda01\Temp\pub02-sync-probe\evidence.md。
//   调用方约束：编辑端必须在探针核对期间持续在网 autosave（编辑标签不关闭），
//   探针读到的滞后反映的是服务端持久化进度，重试间隔即为此而设。
//
// 本模块提供两道独立闸门：
//
// 1) 装期（probeServerReadback）：一次性探针标签加载同一草稿编辑 URL，
//    水合时从服务端草稿重建，读 state+texts 做文本逐字核对、封面检查与标题
//    核对。核对未过时 reload 探针标签重试——探针标签没有任何未保存编辑，
//    reload 它零代价。attempts 次都不齐即交回失败。
//
// 2) 发布后（readLiveCover）：实读在网文章页 DOM。2026-12-14 实读修复后的
//    外挂大合集确认的结构：twitterArticleReadView 内，封面是作为
//    pbs.twimg.com/media/ 图片出现在 twitter-article-title 元素之前的
//    唯一媒体图；正文内嵌图全部位于标题之后的 twitterArticleRichTextView。
//    因此「标题元素之前存在 media 图」就是封面在网的判据，与编辑器态无关。

export const LIVE_COVER_MARKER = "b014_live_cover_read";

export function liveCoverExpression() {
  return `/*${LIVE_COVER_MARKER}*/(() => {
    const readView = document.querySelector('[data-testid=twitterArticleReadView]');
    if (!readView) return { found: false, readView: false, url: location.href };
    const title = readView.querySelector('[data-testid=twitter-article-title]');
    const mediaImgs = [...readView.querySelectorAll('img')]
      .filter(i => ((i.currentSrc || i.src) || '').includes('pbs.twimg.com/media/'));
    const beforeTitle = (img) => {
      if (!title) return false;
      return !!(img.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING);
    };
    const coverImg = mediaImgs.find(beforeTitle) || null;
    return {
      found: true, readView: true, url: location.href,
      titlePresent: !!title,
      mediaCount: mediaImgs.length,
      coverBeforeTitle: !!coverImg,
      coverUrl: coverImg ? (coverImg.currentSrc || coverImg.src) : null,
      coverNaturalWidth: coverImg ? (coverImg.naturalWidth || 0) : 0,
      firstMediaBeforeTitle: mediaImgs.length ? beforeTitle(mediaImgs[0]) : false,
    };
  })()`;
}

// 轮落实读在网文章页：封面一确认即返回；始终读不到就在超时后返回最后一次读数，
// 由调用方定罪（本函数不做成败判断，只负责如实读页面）。
export async function readLiveCover(evaluateFn, tabId, timeoutMs = 25000, intervalMs = 1500) {
  const expr = liveCoverExpression();
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    try {
      last = await evaluateFn(tabId, expr);
    } catch (e) {
      last = { found: false, error: String(e).slice(0, 120) };
    }
    if (last && last.readView && last.coverBeforeTitle) return { ...last, confirmed: true };
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return { ...(last || { found: false }), confirmed: false, timeout: true };
}

// 装期服务端持久化探针核对：openTabFn 开一次性探针标签加载 draftUrl（同一草稿的
// 编辑 URL），等 composer 水合后读 state+texts 做三项核对：
//   1) 文本逐字核对——missing/mismatched 算法逐字照抄 publish-article.mjs 客户端核对，
//      expect.texts 为清理后的期望文本行（已剥零宽字符）；
//   2) 封面检查——expectCover=true 时 state.hasCover 必须为真（B-014 判据）；
//   3) 标题核对——expect.title 非空时 state.title 必须逐字一致。
// 三项全中即 ok:true 返回；任一未中则 reload 探针标签（它没有任何未保存编辑，
// reload 零代价）等 retryGapMs 再试，最多 attempts 次。retryGap 的意义是给编辑端
// 的异步 autosave 留出落地窗口，不是绕判据。
// reactivateFn(tabId) 用于激活探针标签补前台焦点——后台/被遮挡标签不激活会让
// composer 永不水合（12-09 实证），水合失败不能混进内容判据。
// 无论成败 finally 必用 closeTabFn 关闭探针标签，不留尸体。
export async function probeServerReadback({
  draftUrl, evaluateFn, execFn, reactivateFn,
  expectCover = true, expect = null,
  attempts = 4, hydrateTimeoutMs = 25000, retryGapMs = 8000,
  openTabFn, closeTabFn,
}) {
  const tries = [];
  let lastSt = null, lastMissing = [], lastMismatched = [];
  let lastTexts = null;
  const probeTab = await openTabFn(draftUrl);
  const probeTabId = probeTab.id;
  try {
    for (let a = 1; a <= attempts; a++) {
      // 激活探针标签：前台激活与焦点模拟是水合前提，对探针零风险
      if (reactivateFn) { try { await reactivateFn(probeTabId); } catch { /* 尽力而为 */ } }
      const end = Date.now() + hydrateTimeoutMs;
      let st = null;
      while (Date.now() < end) {
        try {
          const s = await execFn(probeTabId, "state");
          if (s && s.composer && s.draftOk) { st = s; break; }
        } catch { /* 导航/水合进行中 execution context 销毁重建，正常 */ }
        await new Promise(r => setTimeout(r, 1000));
      }
      let missingCount = null, mismatchedCount = null, titleOk = null;
      if (st) {
        lastSt = st;
        // 文本逐字核对（算法与 publish-article.mjs 客户端核对逐字一致）
        let texts = null;
        try { texts = await execFn(probeTabId, "texts"); } catch { texts = null; }
        if (texts) lastTexts = texts;
        if (texts && expect && expect.texts && expect.texts.length) {
          const actual = texts.map(b => (b.text || "").replace(/​/g, "").trim()).filter(Boolean);
          const missing = [], mismatched = [];
          for (const exp of expect.texts) {
            const probe = exp.slice(0, 20);
            const hit = actual.find(x => x.includes(probe) || probe.includes(x.slice(0, 20)));
            if (!hit) {
              const hit2 = actual.find(x => x.includes(exp.slice(0, 10)));
              if (!hit2) missing.push(exp.slice(0, 40));
              else if (!hit2.includes(exp.slice(0, 20))) mismatched.push({ exp: exp.slice(0, 40), got: hit2.slice(0, 40) });
            }
          }
          missingCount = missing.length;
          mismatchedCount = mismatched.length;
          lastMissing = missing;
          lastMismatched = mismatched;
        } else if (expect && expect.texts && expect.texts.length) {
          // 水合了却读不出 texts 视同全缺——不完整 evidence 不许当成功
          missingCount = expect.texts.length;
          mismatchedCount = 0;
          lastMissing = ["<texts_unreadable>"];
          lastMismatched = [];
        }
        titleOk = expect && expect.title ? st.title === expect.title : null;
      }
      const coverOk = !expectCover || !!(st && st.hasCover);
      tries.push({
        attempt: a,
        hydrated: !!st,
        hasCover: st ? !!st.hasCover : null,
        textBlocks: st ? st.textBlocks : null,
        imgs: st ? st.imgs : null,
        missing: missingCount,
        mismatched: mismatchedCount,
        title_ok: titleOk,
      });
      const pass = !!st && coverOk
        && (missingCount === null || missingCount === 0)
        && (mismatchedCount === null || mismatchedCount === 0)
        && titleOk !== false;
      if (pass) return { ok: true, state: st, texts: lastTexts, tries, probeTabId };
      if (a < attempts) {
        // reload 的是探针标签：它没有任何未保存编辑，重载零代价，
        // 只是重新从服务端水合一遍拿更新的持久化快照
        try { await evaluateFn(probeTabId, "location.reload()"); } catch { /* 导航竞态忽略 */ }
        await new Promise(r => setTimeout(r, retryGapMs));
      }
    }
    return { ok: false, state: lastSt, tries, probeTabId, sample_missing: lastMissing.slice(0, 3), sample_mismatched: lastMismatched.slice(0, 2) };
  } finally {
    // 探针标签是一次性用品：无论核对成败必须关闭，不留尸体
    try { await closeTabFn(probeTabId); } catch { /* 关不掉也不掩盖核对结论 */ }
  }
}
