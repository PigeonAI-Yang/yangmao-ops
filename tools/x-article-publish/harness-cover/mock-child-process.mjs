// B-014 离线仿真：child_process shim。只拦截 oEmbed 的 curl 调用，
// 其余全部透传真实实现（本 harness 走 --no-quote 且不落账，python 路径不会触发，
// 但透传保证万一触发也不炸）。
import cp from "node:child_process";
import { G } from "./mock-state.mjs";

export function execFileSync(file, args, opts) {
  const argv = [...(args || [])].map(String);
  const api = argv.find(a => a.includes("publish.twitter.com/oembed"));
  if (String(file).includes("curl") && api) {
    // 帖不存在（未发布或已删除）时 oEmbed 真实行为是 404
    if (G.deleted || !G.published) return "\n404";
    const html = `<blockquote class="twitter-tweet"><p>mock article</p></blockquote>`;
    const body = JSON.stringify({ type: "rich", author_name: "羊毛团 | Dibo", html });
    return `${body}\n200`;
  }
  return cp.execFileSync(file, args, opts);
}

export const spawn = cp.spawn;
export const spawnSync = cp.spawnSync;
export const execFile = cp.execFile;
export const exec = cp.exec;
export const execSync = cp.execSync;
export const fork = cp.fork;
export default cp;
