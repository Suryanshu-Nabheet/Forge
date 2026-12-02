import type { ChildProcess } from "node:child_process";

/** Stop a test server and its pnpm/tsx descendants without touching other apps. */
export async function stopTestServer(child: ChildProcess | null): Promise<void> {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;

  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      child.kill(signal);
    }
  };

  const waitForExit = (timeoutMs: number) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  signalGroup("SIGTERM");
  await waitForExit(5_000);
  if (child.exitCode === null && child.signalCode === null) {
    signalGroup("SIGKILL");
    await waitForExit(1_000);
  }
}
