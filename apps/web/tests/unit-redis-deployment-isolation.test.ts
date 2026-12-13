import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

const baseRedisUrl = process.env.FORGE_TEST_REDIS_URL;

function runSignupProbe(deploymentId: string, ip: string, attempts: number): Promise<{ allowed: boolean }> {
  if (!baseRedisUrl) throw new Error("FORGE_TEST_REDIS_URL is not configured");
  const redisUrl = new URL(baseRedisUrl);
  redisUrl.pathname = "/13";
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "tests/fixtures/redis-signup-limit-process.ts"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        REDIS_URL: redisUrl.toString(),
        FORGE_DEPLOYMENT_ID: deploymentId,
        FORGE_RATE_LIMIT_TEST_IP: ip,
        FORGE_RATE_LIMIT_ATTEMPTS: String(attempts),
        FORGE_SIGNUP_RATE_LIMIT: "20",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Redis rate-limit probe exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as { allowed: boolean });
      } catch (error) {
        reject(new Error(`Redis rate-limit probe returned invalid output: ${stdout} ${stderr}`, { cause: error }));
      }
    });
  });
}

describe.skipIf(!baseRedisUrl)("Redis deployment isolation", () => {
  it("keeps signup throttles independent across Forge installations sharing Redis", async () => {
    const ip = `deployment-isolation-${randomUUID()}`;
    const installationA = await runSignupProbe("rate-limit-installation-a", ip, 21);
    const installationB = await runSignupProbe("rate-limit-installation-b", ip, 1);

    expect(installationA.allowed).toBe(false);
    expect(installationB.allowed).toBe(true);
  });
});
