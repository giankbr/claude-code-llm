import net from "node:net";
import { createInterface } from "node:readline";

const SOCKET = process.env.PODYUM_SOCKET ?? "";
const SESSION = process.env.PODYUM_SESSION ?? "";

const str = (description: string) => ({ type: "string", description });
const TOOLS = [
  { name: "open", description: "Open a web address in the user's Podyum browser panel. The user sees the page and is signed in to their sites there. Waits for the page to load.", inputSchema: { type: "object", properties: { url: str("Full address, like https://example.com") }, required: ["url"] } },
  { name: "read", description: "Read the open page: its address, title, visible text and the elements you can act on, each with a ref number for click and type.", inputSchema: { type: "object", properties: {} } },
  { name: "click", description: "Click an element by the ref number from read.", inputSchema: { type: "object", properties: { ref: { type: "number" } }, required: ["ref"] } },
  { name: "type", description: "Type into a field by the ref number from read. It replaces what is there. Set submit to press Enter afterwards.", inputSchema: { type: "object", properties: { ref: { type: "number" }, text: str("What to type"), submit: { type: "boolean" } }, required: ["ref", "text"] } },
  { name: "press", description: "Press a key on the focused element, like Enter, Escape, Tab or ArrowDown.", inputSchema: { type: "object", properties: { key: str("Key name") }, required: ["key"] } },
  { name: "scroll", description: "Scroll the page up or down by about one screen.", inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["up", "down"] } }, required: ["direction"] } },
  { name: "back", description: "Go back to the previous page.", inputSchema: { type: "object", properties: {} } },
  { name: "screenshot", description: "Take a picture of the open page as the user sees it, to check how it looks.", inputSchema: { type: "object", properties: {} } },
];

function ask(op: string, args: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(SOCKET);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("error", (e) => reject(new Error(`Podyum is not running: ${e.message}`)));
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const res = JSON.parse(buf.slice(0, nl)) as { ok: boolean; data?: unknown; error?: string };
      sock.end();
      if (res.ok) resolve(res.data); else reject(new Error(res.error));
    });
    sock.write(JSON.stringify({ id: "1", type: "panelCall", sessionId: SESSION, op, args }) + "\n");
  });
}

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");

createInterface({ input: process.stdin }).on("line", async (line) => {
  let m: { id?: number | string; method?: string; params?: Record<string, unknown> };
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  const reply = (result: unknown) => send({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") {
    return reply({ protocolVersion: (m.params?.protocolVersion as string) || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "podyum-panel", version: "1.0.0" }, instructions: "Drives the browser in the user's Podyum side panel. Prefer it over a headless browser when the user asks you to use their browser or a site they are signed in to. Call read after open, click or type to see the page." });
  }
  if (m.method === "ping") return reply({});
  if (m.method === "tools/list") return reply({ tools: TOOLS });
  if (m.method === "tools/call") {
    const name = String(m.params?.name ?? "");
    try {
      const out = await ask(name, m.params?.arguments ?? {});
      if (out && typeof out === "object" && "image" in out) {
        const o = out as { image: string; note?: string };
        return reply({ content: [{ type: "image", data: o.image, mimeType: "image/jpeg" }, { type: "text", text: o.note ?? "Picture of the page." }] });
      }
      return reply({ content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 2) }] });
    } catch (e) {
      return reply({ content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
    }
  }
  send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
});
