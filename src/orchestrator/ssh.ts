import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export function remoteHome(target: string): string {
  const out = execFileSync("ssh", ["-o", "BatchMode=yes", target, "echo $HOME"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const home = out.trim();
  if (!home) throw new Error(`could not resolve $HOME on ${target}`);
  return home;
}

export function ensureRemoteDaemon(target: string): void {
  try {
    execFileSync("ssh", ["-o", "BatchMode=yes", target, "podyum daemon start"], {
      stdio: "ignore",
      timeout: 10000,
    });
  } catch {
  }
}

export type Tunnel = { localSocket: string; close: () => void };

export function openTunnel(target: string, remoteSocket: string): Promise<Tunnel> {
  const localSocket = path.join(os.tmpdir(), `podyum-${process.pid}-${Date.now()}.sock`);
  rmSync(localSocket, { force: true });

  const ssh: ChildProcess = spawn(
    "ssh",
    [
      "-o", "BatchMode=yes",
      "-o", "ExitOnForwardFailure=yes",
      "-N",
      "-L", `${localSocket}:${remoteSocket}`,
      target,
    ],
    { stdio: "ignore" }
  );
  ssh.unref();

  const close = () => {
    try {
      ssh.kill("SIGTERM");
    } catch {
    }
    rmSync(localSocket, { force: true });
  };

  return new Promise<Tunnel>((resolve, reject) => {
    let settled = false;
    ssh.once("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`ssh tunnel to ${target} exited (code ${code}) — check access and that the remote daemon is running`));
      }
    });

    const deadline = Date.now() + 8000;
    const probe = () => {
      if (settled) return;
      if (!existsSync(localSocket)) {
        if (Date.now() > deadline) {
          settled = true;
          close();
          return reject(new Error(`ssh tunnel to ${target} did not come up within 8s`));
        }
        return setTimeout(probe, 150);
      }
      const s = net.connect(localSocket);
      s.once("connect", () => {
        s.destroy();
        settled = true;
        resolve({ localSocket, close });
      });
      s.once("error", () => {
        if (Date.now() > deadline) {
          settled = true;
          close();
          return reject(new Error(`ssh tunnel socket for ${target} never accepted connections`));
        }
        setTimeout(probe, 150);
      });
    };
    probe();
  });
}
