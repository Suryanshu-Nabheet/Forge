export type FileTreeIconKind = "code" | "config" | "text" | "image" | "video" | "audio" | "archive" | "file";

export function sortTreeEntries<T extends { path: string; type: string }>(entries: readonly T[]): T[] {
  return [...entries].sort((left, right) => {
    const leftOrder = left.type === "tree" ? 0 : 1;
    const rightOrder = right.type === "tree" ? 0 : 1;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return left.path.localeCompare(right.path, "en", { sensitivity: "base", numeric: true })
      || left.path.localeCompare(right.path, "en");
  });
}

const codeExtensions = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "vue", "svelte", "astro",
  "html", "css", "scss", "sass", "less", "py", "pyi", "go", "rs", "java", "kt",
  "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "fs", "fsx", "rb", "php",
  "phtml", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "sql", "graphql",
  "gql", "proto", "ex", "exs", "elm", "hs", "lua", "pl", "r", "dart", "scala", "wasm",
]);

const configExtensions = new Set(["json", "jsonc", "json5", "jsonl", "yaml", "yml", "toml", "xml", "ini", "conf", "config", "properties"]);
const textExtensions = new Set(["md", "mdx", "txt", "log", "csv", "rst", "adoc", "tex"]);
const imageExtensions = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "avif", "bmp", "tif", "tiff"]);
const videoExtensions = new Set(["mp4", "mov", "webm", "mkv", "avi", "m4v"]);
const audioExtensions = new Set(["mp3", "wav", "ogg", "flac", "m4a", "aac", "opus"]);
const archiveExtensions = new Set(["zip", "gz", "tgz", "tar", "bz2", "xz", "zst", "7z", "rar"]);

const codeFiles = new Set([
  "dockerfile", "makefile", "justfile", "procfile", "vagrantfile", "cmakelists.txt",
  "gemfile", "rakefile", "brewfile",
]);
const configFiles = new Set([
  ".env", ".editorconfig", ".gitmodules", ".npmrc", ".nvmrc", ".prettierignore", ".prettierrc",
  "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb", "cargo.lock", "go.sum",
]);
const textFiles = new Set([
  ".gitignore", ".gitattributes", ".dockerignore", ".eslintignore", "license", "licence", "notice",
]);

export function fileTreeIconKind(path: string): FileTreeIconKind {
  const fileName = path.split("/").pop()?.toLocaleLowerCase("en") ?? "";
  if (codeFiles.has(fileName)) return "code";
  if (configFiles.has(fileName) || fileName.startsWith(".env.")) return "config";
  if (textFiles.has(fileName) || /^(readme|changelog|contributing)(\.|$)/.test(fileName)) return "text";

  const extension = fileName.slice(fileName.lastIndexOf(".") + 1);
  if (codeExtensions.has(extension)) return "code";
  if (configExtensions.has(extension)) return "config";
  if (textExtensions.has(extension)) return "text";
  if (imageExtensions.has(extension)) return "image";
  if (videoExtensions.has(extension)) return "video";
  if (audioExtensions.has(extension)) return "audio";
  if (archiveExtensions.has(extension)) return "archive";
  return "file";
}
