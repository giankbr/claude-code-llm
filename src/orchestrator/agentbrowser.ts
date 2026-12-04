import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import type { McpServer, Settings } from "./protocol.ts";
import { STATE_DIR } from "./paths.ts";

export const BROWSER_ID = "podyum-browser";
export const SHOTS_DIR = path.join(STATE_DIR, "shots");
export type BrowserMode = "off" | "auto" | "always";

export const browserMode = (s: Pick<Settings, "browser"> | undefined): BrowserMode => s?.browser ?? "auto";

export const isPlaywright = (s: McpServer) => s.args.some((a) => a.includes("@playwright/mcp"));

export function browserServer(shots = SHOTS_DIR): McpServer {
  return { id: BROWSER_ID, name: "browser", enabled: true, command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless", "--isolated", "--output-dir", shots], env: {} };
}

const WORDS = /\b(website|web ?site|webpage|web page|situs|landing ?page|homepage|clone|cloning|kloning|tiru|niru|meniru|amati|research|riset|browse|browsing|screenshot|ss-in)\b/i;

export function wantsBrowser(text: string): boolean {
  if (/https?:\/\/(?!(localhost|127\.0\.0\.1)\b)/i.test(text) || /\bwww\.[\w-]+\./i.test(text)) return true;
  return WORDS.test(text.replace(/\bgit\s+clone\b/gi, ""));
}

export function withBrowser(list: readonly McpServer[], mode: BrowserMode, on: boolean, shots = SHOTS_DIR): McpServer[] {
  if (mode === "off" || list.some((s) => s.enabled && isPlaywright(s))) return [...list];
  if (mode === "always" || on) {
    try { fs.mkdirSync(shots, { recursive: true }); } catch {  }
    return [...list, browserServer(shots)];
  }
  return [...list];
}

export function shotFile(name: string, shots = SHOTS_DIR): string | null {
  if (!/^[\w.-]+\.(png|jpe?g|webp)$/i.test(name)) return null;
  const full = path.join(shots, name);
  return fs.existsSync(full) ? full : null;
}

export const CHROME_ID = "podyum-chrome";

export function chromeServer(): McpServer {
  return { id: CHROME_ID, name: "chrome", enabled: true, command: "npx", args: ["-y", "chrome-devtools-mcp@latest", "--autoConnect"], env: {} };
}

export function withChrome(s: Pick<Settings, "mcpServers" | "chrome">): McpServer[] {
  return s.chrome ? [...s.mcpServers, chromeServer()] : [...s.mcpServers];
}

export const PANEL_ID = "podyum-panel";
export const PANEL_MCP = fileURLToPath(new URL("./panelmcp.ts", import.meta.url));

export function panelServer(socket: string, session: string): McpServer {
  return { id: PANEL_ID, name: "panel", enabled: true, command: process.execPath, args: [PANEL_MCP], env: { PODYUM_SOCKET: socket, PODYUM_SESSION: session } };
}
