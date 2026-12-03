import { expect, test } from "bun:test";
import { frameHeaders, parseLsofListen, validPort } from "./preview.ts";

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
