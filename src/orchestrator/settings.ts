import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { which } from "./core/catalog.ts";
import type { Checks, McpServer, Role, SavedPrompt, Settings, Team, UiPrefs } from "./protocol.ts";

export const MCP_SERVERS_MAX = 30;
export const MCP_NAME_MAX = 60;
const AGENT_ID_MAX = 60;
const ARGS_MAX = 100;
const ENV_MAX = 100;
const VALUE_MAX = 8000;

export class SettingsError extends Error {}

export function defaultSettings(): Settings {
  return { textSize: "normal", theme: "dark", notify: { needsYou: true, done: true }, mcpServers: [] };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function oneOf<T extends string>(v: unknown, allowed: readonly T[], field: string): T {
  if (!allowed.includes(v as T)) {
    const list = allowed.map((a) => `"${a}"`);
    throw new SettingsError(`${field} must be ${list.slice(0, -1).join(", ")} or ${list.at(-1)}.`);
  }
  return v as T;
}

function bool(v: unknown, field: string): boolean {
  if (typeof v !== "boolean") throw new SettingsError(`${field} must be true or false.`);
  return v;
}

function text(v: unknown, field: string, max = VALUE_MAX): string {
  if (typeof v !== "string") throw new SettingsError(`${field} must be text.`);
  if (v.includes("\0")) throw new SettingsError(`${field} contains a character that cannot be used.`);
  if (v.length > max) throw new SettingsError(`${field} is too long (at most ${max} characters).`);
  return v;
}

function readServer(raw: unknown, field: string): McpServer {
  if (!isObj(raw)) throw new SettingsError(`${field} must be an object.`);
  const name = text(raw.name ?? "", `${field}.name`).trim();
  if (name.length < 1 || name.length > MCP_NAME_MAX) {
    throw new SettingsError(`${field}.name must be 1 to ${MCP_NAME_MAX} characters.`);
  }
  const command = text(raw.command ?? "", `${field}.command`).trim();
  if (!command) throw new SettingsError(`${field}.command must not be empty.`);

  const args: string[] = [];
  if (raw.args !== undefined && raw.args !== null) {
    if (!Array.isArray(raw.args)) throw new SettingsError(`${field}.args must be a list of text values.`);
    if (raw.args.length > ARGS_MAX) throw new SettingsError(`${field}.args can have at most ${ARGS_MAX} entries.`);
    raw.args.forEach((a, i) => args.push(text(a, `${field}.args[${i}]`)));
  }

  const env: Record<string, string> = {};
  if (raw.env !== undefined && raw.env !== null) {
    if (!isObj(raw.env)) throw new SettingsError(`${field}.env must be an object of text values.`);
    const pairs = Object.entries(raw.env);
    if (pairs.length > ENV_MAX) throw new SettingsError(`${field}.env can have at most ${ENV_MAX} entries.`);
    for (const [key, value] of pairs) {
      if (!key || /[=\0\s]/.test(key)) throw new SettingsError(`${field}.env has a name that cannot be used: "${key.slice(0, 40)}".`);
      env[key] = text(value, `${field}.env.${key}`);
    }
  }

  let id = "";
  if (raw.id !== undefined && raw.id !== null && raw.id !== "") {
    id = text(raw.id, `${field}.id`, 80);
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new SettingsError(`${field}.id may only have letters, digits, ".", "_" and "-".`);
  }
  return {
    id,
    name,
    enabled: raw.enabled === undefined ? true : bool(raw.enabled, `${field}.enabled`),
    command,
    args,
    env,
  };
}

function readServers(raw: unknown): McpServer[] {
  if (!Array.isArray(raw)) throw new SettingsError("mcpServers must be a list.");
  if (raw.length > MCP_SERVERS_MAX) throw new SettingsError(`mcpServers can have at most ${MCP_SERVERS_MAX} servers.`);
  const servers = raw.map((s, i) => readServer(s, `mcpServers[${i}]`));
  const names = new Set<string>();
  const ids = new Set<string>();
  servers.forEach((s, i) => {
    if (names.has(s.name)) throw new SettingsError(`mcpServers[${i}].name "${s.name}" is used twice. Each server needs its own name.`);
    names.add(s.name);
    if (s.id && ids.has(s.id)) throw new SettingsError(`mcpServers[${i}].id "${s.id}" is used twice.`);
    if (s.id) ids.add(s.id);
  });
  for (const s of servers) {
    while (!s.id) {
      const id = `mcp-${randomUUID().slice(0, 8)}`;
      if (ids.has(id)) continue;
      s.id = id;
      ids.add(id);
    }
  }
  return servers;
}

function mergeUi(current: UiPrefs | undefined, patch: unknown): UiPrefs | undefined {
  if (patch === null) return undefined;
  if (!isObj(patch)) throw new SettingsError("ui must be an object.");
  const next: Record<string, unknown> = { ...current };
  const put = (key: keyof UiPrefs, read: (v: unknown) => unknown): void => {
    if (!(key in patch)) return;
    const v = patch[key];
    if (v === null || v === undefined) delete next[key];
    else next[key] = read(v);
  };
  put("statusBar", (v) => oneOf(v, ["slate", "neutral"] as const, "ui.statusBar"));
  put("bubble", (v) => oneOf(v, ["accent", "neutral"] as const, "ui.bubble"));
  put("chatWidth", (v) => oneOf(v, ["narrow", "normal", "wide"] as const, "ui.chatWidth"));
  put("sendKey", (v) => oneOf(v, ["enter", "mod-enter"] as const, "ui.sendKey"));
  put("font", (v) => oneOf(v, ["inter", "satoshi", "system", "mono", "custom"] as const, "ui.font"));
  put("monoFont", (v) => oneOf(v, ["paper", "system", "jetbrains", "custom"] as const, "ui.monoFont"));
  const family = (field: string) => (v: unknown): string => {
    if (typeof v !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} ._+&()-]{0,79}$/u.test(v.trim())) throw new SettingsError(`${field} must be a font family name.`);
    return v.trim();
  };
  put("fontName", family("ui.fontName"));
  put("monoFontName", family("ui.monoFontName"));
  put("termFontSize", (v) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 10 || v > 18) throw new SettingsError("ui.termFontSize must be a number from 10 to 18.");
    return Math.round(v * 2) / 2;
  });
  return Object.keys(next).length ? (next as UiPrefs) : undefined;
}

