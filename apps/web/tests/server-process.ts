import type { ChildProcess } from "node:child_process";

/** Stop a test server and its pnpm/tsx descendants without touching other apps. */
export async function stopTestServer(child: ChildProcess | null): Promise<void> {
  if (!child?.pid) return;

  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    }
  };

  const groupExists = () => {
    try {
      process.kill(-child.pid!, 0);
      return true;
    } catch {
      return false;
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

  const parentAlreadyExited = child.exitCode !== null || child.signalCode !== null;
  signalGroup("SIGTERM");
  if (parentAlreadyExited) await new Promise((resolve) => setTimeout(resolve, 100));
  else await waitForExit(5_000);
  if (groupExists()) {
    signalGroup("SIGKILL");
    await waitForExit(1_000);
  }
}
