import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileFor, frameHeaders, parseLsofListen, previewTarget, validPort, webHeaders } from "./preview.ts";

test("lsof listen output becomes local ports with their process", () => {
  const out = ["p100", "cnode", "n*:5173", "n127.0.0.1:5173", "p200", "cpostgres", "n127.0.0.1:5432", "p300", "csshd", "n*:22", "p400", "cremote", "n10.0.0.5:8080", ""].join("\n");
  expect(parseLsofListen(out)).toEqual([
    { port: 5173, command: "node", pid: 100 },
    { port: 5432, command: "postgres", pid: 200 },
  ]);
});

test("the proxy drops only the headers that block framing", () => {
  expect(frameHeaders({ "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'", "content-type": "text/html", "set-cookie": ["a=1"] }))
    .toEqual({ "content-type": "text/html", "set-cookie": ["a=1"] });
});

test("ports are numbers from 1024 to 65535", () => {
  expect(validPort("5173")).toBe(5173);
  expect(() => validPort(80)).toThrow();
  expect(() => validPort("x")).toThrow();
  expect(() => validPort(70000)).toThrow();
});

test("previewTarget reads ports, addresses and paths", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pv-"));
  writeFileSync(path.join(dir, "index.html"), "<p>hi</p>");
  expect(previewTarget({ port: 5173 })).toEqual({ target: { kind: "port", port: 5173 }, path: "/" });
  expect(previewTarget({ url: "http://localhost:3000/login?x=1" })).toEqual({ target: { kind: "port", port: 3000 }, path: "/login?x=1" });
  expect(previewTarget({ url: "example.com/a" })).toEqual({ target: { kind: "web", origin: "https://example.com" }, path: "/a" });
  expect(previewTarget({ path: path.join(dir, "index.html") })).toEqual({ target: { kind: "dir", dir }, path: "/index.html" });
  expect(previewTarget({ path: "file://" + dir })).toEqual({ target: { kind: "dir", dir }, path: "/" });
  expect(() => previewTarget({ path: "site/index.html" })).toThrow();
  expect(() => previewTarget({ path: path.join(dir, "nope.html") })).toThrow();
  expect(() => previewTarget({ url: "ftp://x.com" })).toThrow();
});

test.skipIf(process.platform === "win32")("fileFor stays inside the folder", () => {
  expect(fileFor("/srv/site", "/a/b.css?v=1")).toBe("/srv/site/a/b.css");
  expect(fileFor("/srv/site", "/../../etc/passwd")).toBe("/srv/site/etc/passwd");
  expect(fileFor("/srv/site", "/%2e%2e/x")).toBe("/srv/site/x");
  expect(fileFor("/srv/site", "/%E0%A4%A")).toBeNull();
});

test("webHeaders makes redirects and cookies work through the proxy", () => {
  const h = webHeaders({ location: "https://example.com/next", "set-cookie": ["a=1; Secure; Domain=example.com; SameSite=None"], "strict-transport-security": "max-age=1", "x-frame-options": "DENY" }, "https://example.com");
  expect(h.location).toBe("/next");
  expect(h["set-cookie"]).toEqual(["a=1; SameSite=Lax"]);
  expect(h["strict-transport-security"]).toBeUndefined();
  expect(h["x-frame-options"]).toBeUndefined();
});