export const ROLES_MAX = 12;
const ROLE_ID = /^[a-z0-9][a-z0-9_-]{0,29}$/;

export function roleSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
}

export const PROMPTS_MAX = 50;
const PROMPT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

function readPrompts(raw: unknown): SavedPrompt[] {
  if (!Array.isArray(raw)) throw new SettingsError("prompts must be a list.");
  if (raw.length > PROMPTS_MAX) throw new SettingsError(`At most ${PROMPTS_MAX} prompts can be saved.`);
  const seen = new Set<string>();
  return raw.map((item, i) => {
    const field = `prompts[${i}]`;
    if (!isObj(item)) throw new SettingsError(`${field} must be an object.`);
    const name = text(item.name, `${field}.name`, 40).trim().toLowerCase();
    if (!PROMPT_NAME.test(name)) throw new SettingsError(`"${name}" cannot be a prompt name: use letters, digits and dashes.`);
    if (seen.has(name)) throw new SettingsError(`Two prompts are named "${name}".`);
    seen.add(name);
    const body = text(item.body, `${field}.body`, 8000).trim();
    if (!body) throw new SettingsError(`The prompt "${name}" is empty.`);
    return { name, body };
  });
}

function readRoles(raw: unknown): Role[] {
  if (!Array.isArray(raw)) throw new SettingsError("roles must be a list.");
  if (raw.length > ROLES_MAX) throw new SettingsError(`At most ${ROLES_MAX} roles can be saved.`);
  const out: Role[] = [];
  const seen = new Set<string>();
  raw.forEach((item, i) => {
    const field = `roles[${i}]`;
    if (!isObj(item)) throw new SettingsError(`${field} must be an object.`);
    const name = text(item.name, `${field}.name`, 40).trim();
    if (!name) throw new SettingsError("Every role needs a name.");
    const id = typeof item.id === "string" && item.id ? item.id.trim().toLowerCase() : roleSlug(name);
    if (!ROLE_ID.test(id) || id === "auto" || id === "main") throw new SettingsError(`"${name}" cannot be used as a role name: use letters and digits.`);
    if (seen.has(id)) throw new SettingsError(`Two roles are named "${name}".`);
    seen.add(id);
    const agent = text(item.agent, `${field}.agent`, AGENT_ID_MAX).trim();
    if (!agent) throw new SettingsError(`Choose an agent for "${name}".`);
    const role: Role = { id, name, agent };
    for (const [key, max] of [["model", 80], ["instructions", 4000], ["when", 400]] as const) {
      const v = item[key];
      if (v === undefined || v === null || v === "") continue;
      const value = text(v, `${field}.${key}`, max).trim();
      if (value) role[key] = value;
    }
    out.push(role);
  });
  return out;
}

