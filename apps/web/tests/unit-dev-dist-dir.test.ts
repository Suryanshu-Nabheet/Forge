import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { describe, expect, it } from "vitest";

const exec = promisify(execFile);
const ROOT = path.resolve(process.cwd(), "../..");

async function runDevScript(distDir?: string): Promise<string> {
  const temp = await mkdtemp(path.join(tmpdir(), "forge-dev-dist-"));
  try {
    const bin = path.join(temp, "bin");
    const resultPath = path.join(temp, "dist-dir");
    await mkdir(bin);
    const psqlPath = path.join(bin, "psql");
    const pnpmPath = path.join(bin, "pnpm");
    await writeFile(psqlPath, `#!/bin/sh\ncase "$*" in *to_regclass*) echo repositories;; esac\n`);
    await writeFile(pnpmPath, `#!/bin/sh\nprintf '%s' "$FORGE_NEXT_DIST_DIR" > "$FORGE_TEST_DIST_DIR_OUTPUT"\n`);
    await Promise.all([chmod(psqlPath, 0o755), chmod(pnpmPath, 0o755)]);
    await exec("bash", [path.join(ROOT, "scripts/dev.sh")], {
      cwd: ROOT,
      timeout: 10_000,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        DATABASE_URL: "postgresql://forge@localhost:5432/forge",
        FORGE_TEST_DIST_DIR_OUTPUT: resultPath,
        ...(distDir ? { FORGE_NEXT_DIST_DIR: distDir } : {}),
      },
    });
    return readFile(resultPath, "utf8");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

describe("development Next.js output directory", () => {
  it("uses a separate default directory from the production build", async () => {
    await expect(runDevScript()).resolves.toBe(".next-dev");
  });

  it("preserves an explicitly configured directory", async () => {
    await expect(runDevScript(".next-custom-dev")).resolves.toBe(".next-custom-dev");
  });
});
