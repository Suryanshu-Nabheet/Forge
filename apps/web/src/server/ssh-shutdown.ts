import type { ChildProcess } from "node:child_process";

export interface SshShutdownDependencies {
  closeListener(): Promise<void>;
  children(): Iterable<ChildProcess>;
  connections(): Iterable<{ end(): unknown }>;
  termGraceMs?: number;
  killGraceMs?: number;
  listenerGraceMs?: number;
}

const TERM_GRACE_MS = 4_000;
const KILL_GRACE_MS = 500;
const LISTENER_GRACE_MS = 500;

/** Stop new SSH accepts, reap Git children, and bound shutdown to five seconds. */
export function createSshShutdown(dependencies: SshShutdownDependencies): () => Promise<void> {
  let shutdownPromise: Promise<void> | undefined;

  return () => {
    shutdownPromise ??= shutdownSshTransport(dependencies);
    return shutdownPromise;
  };
}

async function shutdownSshTransport(dependencies: SshShutdownDependencies): Promise<void> {
  let listenerClosed: Promise<void>;
  try {
    // closeListener stops accepts immediately; its promise resolves after the
    // existing TCP sockets close, which happens after we end their SSH sessions.
    listenerClosed = dependencies.closeListener().catch(() => {});
  } catch {
    listenerClosed = Promise.resolve();
  }

  const children = [...dependencies.children()].filter(isRunning);
  for (const child of children) child.kill("SIGTERM");
  await waitForChildren(children, dependencies.termGraceMs ?? TERM_GRACE_MS);

  const survivors = children.filter(isRunning);
  for (const child of survivors) child.kill("SIGKILL");
  await waitForChildren(survivors, dependencies.killGraceMs ?? KILL_GRACE_MS);

  for (const connection of dependencies.connections()) {
    try {
      connection.end();
    } catch { /* disconnected during shutdown */ }
  }
  await waitFor(listenerClosed, dependencies.listenerGraceMs ?? LISTENER_GRACE_MS);
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

async function waitForChildren(children: ChildProcess[], timeoutMs: number): Promise<void> {
  const running = children.filter(isRunning);
  if (!running.length) return;
  await settleOrTimeout(Promise.all(running.map((child) => new Promise<void>((resolve) => {
      if (!isRunning(child)) return resolve();
      child.once("exit", () => resolve());
    }))), timeoutMs);
}

async function waitFor(promise: Promise<void>, timeoutMs: number): Promise<void> {
  await settleOrTimeout(promise, timeoutMs);
}

function settleOrTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    void promise.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
