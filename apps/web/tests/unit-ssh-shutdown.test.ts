import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createSshShutdown } from "../src/server/ssh-shutdown";

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  signals: NodeJS.Signals[] = [];

  constructor(private readonly exitsOnTerm: boolean) {
    super();
  }

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (signal === "SIGKILL" || (signal === "SIGTERM" && this.exitsOnTerm)) {
      this.signalCode = signal;
      this.emit("exit", null, signal);
    }
    return true;
  }
}

describe("SSH transport shutdown", () => {
  it("stops accepts, drains Git children, and ends sessions idempotently", async () => {
    const child = new FakeChild(true);
    const calls: string[] = [];
    let closeCalls = 0;
    const stop = createSshShutdown({
      closeListener: async () => { closeCalls += 1; calls.push("listener"); },
      children: () => [child as unknown as ChildProcess],
      connections: () => [{ end: () => calls.push("connection") }],
      termGraceMs: 20,
      killGraceMs: 20,
      listenerGraceMs: 20,
    });

    const first = stop();
    expect(stop()).toBe(first);
    await first;

    expect(closeCalls).toBe(1);
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(calls).toEqual(["listener", "connection"]);
  });

  it("force-kills Git children that ignore SIGTERM", async () => {
    const child = new FakeChild(false);
    let ended = false;
    const stop = createSshShutdown({
      closeListener: async () => {},
      children: () => [child as unknown as ChildProcess],
      connections: () => [{ end: () => { ended = true; } }],
      termGraceMs: 5,
      killGraceMs: 5,
      listenerGraceMs: 5,
    });

    await stop();

    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(ended).toBe(true);
  });
});
