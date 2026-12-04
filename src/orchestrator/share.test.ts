import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, statSync } from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { readShare, shareGate, shareLinks, writeShare } from "./share.ts";

type Answer = { status?: number; headers?: Record<string, string>; body?: string };
const call = (url: string, headers: Record<string, string> = {}, key = "k".repeat(32)) => {
  const answer: Answer = {};
  const res = { writeHead: (s: number, h: Record<string, string>) => { answer.status = s; answer.headers = h; }, end: (b?: string) => { answer.body = b; } } as unknown as http.ServerResponse;
  const passed = shareGate({ url, headers: { host: "192.168.1.5:4124", ...headers } } as unknown as http.IncomingMessage, res, key);
  return { passed, ...answer };
};
const KEY = "k".repeat(32);

test("the link's key becomes a cookie, and the key leaves the address", () => {
  const r = call(`/?key=${KEY}`);
  expect(r.passed).toBe(false);
  expect(r.status).toBe(302);
  expect(r.headers?.location).toBe("/");
  expect(r.headers?.["set-cookie"]).toContain(`podyum_key=${KEY}`);
  expect(r.headers?.["set-cookie"]).toContain("HttpOnly");
});

test("only the right cookie gets through, and only from this origin", () => {
  expect(call("/api/list").status).toBe(401);
  expect(call("/?key=wrong").status).toBe(401);
  expect(call("/api/list", { cookie: "podyum_key=" + "x".repeat(32) }).status).toBe(401);
  expect(call("/api/list", { cookie: `a=1; podyum_key=${KEY}` }).passed).toBe(true);
  expect(call("/api/list", { cookie: `podyum_key=${KEY}`, origin: "http://192.168.1.5:4124" }).passed).toBe(true);
  expect(call("/api/list", { cookie: `podyum_key=${KEY}`, origin: "http://evil.example" }).status).toBe(403);
  expect(call("/api/list", { cookie: `podyum_key=${KEY}` }, "n".repeat(32)).status).toBe(401);
});

test("links list Tailscale first and skip the loopback", () => {
  const nets = {
    lo0: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
    en0: [{ family: "IPv4", address: "192.168.1.5", internal: false }, { family: "IPv6", address: "fe80::1", internal: false }],
    utun4: [{ family: "IPv4", address: "100.101.1.2", internal: false }],
    bridge100: [{ family: "IPv4", address: "192.168.139.3", internal: false }],
    utun9: [{ family: "IPv4", address: "10.8.0.2", internal: false }],
  } as unknown as NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  expect(shareLinks({ on: true, key: "abc", port: 4124 }, nets)).toEqual([
    { label: "Tailscale", url: "http://100.101.1.2:4124/?key=abc" },
    { label: "Local network (en0)", url: "http://192.168.1.5:4124/?key=abc" },
  ]);
});

test.skipIf(process.platform === "win32")("the state is kept private on disk", () => {
  const file = path.join(realpathSync(mkdtempSync(path.join(os.tmpdir(), "podyum-share-"))), "share.json");
  const fresh = readShare(file);
  expect(fresh.on).toBe(false);
  expect(fresh.key.length).toBeGreaterThanOrEqual(32);
  writeShare({ ...fresh, on: true }, file);
  expect(readShare(file)).toEqual({ ...fresh, on: true });
  expect(statSync(file).mode & 0o777).toBe(0o600);
});
