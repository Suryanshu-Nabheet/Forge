import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  bindCgiBackendExitHandlers,
  bindCgiClientDisconnectHandlers,
  writeCgiBodyChunk,
} from "../src/server/git-transport";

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

  it("returns a generic gateway error when the backend fails before CGI headers", () => {
    const child = new EventEmitter();
    const response = {
      destroyed: false,
      writeHead: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    };
    const state = { headersDone: false, responseDone: false };
    bindCgiBackendExitHandlers(child, response, state);

    child.emit("error", new Error("spawn /private/server/path/git-http-backend ENOENT"));

    expect(response.writeHead).toHaveBeenCalledWith(502, { "Content-Type": "text/plain" });
    expect(response.end).toHaveBeenCalledWith("git backend failed");
    expect(response.destroy).not.toHaveBeenCalled();
  });

  it("closes the connection when the backend fails after CGI headers", () => {
    const child = new EventEmitter();
    const response = {
      destroyed: false,
      writeHead: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    };
    const state = { headersDone: true, responseDone: false };
    bindCgiBackendExitHandlers(child, response, state);

    child.emit("close", 1, null);

    expect(response.writeHead).not.toHaveBeenCalled();
    expect(response.end).not.toHaveBeenCalled();
    expect(response.destroy).toHaveBeenCalledOnce();
  });

  it("ends a successful CGI response after the process closes", () => {
    const child = new EventEmitter();
    const response = {
      destroyed: false,
      writeHead: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    };
    const state = { headersDone: true, responseDone: false };
    bindCgiBackendExitHandlers(child, response, state);

    child.emit("close", 0, null);

    expect(response.end).toHaveBeenCalledOnce();
    expect(response.destroy).not.toHaveBeenCalled();
  });
});

describe("Git CGI client disconnects", () => {
  it("kills the child once when a request aborts or a response closes early", () => {
    const req = new EventEmitter();
    const res = Object.assign(new EventEmitter(), { writableEnded: false });
    const child = { kill: vi.fn() };
    const onDisconnect = vi.fn();
    bindCgiClientDisconnectHandlers(req, res, child, onDisconnect);

    req.emit("aborted");
    res.emit("close");

    expect(onDisconnect).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("leaves the child alone after a completed response closes", () => {
    const req = new EventEmitter();
    const res = Object.assign(new EventEmitter(), { writableEnded: true });
    const child = { kill: vi.fn() };
    bindCgiClientDisconnectHandlers(req, res, child, vi.fn());

    res.emit("close");

    expect(child.kill).not.toHaveBeenCalled();
  });
});
