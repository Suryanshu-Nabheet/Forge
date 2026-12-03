// Lifecycle-script prescan: block dangerous npm lifecycle scripts before running builds.

const DANGEROUS_SCRIPT_RE = [
  /\bcurl\b[^|]*\|\s*(ba)?sh\b/i,
  /\bwget\b[^|]*\|\s*(ba)?sh\b/i,
  /\/dev\/tcp/i,
  /\beval\b\s*["'].*(curl|wget)/i,
  /\bnc\s+-e\b/i,
  /\bbash\s+-c\s*["'][^"']*(curl|wget|http)/i,
];

export interface ScanResult {
  ok: boolean;
  reason?: string;
}

/** Scan a package.json's scripts for remote-code-execution patterns. */
export function scanPackageJson(raw: string | null): ScanResult {
  if (!raw) return { ok: true };
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(raw);
  } catch {
    return { ok: true }; // malformed package.json will fail the build anyway
  }
  const scripts = pkg.scripts ?? {};
  for (const [name, script] of Object.entries(scripts)) {
    for (const re of DANGEROUS_SCRIPT_RE) {
      if (re.test(script)) {
        return { ok: false, reason: `lifecycle script "${name}" runs remote code: ${script.slice(0, 120)}` };
      }
    }
  }
  return { ok: true };
}

/**
 * Limit networked npm dependency fetches to the public registry. Safe
 * repository-local file dependencies remain available; arbitrary remote URLs
 * and git dependencies are rejected before npm is started.
 */
export function scanNpmInstallSources(
  packageRaw: string | null,
  lockRaw: string | null,
  additionalPackageRaws: readonly (string | { raw: string; relativeDepth: number })[] = [],
): ScanResult {
  if (!packageRaw) return { ok: false, reason: "package.json could not be read safely" };

  const manifests = [
    { raw: packageRaw, relativeDepth: 0 },
    ...additionalPackageRaws.map((source) => typeof source === "string" ? { raw: source, relativeDepth: 0 } : source),
  ];
  for (const { raw: rawManifest, relativeDepth } of manifests) {
    let pkg: {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      optionalDependencies?: Record<string, unknown>;
      peerDependencies?: Record<string, unknown>;
      overrides?: unknown;
      pnpm?: { overrides?: unknown; packageExtensions?: unknown };
    };
    try {
      pkg = JSON.parse(rawManifest);
    } catch {
      return { ok: false, reason: "a repository package.json is not valid JSON" };
    }

    for (const group of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.peerDependencies]) {
      for (const [name, rawSpec] of Object.entries(group ?? {})) {
        if (typeof rawSpec !== "string") {
          return { ok: false, reason: `dependency ${name} must use a string version` };
        }
        const spec = rawSpec.trim();
        if (hasUnsupportedDependencySource(spec, relativeDepth)) {
          return { ok: false, reason: `dependency ${name} uses an unsupported source; network packages must come from registry.npmjs.org` };
        }
      }
    }

    const unsupportedOverride = findUnsupportedOverride(pkg.overrides, relativeDepth);
    if (unsupportedOverride) {
      return { ok: false, reason: `override ${unsupportedOverride.name} uses an unsupported source; network packages must come from registry.npmjs.org` };
    }
    const unsupportedPnpmSource = findUnsupportedOverride(pkg.pnpm?.overrides, relativeDepth)
      ?? findUnsupportedOverride(pkg.pnpm?.packageExtensions, relativeDepth);
    if (unsupportedPnpmSource) {
      return { ok: false, reason: `pnpm dependency ${unsupportedPnpmSource.name} uses an unsupported source; network packages must come from registry.npmjs.org` };
    }
  }

  if (!lockRaw) return { ok: true };
  let lock: unknown;
  try {
    lock = JSON.parse(lockRaw);
  } catch {
    return { ok: false, reason: "npm lockfile is not valid JSON" };
  }

  const pending: unknown[] = [lock];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (const item of current) pending.push(item);
      continue;
    }
    const record = current as Record<string, unknown>;
    const localWorkspaceLink = record.link === true && typeof record.resolved === "string" && isSafeRelativePath(record.resolved);
    if (typeof record.resolved === "string" && !localWorkspaceLink && !isAllowedResolvedSource(record.resolved)) {
      return { ok: false, reason: "npm lockfile contains a package URL outside registry.npmjs.org" };
    }
    if (typeof record.version === "string" && isExternalDependencySource(record.version)) {
      return { ok: false, reason: "npm lockfile contains a dependency from outside registry.npmjs.org" };
    }
    for (const value of Object.values(record)) pending.push(value);
  }
  return { ok: true };
}