function mergeTeam(current: Team | undefined, patch: unknown): Team {
  if (!isObj(patch)) throw new SettingsError("team must be an object.");
  const next: Team = { ...(current ?? {}) };
  if ("review" in patch) {
    const v = patch.review;
    if (v === null || v === undefined || v === "") delete next.review;
    else next.review = text(v, "team.review", 30).trim();
  }
  if (patch.sendBack !== undefined) next.sendBack = bool(patch.sendBack, "team.sendBack");
  if (patch.auto !== undefined) next.auto = bool(patch.auto, "team.auto");
  return next;
}

export const CHECK_ROUNDS_MAX = 5;

function mergeChecks(current: Checks | undefined, patch: unknown): Checks | undefined {
  if (patch === null) return undefined;
  if (!isObj(patch)) throw new SettingsError("checks must be an object.");
  const next: Checks = { on: false, ...(current ?? {}) };
  if (patch.on !== undefined) next.on = bool(patch.on, "checks.on");
  for (const key of ["command", "format"] as const) {
    if (!(key in patch)) continue;
    const v = patch[key];
    const value = v === null || v === undefined ? "" : text(v, `checks.${key}`, 500).trim();
    if (value.includes("\n")) throw new SettingsError(`checks.${key} must be one line.`);
    if (value) next[key] = value;
    else delete next[key];
  }
  if ("rounds" in patch) {
    const v = patch.rounds;
    if (v === null || v === undefined) delete next.rounds;
    else if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > CHECK_ROUNDS_MAX) throw new SettingsError(`checks.rounds must be a whole number from 1 to ${CHECK_ROUNDS_MAX}.`);
    else next.rounds = v;
  }
  return next.on || next.command || next.format || next.rounds ? next : undefined;
}

export function mergeSettings(current: Settings, patch: unknown): Settings {
  if (!isObj(patch)) throw new SettingsError("The settings must be a JSON object.");
  const next: Settings = {
    textSize: current.textSize,
    theme: current.theme,
    notify: { ...current.notify },
    mcpServers: current.mcpServers,
  };
  if (current.defaultAgent) next.defaultAgent = current.defaultAgent;
  if (current.accent) next.accent = current.accent;
  if (current.claudeAccount) next.claudeAccount = current.claudeAccount;
  if (current.browser) next.browser = current.browser;
  if (current.chrome) next.chrome = true;
  if (current.titles) next.titles = current.titles;
  if (current.fallback) next.fallback = current.fallback;
  if (patch.titles !== undefined) {
    const t = oneOf(patch.titles, ["ai", "first"] as const, "titles");
    if (t === "ai") delete next.titles; else next.titles = t;
  }
  if ("fallback" in patch) {
    const v = patch.fallback;
    if (v === null || v === undefined || v === "") delete next.fallback;
    else {
      const id = text(v, "fallback").trim();
      if (id.length < 1 || id.length > AGENT_ID_MAX) throw new SettingsError(`fallback must be 1 to ${AGENT_ID_MAX} characters.`);
      next.fallback = id;
    }
  }
  if (patch.chrome !== undefined) {
    if (typeof patch.chrome !== "boolean") throw new SettingsError("chrome must be true or false.");
    if (patch.chrome) next.chrome = true; else delete next.chrome;
  }
  if (patch.browser !== undefined) {
    const b = oneOf(patch.browser, ["off", "auto", "always"] as const, "browser");
    if (b === "auto") delete next.browser; else next.browser = b;
  }
  if ("claudeAccount" in patch) {
    const v = patch.claudeAccount;
    if (v === null || v === undefined || v === "") delete next.claudeAccount;
    else {
      const id = text(v, "claudeAccount").trim();
      if (id.length < 1 || id.length > AGENT_ID_MAX) throw new SettingsError(`claudeAccount must be 1 to ${AGENT_ID_MAX} characters.`);
      next.claudeAccount = id;
    }
  }

  if ("accent" in patch) {
    const v = patch.accent;
    if (v === null || v === undefined || v === "") delete next.accent;
    else {
      const hex = text(v, "accent", 7).trim().toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(hex)) throw new SettingsError('accent must be a colour like "#0d74ce".');
      next.accent = hex;
    }
  }
  if ("defaultAgent" in patch) {
    const v = patch.defaultAgent;
    if (v === null || v === undefined || v === "") delete next.defaultAgent;
    else {
      const id = text(v, "defaultAgent").trim();
      if (id.length < 1 || id.length > AGENT_ID_MAX) throw new SettingsError(`defaultAgent must be 1 to ${AGENT_ID_MAX} characters.`);
      next.defaultAgent = id;
    }
  }
  if (patch.textSize !== undefined) next.textSize = oneOf(patch.textSize, ["small", "normal", "large"] as const, "textSize");
  if (patch.theme !== undefined) next.theme = oneOf(patch.theme, ["dark", "light"] as const, "theme");
  if (patch.notify !== undefined) {
    if (!isObj(patch.notify)) throw new SettingsError("notify must be an object.");
    if (patch.notify.needsYou !== undefined) next.notify.needsYou = bool(patch.notify.needsYou, "notify.needsYou");
    if (patch.notify.done !== undefined) next.notify.done = bool(patch.notify.done, "notify.done");
    if ("push" in patch.notify) {
      const v = patch.notify.push;
      if (v === null || v === undefined || v === "") delete next.notify.push;
      else {
        const url = text(v, "notify.push").trim();
        let u: URL;
        try { u = new URL(url); } catch { throw new SettingsError("notify.push must be a web address, like https://ntfy.sh/your-topic."); }
        if (!/^https?:$/.test(u.protocol) || u.pathname.split("/").filter(Boolean).length !== 1 || url.length > 300) throw new SettingsError("notify.push must be a topic address, like https://ntfy.sh/your-topic.");
        next.notify.push = url;
      }
    }
  }
  if (patch.mcpServers !== undefined) next.mcpServers = readServers(patch.mcpServers);
  const prompts = patch.prompts !== undefined ? readPrompts(patch.prompts) : current.prompts ?? [];
  if (prompts.length) next.prompts = prompts;
  const roles = patch.roles !== undefined ? readRoles(patch.roles) : current.roles ?? [];
  if (roles.length) next.roles = roles;
  const team = patch.team !== undefined ? mergeTeam(current.team, patch.team) : { ...(current.team ?? {}) };
  if (team.review && !roles.some((r) => r.id === team.review)) delete team.review;
  if (team.sendBack === true) delete team.sendBack;
  if (team.auto === false) delete team.auto;
  if (Object.keys(team).length) next.team = team;
  const checks = patch.checks !== undefined ? mergeChecks(current.checks, patch.checks) : current.checks;
  if (checks) next.checks = { ...checks };
  const ui = patch.ui !== undefined ? mergeUi(current.ui, patch.ui) : current.ui;
  if (ui) next.ui = { ...ui };
  return next;
}

