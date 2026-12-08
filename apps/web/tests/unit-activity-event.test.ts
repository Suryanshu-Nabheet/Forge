import { describe, expect, it } from "vitest";
import { createPublicActivitySignal } from "@forge/jobs";

describe("public PR activity signal", () => {
  it("contains no job or repository identifiers", () => {
    const signal = createPublicActivitySignal();

    expect(signal).toEqual({ event: "tick", data: {} });
    expect(signal.data).not.toHaveProperty("runId");
    expect(signal.data).not.toHaveProperty("prId");
  });
});
