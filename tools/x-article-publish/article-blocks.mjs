const clean = s => s.replace(/\u200b/g, "").trim();

export function expectedTexts(segment) {
  return segment.texts.map(b => clean(b.t)).filter(Boolean);
}

export function compareBlocks(expected, blocks) {
  const actual = blocks.map(b => clean(b.text || "")).filter(Boolean);
  const missing = [], mismatched = [];
  for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
    if (actual[i] === undefined) missing.push(expected[i].slice(0, 40));
    else if (expected[i] !== actual[i]) mismatched.push({
      index: i, exp: (expected[i] || "").slice(0, 40), got: actual[i].slice(0, 40),
    });
  }
  return { actual, missing, mismatched };
}

export async function waitForBlocks(expected, read, sleep, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  let result;
  do {
    result = compareBlocks(expected, await read());
    if (!result.missing.length && !result.mismatched.length) return result;
    await sleep(700);
  } while (Date.now() < end);
  return result;
}
