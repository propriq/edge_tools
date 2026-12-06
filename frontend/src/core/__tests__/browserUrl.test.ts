import { describe, expect, it } from "vitest";
import {
  extractExplicitScheme,
  formatCompactAddress,
  parseBrowserAddress,
  targetsMatch,
} from "../../features/browser/browserUrl";

describe("browserUrl omni-bar parsing & formatting", () => {
  it("defaults to port 80 for http and 443 for https when port is omitted", () => {
    const httpRes = parseBrowserAddress("192.168.123.161");
    expect(httpRes).toEqual({
      ok: true,
      value: { scheme: "http", host: "192.168.123.161", port: 80, path: "/" },
      inferredFromPortOnly: false,
      defaultPortApplied: true,
    });

    const httpsRes = parseBrowserAddress("https://192.168.1.64/live?cam=1#top");
    expect(httpsRes).toEqual({
      ok: true,
      value: {
        scheme: "https",
        host: "192.168.1.64",
        port: 443,
        path: "/live?cam=1#top",
      },
      inferredFromPortOnly: false,
      defaultPortApplied: true,
    });
  });

  it("supports port-only shorthand (:8080 and 8080) targeting device loopback", () => {
    const colon = parseBrowserAddress(":8080/console");
    expect(colon.ok).toBe(true);
    if (colon.ok) {
      expect(colon.inferredFromPortOnly).toBe(true);
      expect(colon.value).toEqual({
        scheme: "http",
        host: "127.0.0.1",
        port: 8080,
        path: "/console",
      });
    }

    const digits = parseBrowserAddress("9090", "https");
    expect(digits.ok).toBe(true);
    if (digits.ok) {
      expect(digits.inferredFromPortOnly).toBe(true);
      expect(digits.value).toEqual({
        scheme: "https",
        host: "127.0.0.1",
        port: 9090,
        path: "/",
      });
    }
  });

  it("handles empty input, virtual loopback domain, and rejects invalid ports", () => {
    const empty = parseBrowserAddress("   ");
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.value).toEqual({
        scheme: "http",
        host: "127.0.0.1",
        port: 80,
        path: "/",
      });
    }

    const virtual = parseBrowserAddress("http://device.edge-local:8080/status");
    expect(virtual.ok).toBe(true);
    if (virtual.ok) {
      expect(virtual.value.host).toBe("127.0.0.1");
      expect(virtual.value.port).toBe(8080);
      expect(virtual.value.path).toBe("/status");
    }

    expect(parseBrowserAddress("0").ok).toBe(false);
    expect(parseBrowserAddress("70000").ok).toBe(false);
    expect(parseBrowserAddress("ftp://192.168.1.1").ok).toBe(false);
    expect(parseBrowserAddress("192.168.1.1:0").ok).toBe(false);
  });

  it("formats compact addresses omitting default ports and extracts explicit scheme prefixes", () => {
    expect(formatCompactAddress({ scheme: "http", host: "192.168.1.10", port: 80, path: "/" })).toBe(
      "192.168.1.10",
    );
    expect(
      formatCompactAddress(
        { scheme: "https", host: "192.168.1.10", port: 443, path: "/cam" },
        { includeScheme: true },
      ),
    ).toBe("https://192.168.1.10/cam");
    expect(
      formatCompactAddress(
        { scheme: "http", host: "127.0.0.1", port: 8080, path: "/ui" },
        { compactLoopback: true },
      ),
    ).toBe(":8080/ui");
    expect(
      formatCompactAddress(
        { scheme: "http", host: "127.0.0.1", port: 80, path: "/" },
        { compactLoopback: true },
      ),
    ).toBe("本机");

    expect(extractExplicitScheme("https://192.168.1.64/live")).toEqual({
      scheme: "https",
      rest: "192.168.1.64/live",
    });
    expect(extractExplicitScheme("192.168.1.64")).toEqual({
      scheme: null,
      rest: "192.168.1.64",
    });

    expect(
      targetsMatch(
        { scheme: "http", host: "localhost", port: 80, path: "" },
        { scheme: "http", host: "127.0.0.1", port: 80, path: "/" },
      ),
    ).toBe(true);
  });
});
