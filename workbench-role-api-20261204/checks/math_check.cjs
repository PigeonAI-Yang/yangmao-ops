const collapsed = v => String(v).split(/\s+/).join('');
const esc = v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function matches(parts, expected) {
  const pattern = parts.map(([t, s]) => esc(collapsed(t)) + (s ? '(?:' + esc(s) + ')?' : '')).join('');
  return new RegExp('^' + pattern + '$', 's').test(collapsed(expected));
}
const parts = [['详见', null], ['docs.qoder.cn/events/hungerg-free，国际版', null], ['docs.qoder.com/events/hungerg-free。end', null]];
const expected = '详见docs.qoder.cn/events/hungerg-free，国际版docs.qoder.com/events/hungerg-free。end';
console.log('collapsed expected:', collapsed(expected));
console.log('match:', matches(parts, expected));
// 对比 bg 里抽取的实际函数
const fs = require('fs');
const src = fs.readFileSync('J:/PigeonYang/yangmao-ops/browser-extension-tabs/background.js', 'utf8');
const i = src.indexOf('function semanticBodyMatches');
let depth = 0, j = src.indexOf('{', i);
for (; j < src.length; j++) { if (src[j] === '{') depth++; else if (src[j] === '}') { depth--; if (!depth) break; } }
const fnSrc = src.slice(i, j + 1);
console.log('extracted:', fnSrc);
eval(fnSrc);
console.log('extracted match:', semanticBodyMatches(parts, expected));
