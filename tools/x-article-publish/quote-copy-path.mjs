import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function resolveQuoteCopy(mdPath, explicitPath = null) {
  if (explicitPath) return { path: resolve(explicitPath), source: "--quote-copy", noteDir: dirname(mdPath) };
  const noteDir = dirname(mdPath);
  for (const name of ["quote-copy.txt", "hook-x.txt"]) {
    const path = join(noteDir, name);
    if (existsSync(path)) return { path, source: name, noteDir };
  }
  return { path: null, source: null, noteDir };
}
