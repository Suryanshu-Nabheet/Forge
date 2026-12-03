import { describe, expect, it } from "vitest";
import { scanNpmInstallSources, scanPnpmInstallSources } from "@forge/sandbox";

describe("npm sandbox dependency sources", () => {
  it("allows normal version ranges and tarballs from the public npm registry", () => {
    const packageJson = JSON.stringify({ dependencies: {
      "is-number": "^7.0.0",
      tarball: "https://registry.npmjs.org/tarball/-/tarball-1.0.0.tgz",
    } });
    const lockfile = JSON.stringify({
      packages: {
        "": { dependencies: { "is-number": "^7.0.0" } },
        "node_modules/is-number": {
          version: "7.0.0",
          resolved: "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz",
        },
      },
    });
    expect(scanNpmInstallSources(packageJson, lockfile)).toEqual({ ok: true });
  });

  it("allows npm aliases and local file dependencies", () => {
    const packageJson = JSON.stringify({ dependencies: { alias: "npm:is-number@^7.0.0", local: "file:./packages/local" } });
    expect(scanNpmInstallSources(packageJson, null)).toEqual({ ok: true });
  });

  it("allows npm workspaces represented as local lockfile links", () => {
    const packageJson = JSON.stringify({ dependencies: { "@forge/shared": "^1.0.0" } });
    const lockfile = JSON.stringify({
      packages: {
        "": {},
        "packages/shared": { version: "1.0.0" },
        "node_modules/@forge/shared": { resolved: "packages/shared", link: true },
      },
    });
    expect(scanNpmInstallSources(packageJson, lockfile)).toEqual({ ok: true });
  });

  it("rejects direct URL and git dependencies before npm can fetch them", () => {
    const packageJson = JSON.stringify({ dependencies: { unsafe: "https://packages.example.test/unsafe.tgz" } });
    expect(scanNpmInstallSources(packageJson, null)).toMatchObject({ ok: false, reason: expect.stringContaining("registry.npmjs.org") });
  });

  it("checks package manifests in workspaces and local dependencies", () => {
    const packageJson = JSON.stringify({ name: "root", workspaces: ["packages/*"] });
    const workspacePackageJson = JSON.stringify({ dependencies: { unsafe: "git+https://example.test/unsafe.git" } });
    expect(scanNpmInstallSources(packageJson, null, [workspacePackageJson])).toMatchObject({
      ok: false,
      reason: expect.stringContaining("registry.npmjs.org"),
    });
  });

  it("allows nested local packages to refer to another package inside the repository", () => {
    const packageJson = JSON.stringify({ name: "root" });
    const workspacePackageJson = JSON.stringify({ dependencies: { shared: "file:../shared" } });
    expect(scanNpmInstallSources(packageJson, null, [{ raw: workspacePackageJson, relativeDepth: 2 }])).toEqual({ ok: true });
  });

  it("rejects external sources in npm overrides", () => {
    const packageJson = JSON.stringify({
      dependencies: { safe: "^1.0.0" },
      overrides: { safe: "https://packages.example.test/safe.tgz" },
    });
    expect(scanNpmInstallSources(packageJson, null)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("registry.npmjs.org"),
    });
  });

  it("rejects lockfile tarballs outside the HTTPS npm registry", () => {
    const packageJson = JSON.stringify({ dependencies: { "is-number": "7.0.0" } });
    const lockfile = JSON.stringify({ packages: { "node_modules/is-number": { resolved: "http://registry.npmjs.org/is-number.tgz" } } });
    expect(scanNpmInstallSources(packageJson, lockfile)).toMatchObject({ ok: false, reason: expect.stringContaining("outside registry.npmjs.org") });
  });

  it("rejects git URLs hidden in lockfile versions", () => {
    const packageJson = JSON.stringify({ dependencies: { unsafe: "^1.0.0" } });
    const lockfile = JSON.stringify({ dependencies: { unsafe: { version: "git+https://example.test/unsafe.git" } } });
    expect(scanNpmInstallSources(packageJson, lockfile)).toMatchObject({ ok: false, reason: expect.stringContaining("outside registry.npmjs.org") });
  });

  it("rejects local file dependencies that escape the checked-out repository", () => {
    const packageJson = JSON.stringify({ dependencies: { unsafe: "file:../../outside" } });
    expect(scanNpmInstallSources(packageJson, null)).toMatchObject({ ok: false, reason: expect.stringContaining("registry.npmjs.org") });
  });

  it("rejects lockfile links that escape the checked-out repository", () => {
    const packageJson = JSON.stringify({ dependencies: { unsafe: "^1.0.0" } });
    const lockfile = JSON.stringify({ packages: { "node_modules/unsafe": { resolved: "../../outside", link: true } } });
    expect(scanNpmInstallSources(packageJson, lockfile)).toMatchObject({ ok: false, reason: expect.stringContaining("outside registry.npmjs.org") });
  });
});

describe("pnpm sandbox dependency sources", () => {
  it("allows workspace dependencies and tarballs from the npm registry", () => {
    const packageJson = JSON.stringify({
      dependencies: { "@forge/shared": "workspace:*", "is-number": "7.0.0" },
    });
    const lockfile = `lockfileVersion: '9.0'\npackages:\n  is-number@7.0.0:\n    resolution: {tarball: https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz}\n`;
    expect(scanPnpmInstallSources(packageJson, lockfile)).toEqual({ ok: true });
  });

  it("rejects non-registry package URLs and git sources in pnpm lockfiles", () => {
    const packageJson = JSON.stringify({ dependencies: { safe: "1.0.0" } });
    expect(scanPnpmInstallSources(packageJson, "packages:\n  safe@1.0.0:\n    resolution: {tarball: https://packages.example.test/safe.tgz}\n"))
      .toMatchObject({ ok: false, reason: expect.stringContaining("outside registry.npmjs.org") });
    expect(scanPnpmInstallSources(packageJson, "packages:\n  unsafe:\n    resolution: {repo: git+https://github.com/user/repo.git}\n"))
      .toMatchObject({ ok: false, reason: expect.stringContaining("git or SSH") });
    expect(scanPnpmInstallSources(packageJson, "packages:\n  unsafe:\n    resolution: {repo: git://github.com/user/repo.git}\n"))
      .toMatchObject({ ok: false, reason: expect.stringContaining("git or SSH") });
  });

  it("rejects workspace paths that escape the checkout and remote pnpm overrides", () => {
    const root = JSON.stringify({ name: "root" });
    const escapingPackage = JSON.stringify({ dependencies: { unsafe: "workspace:../../outside" } });
    expect(scanPnpmInstallSources(root, "lockfileVersion: '9.0'\n", [{ raw: escapingPackage, relativeDepth: 1 }]))
      .toMatchObject({ ok: false, reason: expect.stringContaining("registry.npmjs.org") });

    const remoteOverride = JSON.stringify({ pnpm: { overrides: { safe: "https://packages.example.test/safe.tgz" } } });
    expect(scanPnpmInstallSources(remoteOverride, "lockfileVersion: '9.0'\n"))
      .toMatchObject({ ok: false, reason: expect.stringContaining("registry.npmjs.org") });
  });
});