export type AcpStdioServer = { name: string; command: string; args: string[]; env: { name: string; value: string }[] };

export function resolveMcpServers(
  servers: readonly McpServer[],
  cwd: string,
  envPath = process.env.PATH || ""
): { servers: AcpStdioServer[]; skipped: { name: string; command: string }[] } {
  const out: AcpStdioServer[] = [];
  const skipped: { name: string; command: string }[] = [];
  for (const s of servers) {
    if (!s.enabled) continue;
    let command = s.command.replace(/^~(?=\/|$)/, os.homedir());
    if (command.includes("/") && !path.isAbsolute(command)) command = path.resolve(cwd, command);
    const found = which(command, envPath);
    if (!found || !path.isAbsolute(found)) {
      skipped.push({ name: s.name, command: s.command });
      continue;
    }
    out.push({
      name: s.name,
      command: found,
      args: [...s.args],
      env: Object.entries(s.env).map(([name, value]) => ({ name, value })),
    });
  }
  return { servers: out, skipped };
}

export class SettingsStore {
  private readonly file: string;
  private readonly log: (line: string) => void;
  private current: Settings;
  private writes: Promise<void> = Promise.resolve();
  private tmpSeq = 0;

  constructor(file: string, log: (line: string) => void = (line) => console.error(line)) {
    this.file = file;
    this.log = log;
    this.current = this.read();
  }

  private read(): Settings {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.log(`[podyum] cannot read ${this.file}, using default settings: ${err instanceof Error ? err.message : err}`);
      }
      return defaultSettings();
    }
    try {
      return mergeSettings(defaultSettings(), JSON.parse(raw));
    } catch (err) {
      this.log(`[podyum] ${this.file} is not usable, using default settings: ${err instanceof Error ? err.message : err}`);
      return defaultSettings();
    }
  }

  get(): Settings {
    return this.current;
  }

  set(patch: unknown): Promise<Settings> {
    const job = this.writes.then(async () => {
      const next = mergeSettings(this.current, patch);
      await this.write(next);
      this.current = next;
      return next;
    });
    this.writes = job.then(
      () => {},
      () => {}
    );
    return job;
  }

  private async write(settings: Settings): Promise<void> {
    const tmp = `${this.file}.${process.pid}.${++this.tmpSeq}.tmp`;
    try {
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
      await rename(tmp, this.file);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw new Error(`Could not save the settings: ${err instanceof Error ? err.message : err}`);
    }
  }
}
