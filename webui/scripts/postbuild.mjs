// The repo .gitignore ignores `index.html` everywhere, so the built entry is
// renamed to app.html (the web server serves it at `/`). Asset links are
// absolute (/assets/…) so no rewrite is needed.
import { readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";

const out = path.resolve(import.meta.dirname, "../../src/orchestrator/web/ui");
const src = path.join(out, "index.html");
const html = await readFile(src, "utf8");
await writeFile(path.join(out, "app.html"), html);
await rm(src, { force: true });
console.log("postbuild: wrote", path.join(out, "app.html"));
