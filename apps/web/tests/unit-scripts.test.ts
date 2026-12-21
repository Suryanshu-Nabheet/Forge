import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const exec = promisify(execFile);
const ROOT = path.resolve(process.cwd(), "../..");
const SCRIPTS = path.join(ROOT, "scripts");

describe("repository shell scripts", () => {
  it("pass bash syntax checks", async () => {
    const files = [
      ...(await readdir(SCRIPTS))
        .filter((name) => name.endsWith(".sh"))
        .map((name) => path.join(SCRIPTS, name)),
      ...(await readdir(path.join(SCRIPTS, "lib")))
        .filter((name) => name.endsWith(".sh"))
        .map((name) => path.join(SCRIPTS, "lib", name)),
    ];
    await Promise.all(files.map((file) => exec("bash", ["-n", file])));
  });

  it("loads .env values without overriding exported variables", async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "forge-env-"));
    try {
      await writeFile(path.join(temp, ".env"), [
        "# comment",
        "FORGE_TEST_PLAIN=from-file",
        'FORGE_TEST_QUOTED="quoted value"',
        "FORGE_TEST_INLINE=value # trailing comment",
        "DATABASE_URL=postgresql://$USER@localhost:5432/forge",
        "FORGE_TEST_PRESET=from-file",
        "FORGE_TEST_SECRET=literal-$USER-value",
        "",
      ].join("\n"));
      const script = [
        "set -euo pipefail",
        'source "$1/lib/env.sh"',
        'forge_load_env "$2"',
        'printf "%s\\n" "$FORGE_TEST_PLAIN" "$FORGE_TEST_QUOTED" "$FORGE_TEST_INLINE" "$DATABASE_URL" "$FORGE_TEST_PRESET" "$FORGE_TEST_SECRET"',
      ].join("; ");
      const result = await exec("bash", ["-c", script, "bash", SCRIPTS, temp], {
        env: {
          ...process.env,
          FORGE_TEST_PRESET: "from-env",
          USER: "tester",
        },
      });
      expect(result.stdout.trim().split("\n")).toEqual([
        "from-file",
        "quoted value",
        "value",
        "postgresql://tester@localhost:5432/forge",
        "from-env",
        "literal-$USER-value",
      ]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("updates values in .env without disturbing other lines", async () => {
    const temp = await mkdtemp(path.join(tmpdir(), "forge-env-set-"));
    try {
      const file = path.join(temp, ".env");
      await writeFile(file, "KEEP=value\nexport DATABASE_URL=export-url\nDATABASE_URL=duplicate-url");
      const script = [
        "set -euo pipefail",
        'source "$1/lib/env.sh"',
        'forge_set_env_var "$2" DATABASE_URL "postgresql://user@localhost:5432/new"',
      ].join("; ");
      await exec("bash", ["-c", script, "bash", SCRIPTS, file]);
      expect(await readFile(file, "utf8")).toBe(
        "KEEP=value\nDATABASE_URL=postgresql://user@localhost:5432/new\n",
      );
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("redacts database credentials in diagnostics", async () => {
    const result = await exec("bash", [
      "-c",
      'source "$1/lib/postgres.sh"; forge_redact_url "postgresql://user:secret@localhost:5432/forge"',
      "bash",
      SCRIPTS,
    ]);
    expect(result.stdout).toBe("postgresql://***@localhost:5432/forge");
  });

  it("forwards commands through with-env.sh", async () => {
    const result = await exec("bash", [
      path.join(SCRIPTS, "with-env.sh"),
      "sh",
      "-c",
      "printf forwarded",
    ], { cwd: ROOT });
    expect(result.stdout).toBe("forwarded");
  });

  it("prints usage for setup, doctor, reset-demo, and backup", async () => {
    const setup = await exec("bash", [path.join(SCRIPTS, "setup.sh"), "--help"], { cwd: ROOT });
    expect(setup.stdout).toContain("Usage: pnpm bootstrap");

    const doctor = await exec("bash", [path.join(SCRIPTS, "doctor.sh"), "--help"], { cwd: ROOT });
    expect(doctor.stdout).toContain("Usage: pnpm check:env");

    const reset = await exec("bash", [path.join(SCRIPTS, "reset-demo.sh"), "--help"], { cwd: ROOT });
    expect(reset.stdout).toContain("Usage: pnpm demo:reset");

    const backup = await exec("bash", [path.join(SCRIPTS, "backup.sh"), "--help"], { cwd: ROOT });
    expect(backup.stdout).toContain("Usage: pnpm backup");
  });

  it("rejects invalid setup arguments before touching the environment", async () => {
    const runFailing = async (args: string[]) => {
      let failure: { code?: number | string; stderr: string } | undefined;
      try {
        await exec("bash", args, { cwd: ROOT });
      } catch (error) {
        failure = error as { code?: number | string; stderr: string };
      }
      if (!failure) throw new Error("expected the script to fail");
      return failure;
    };

    const unknown = await runFailing([path.join(SCRIPTS, "setup.sh"), "--nope"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("unknown option");

    const invalidUrl = await runFailing([path.join(SCRIPTS, "setup.sh"), "--db-url", "mysql://localhost/db"]);
    expect(invalidUrl.code).toBe(1);
    expect(invalidUrl.stderr).toContain("not a valid PostgreSQL URL");
  });
});
