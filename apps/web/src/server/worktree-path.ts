import { lstat } from "node:fs/promises";
import path from "node:path";

/** Resolve an untrusted repository-relative path without following symlinks. */
export async function safeWorktreePath(root: string, relativePath: string): Promise<string | null> {
  const cleaned = relativePath.replace(/\\/g, "/").trim();
  if (!cleaned || cleaned.includes("\0") || path.isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) return null;

  const normalizedRoot = path.resolve(root);
  const absolutePath = path.resolve(normalizedRoot, cleaned);
  const relative = path.relative(normalizedRoot, absolutePath);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;

  const rootStats = await lstat(normalizedRoot);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return null;

  const components = relative.split(path.sep);
  let current = normalizedRoot;
  for (const [index, component] of components.entries()) {
    current = path.join(current, component);
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return absolutePath;
      throw error;
    }
    if (stats.isSymbolicLink()) return null;
    if (index < components.length - 1 && !stats.isDirectory()) return null;
  }

  return absolutePath;
}
