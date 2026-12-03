import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

export type FontFamily = { family: string; mono: boolean };

const MAX_BUFFER = 64 * 1024 * 1024;
const FC_LIST = ["/opt/homebrew/bin/fc-list", "/usr/local/bin/fc-list", "/usr/bin/fc-list"];
const NOT_MONO = /emoji|unicode|stix|symbols?\b/i;
const MONO_NAME = /mono|monaco|code\b|courier|menlo|consolas|terminal|\bfixed\b|\bhack\b|iosevka|\bterm\b/i;

function run(cmd: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: MAX_BUFFER }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

export function parseFcList(text: string): FontFamily[] {
  const mono = new Map<string, boolean>();
  for (const line of text.split("\n")) {
    const [name = "", spacing = ""] = line.split("\t");
    const family = name.trim();
    if (!family || family.startsWith(".")) continue;
    mono.set(family, (mono.get(family) ?? false) || (!NOT_MONO.test(family) && (Number(spacing) >= 100 || MONO_NAME.test(family))));
  }
  return sorted(mono);
}

export function parseSystemProfiler(text: string): FontFamily[] {
  const mono = new Map<string, boolean>();
  const data = JSON.parse(text) as { SPFontsDataType?: { typefaces?: { family?: unknown }[] }[] };
  for (const file of data.SPFontsDataType ?? []) {
    for (const face of file.typefaces ?? []) {
      const family = typeof face.family === "string" ? face.family.trim() : "";
      if (!family || family.startsWith(".")) continue;
      mono.set(family, !NOT_MONO.test(family) && MONO_NAME.test(family));
    }
  }
  return sorted(mono);
}

function sorted(mono: Map<string, boolean>): FontFamily[] {
  return [...mono].map(([family, m]) => ({ family, mono: m })).sort((a, b) => a.family.localeCompare(b.family));
}

let cache: Promise<FontFamily[]> | null = null;

function merge(a: FontFamily[], b: FontFamily[]): FontFamily[] {
  const mono = new Map<string, boolean>();
  for (const f of [...a, ...b]) mono.set(f.family, (mono.get(f.family) ?? false) || f.mono);
  return sorted(mono);
}

export function listFonts(): Promise<FontFamily[]> {
  if (cache) return cache;
  const profiler = (): Promise<FontFamily[]> =>
    process.platform === "darwin"
      ? run("/usr/sbin/system_profiler", ["SPFontsDataType", "-json"], 60_000).then(parseSystemProfiler).catch(() => [])
      : Promise.resolve([]);
  const mine = (async () => {
    const fc = FC_LIST.find((p) => existsSync(p));
    let quick: FontFamily[] = [];
    if (fc) {
      try { quick = parseFcList(await run(fc, ["--format", "%{family[0]}\t%{spacing}\n"], 15_000)); } catch {  }
    }
    if (!quick.length) return profiler();
    void profiler().then((slow) => { if (slow.length && cache === mine) cache = Promise.resolve(merge(quick, slow)); });
    return quick;
  })();
  cache = mine;
  void mine.then((list) => { if (!list.length && cache === mine) cache = null; });
  return mine;
}
