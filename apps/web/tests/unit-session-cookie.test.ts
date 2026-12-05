import { describe, expect, it } from "vitest";
import { sessionCookieOptions } from "../src/server/session-cookie";

describe("sessionCookieOptions", () => {
  it("uses Secure in production and keeps local HTTP development usable", () => {
    const original = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      expect(sessionCookieOptions(60).secure).toBe(true);

      process.env.NODE_ENV = "development";
      expect(sessionCookieOptions(0)).toMatchObject({
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 0,
        secure: false,
      });
    } finally {
      if (original === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = original;
    }
  });
});
