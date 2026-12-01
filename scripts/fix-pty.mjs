// Restore the executable bit on node-pty's spawn-helper binaries.
// Bun's installer drops it, which makes PTY spawns fail with "posix_spawnp failed".
import { chmodSync, existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const prebuilds = path.join(process.cwd(), "node_modules", "node-pty", "prebuilds");
if (!existsSync(prebuilds)) process.exit(0);

let fixed = 0;
for (const dir of readdirSync(prebuilds)) {
  const helper = path.join(prebuilds, dir, "spawn-helper");
  if (existsSync(helper)) {
    try {
      chmodSync(helper, 0o755);
      fixed++;
    } catch {
      // ignore
    }
  }
}
if (fixed > 0) console.log(`[fix-pty] made ${fixed} spawn-helper binary(ies) executable`);
