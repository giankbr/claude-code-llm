import { describe, expect, test } from "bun:test";
import { age, sanitizeForDisplay, screenToDisplay, shortPath } from "./render.ts";

const E = "\x1b";

describe("sanitizeForDisplay", () => {
  test("keeps pure SGR colour", () => {
    const out = sanitizeForDisplay(`${E}[1;31mred${E}[0m`);
    expect(out).toContain(`${E}[1;31m`);
    expect(out).toContain(`${E}[0m`);
    expect(out).toContain("red");
  });

  test("strips private/device CSI that ends in m", () => {
    expect(sanitizeForDisplay(`${E}[>4;2mhi`)).toBe("hi");
    expect(sanitizeForDisplay(`${E}[?2026$pX`)).toBe("X");
  });

  test("strips cursor, erase, mode and OSC sequences", () => {
    const junk = `${E}[2K${E}[?25l${E}[2A${E}]2;title${"\x07"}text${E}]7;file://h/p${E}\\`;
    expect(sanitizeForDisplay(junk)).toBe("text");
  });

  test("keeps 256-colour SGR", () => {
    const out = sanitizeForDisplay(`${E}[38;5;244mdim${E}[0m`);
    expect(out).toContain(`${E}[38;5;244m`);
  });

  test("normalizes CRLF and bare CR to newlines, drops control bytes", () => {
    expect(sanitizeForDisplay("a\r\nb\rc\x00d")).toBe("a\nb\ncd");
  });
});

describe("screenToDisplay", () => {
  test("turns cursor-forward gaps into spaces", () => {
    expect(screenToDisplay(`a${E}[4Cb`)).toBe("a    b");
  });

  test("collapses excess blank lines and keeps colour", () => {
    const out = screenToDisplay(`${E}[1mX${E}[0m\n\n\n\nY`);
    expect(out).toContain(`${E}[1m`);
    expect(out).not.toContain("\n\n\n");
  });
});

describe("age", () => {
  test("formats seconds / minutes / hours / days", () => {
    const now = Date.now();
    expect(age(now)).toBe("0s");
    expect(age(now - 5_000)).toBe("5s");
    expect(age(now - 120_000)).toBe("2m");
    expect(age(now - 2 * 3600_000)).toBe("2h");
    expect(age(now - 3 * 86400_000)).toBe("3d");
  });
});

describe("shortPath", () => {
  test("abbreviates $HOME and truncates long tails", () => {
    const home = process.env.HOME || "";
    if (home) expect(shortPath(`${home}/x`)).toBe("~/x");
    const long = "/a/very/long/path/that/keeps/going/and/going/and/going/further";
    expect(shortPath(long).length).toBeLessThanOrEqual(34);
  });
});