/** Validate the network sources embedded in pnpm's YAML lockfile. */
export function scanPnpmInstallSources(
  packageRaw: string | null,
  lockRaw: string | null,
  additionalPackageRaws: readonly (string | { raw: string; relativeDepth: number })[] = [],
): ScanResult {
  const manifests = scanNpmInstallSources(packageRaw, null, additionalPackageRaws);
  if (!manifests.ok) return manifests;
  if (!lockRaw) return { ok: false, reason: "pnpm lockfile could not be read safely" };

  // pnpm normally stores registry tarballs as HTTPS URLs. Reject git sources,
  // non-registry URLs, and protocol-relative URLs before the installer starts.
  if (/\bgit(?:\+[a-z]+)?:\/\/|git@|github:|gitlab:|bitbucket:|ssh:\/\//i.test(lockRaw)) {
    return { ok: false, reason: "pnpm lockfile contains a git or SSH dependency source" };
  }
  for (const match of lockRaw.matchAll(/(?:https?:)?\/\/[^\s"'`<>\\]+/gi)) {
    const source = match[0].replace(/[),.;\]}]+$/, "");
    const absolute = source.startsWith("//") ? `https:${source}` : source;
    if (!isAllowedResolvedSource(absolute)) {
      return { ok: false, reason: "pnpm lockfile contains a package URL outside registry.npmjs.org" };
    }
  }
  return { ok: true };
}

function findUnsupportedOverride(raw: unknown, relativeDepth: number): { name: string } | null {
  const pending: Array<{ value: unknown; name: string }> = [{ value: raw, name: "dependency" }];
  while (pending.length > 0) {
    const { value, name } = pending.pop()!;
    if (typeof value === "string") {
      if (hasUnsupportedDependencySource(value.trim(), relativeDepth)) return { name };
      continue;
    }
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      for (const item of value) pending.push({ value: item, name });
      continue;
    }
    for (const [childName, childValue] of Object.entries(value)) {
      pending.push({ value: childValue, name: childName });
    }
  }
  return null;
}

function hasUnsupportedDependencySource(spec: string, relativeDepth = 0): boolean {
  if (/^file:/i.test(spec)) return !isSafeLocalFileSource(spec, relativeDepth);
  if (/^workspace:/i.test(spec)) return !isSafeWorkspaceSource(spec, relativeDepth);
  if (/^npm:/i.test(spec)) return /(?:https?|git\+|ssh|file|link|workspace):/i.test(spec);
  if (/^https?:/i.test(spec)) return !isAllowedResolvedSource(spec);
  return /^(?:[a-z][a-z0-9+.-]*:|git@)/i.test(spec);
}

function isSafeWorkspaceSource(spec: string, relativeDepth: number): boolean {
  const target = spec.slice("workspace:".length).trim();
  if (/^(?:\*|\^|~|(?:\^|~)?\d)/.test(target)) return true;
  if (target.startsWith("./") || target.startsWith("../")) return isSafeRelativePath(target, relativeDepth);
  return false;
}

function isAllowedResolvedSource(raw: string): boolean {
  if (/^file:/i.test(raw)) return isSafeLocalFileSource(raw, 0);
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === "registry.npmjs.org" && (!url.port || url.port === "443") && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isExternalDependencySource(raw: string): boolean {
  if (/^(?:https?|git\+|ssh|git@|github:|gitlab:|bitbucket:)/i.test(raw)) {
    return !isAllowedResolvedSource(raw);
  }
  return /^(?:file:|link:|workspace:)/i.test(raw) && !isSafeLocalFileSource(raw, 0);
}

function isSafeLocalFileSource(raw: string, relativeDepth: number): boolean {
  if (!/^file:/i.test(raw)) return false;
  const localPath = raw.slice(raw.indexOf(":") + 1).split(/[?#]/, 1)[0] ?? "";
  return isSafeRelativePath(localPath, relativeDepth);
}

function isSafeRelativePath(raw: string, relativeDepth = 0): boolean {
  let localPath = raw;
  try {
    localPath = decodeURIComponent(localPath);
  } catch {
    return false;
  }
  if (!localPath || localPath.startsWith("/") || localPath.startsWith("\\") || localPath.includes("\\") || /^[a-z]:/i.test(localPath)) return false;
  let depth = relativeDepth;
  for (const segment of localPath.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      depth--;
      if (depth < 0) return false;
    } else {
      depth++;
    }
  }
  return true;
}
