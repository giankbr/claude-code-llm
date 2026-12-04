import { writeFileSync, existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionMeta, ThreadItem } from "./protocol.ts";

const fence = (s: string) => {
  let f = "```";
  while (s.includes(f)) f += "`";
  return f;
};

function diffLines(oldText: string, newText: string): string {
  const out: string[] = [];
  for (const l of oldText ? oldText.split("\n") : []) out.push("- " + l);
  for (const l of newText ? newText.split("\n") : []) out.push("+ " + l);
  return out.join("\n");
}

export function threadMarkdown(meta: Pick<SessionMeta, "id" | "agent" | "cwd"> & { title?: string; name?: string }, items: ThreadItem[], now = new Date()): string {
  const title = meta.name || meta.title || `Thread ${meta.id}`;
  const out: string[] = [`# ${title}`, "", `Agent: ${meta.agent}  `, `Folder: ${meta.cwd}  `, `Exported: ${now.toISOString().slice(0, 16).replace("T", " ")}`, ""];
  for (const it of items) {
    if (it.kind === "message") {
      if (it.role === "thought" || !it.text.trim()) continue;
      out.push(it.role === "user" ? "## You" : "## Agent", "", it.text.trim(), "");
    } else if (it.kind === "tool") {
      const mark = it.status === "failed" ? " (failed)" : "";
      out.push(`**${it.title.trim() || it.toolKind}**${mark}`, "");
      for (const c of it.content) {
        if (c.type === "diff") {
          const body = diffLines(c.oldText, c.newText);
          const f = fence(body);
          out.push(`\`${c.path}\``, "", f + "diff", body, f, "");
        } else if (c.text.trim()) {
          const body = c.text.trim().slice(0, 4000);
          const f = fence(body);
          out.push(f, body, f, "");
        }
      }
    } else if (it.kind === "plan") {
      out.push("**Plan**", "", ...it.entries.map((e) => `- [${e.status === "completed" ? "x" : " "}] ${e.content}`), "");
    } else if (it.kind === "permission") {
      const chosen = it.options.find((o) => o.optionId === it.resolved)?.name;
      out.push(`> Permission: ${it.title}${chosen ? ` (${chosen})` : ""}`, "");
    } else if (it.kind === "notice") {
      out.push(`> ${it.level === "error" ? "Error: " : ""}${it.text}`, "");
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

export function exportName(meta: { id: string; title?: string; name?: string }): string {
  const slug = (meta.name || meta.title || "thread").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "thread";
  return `podyum-${slug}-${meta.id}.md`;
}

export function saveExport(name: string, text: string, dir = path.join(os.homedir(), "Downloads")): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let file = path.join(dir, name);
  for (let n = 2; existsSync(file) && n < 1000; n++) file = path.join(dir, `${base}-${n}${ext}`);
  writeFileSync(file, text);
  return file;
}
