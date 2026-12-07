import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { writeCgiBodyChunk } from "../src/server/git-transport";

describe("Git CGI response backpressure", () => {
  it("pauses stdout when the HTTP response is full and resumes on drain", () => {
    const stdout = { pause: vi.fn(), resume: vi.fn() };
    const response = new EventEmitter() as EventEmitter & { write: (chunk: Buffer) => boolean };
    response.write = vi.fn(() => false);
    const chunk = Buffer.from("pack data");

    writeCgiBodyChunk(stdout, response, chunk);

    expect(response.write).toHaveBeenCalledWith(chunk);
    expect(stdout.pause).toHaveBeenCalledOnce();
    expect(stdout.resume).not.toHaveBeenCalled();

    response.emit("drain");
    expect(stdout.resume).toHaveBeenCalledOnce();
  });

  it("keeps CGI stdout flowing while the HTTP response is writable", () => {
    const stdout = { pause: vi.fn(), resume: vi.fn() };
    const response = new EventEmitter() as EventEmitter & { write: (chunk: Buffer) => boolean };
    response.write = vi.fn(() => true);

    writeCgiBodyChunk(stdout, response, Buffer.from("small response"));

    expect(response.write).toHaveBeenCalledOnce();
    expect(stdout.pause).not.toHaveBeenCalled();
    expect(stdout.resume).not.toHaveBeenCalled();
  });
});
