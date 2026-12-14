import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import type { AcpProviderId } from "./acp-client";
import type { ServerPermissionMode } from "./openai-server";

export interface ServeDaemonState {
  pid: number;
  host: string;
  port: number;
  url: string;
  defaultProvider: AcpProviderId;
  defaultModel?: string;
  defaultMode: "build" | "plan";
  permissionMode: ServerPermissionMode;
  hasApiKey: boolean;
  startedAt: string;
  logPath: string;
}

export interface StartDaemonOptions {
  host?: string;
  port?: number;
  defaultProvider?: AcpProviderId;
  defaultModel?: string;
  defaultMode?: "build" | "plan";
  permissionMode?: ServerPermissionMode;
  apiKey?: string;
  forwardedArgs: string[];
}

export function getServeStatePath(): string {
  return process.env.KLOUDIA_SERVE_STATE_PATH || join(homedir(), ".config", "kloudia", "serve.json");
}

export function getServeLogPath(): string {
  return process.env.KLOUDIA_SERVE_LOG_PATH || join(homedir(), ".config", "kloudia", "serve.log");
}

function isTailscaleIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  // Tailscale assigns CGNAT 100.64.0.0/10 addresses (100.64.0.0 - 100.127.255.255)
  return a === 100 && b !== undefined && b >= 64 && b <= 127;
}

export function detectTailscaleIpv4(): string | undefined {
  try {
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const info of entries) {
        if (info.family === "IPv4" && !info.internal && isTailscaleIpv4(info.address)) {
          return info.address;
        }
      }
    }
  } catch {}

  try {
    const res = spawnSync("tailscale", ["ip", "-4"], {
      encoding: "utf-8",
      timeout: 2000,
    });
    if (res.status === 0 && res.stdout) {
      const firstLine = res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => isTailscaleIpv4(s));
      if (firstLine) return firstLine;
    }
  } catch {}

  return undefined;
}

export function resolveServeHost(host?: string): string {
  const raw = (host || process.env.KLOUDIA_HOST || "").trim();
  if (!raw) return "127.0.0.1";
  if (raw.toLowerCase() === "tailscale" || raw.toLowerCase() === "ts") {
    const tsIp = detectTailscaleIpv4();
    if (!tsIp) {
      throw new Error(
        "Could not detect an active Tailscale IPv4 address (100.64.0.0/10). Make sure Tailscale is connected."
      );
    }
    return tsIp;
  }
  return raw;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

export async function readServeState(): Promise<ServeDaemonState | null> {
  const statePath = getServeStatePath();
  if (!existsSync(statePath)) return null;
  try {
    const raw = await readFile(statePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.pid === "number") {
      return parsed as ServeDaemonState;
    }
  } catch {}
  return null;
}

export async function writeServeState(state: ServeDaemonState): Promise<void> {
  const statePath = getServeStatePath();
  mkdirSync(dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify(state, null, 2), "utf-8");
}

export async function clearServeStateIfOwned(pid: number): Promise<void> {
  const existing = await readServeState();
  if (!existing || existing.pid === pid) {
    await rm(getServeStatePath(), { force: true }).catch(() => {});
  }
}

export function buildDaemonSpawnSpec(
  forwardedArgs: string[],
  execPath: string = process.execPath,
  entryArg: string | undefined = process.argv[1]
): { command: string; args: string[] } {
  const isScriptEntry = Boolean(
    entryArg &&
      !entryArg.startsWith("/$bunfs/") &&
      entryArg !== execPath &&
      existsSync(entryArg)
  );
  if (isScriptEntry && entryArg) {
    return {
      command: execPath,
      args: [entryArg, "serve", "__daemon", ...forwardedArgs],
    };
  }
  return {
    command: execPath,
    args: ["serve", "__daemon", ...forwardedArgs],
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function readTailLines(filePath: string, lineCount: number = 50): Promise<string[]> {
  if (!existsSync(filePath)) return [];
  const content = await readFile(filePath, "utf-8");
  const lines = content.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-Math.max(1, lineCount));
}

export async function startServeDaemon(
  options: StartDaemonOptions
): Promise<{ alreadyRunning: boolean; state: ServeDaemonState }> {
  const existing = await readServeState();
  if (existing && isProcessAlive(existing.pid)) {
    return { alreadyRunning: true, state: existing };
  }
  if (existing) {
    await rm(getServeStatePath(), { force: true }).catch(() => {});
  }

  // Validate host early (e.g., --host tailscale) before spawning detached child
  resolveServeHost(options.host);

  const logPath = getServeLogPath();
  mkdirSync(dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, "a");

  const { command, args } = buildDaemonSpawnSpec(options.forwardedArgs);
  const child = spawn(command, args, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    cwd: process.cwd(),
    env: {
      ...process.env,
      KLOUDIA_SERVE_DAEMON: "1",
    },
  });
  closeSync(logFd);

  if (!child.pid) {
    throw new Error("Failed to start background server process.");
  }

  let earlyExitCode: number | null = null;
  let earlyExitSig: NodeJS.Signals | null = null;
  let spawnErr: Error | null = null;

  child.once("error", (err) => {
    spawnErr = err;
  });
  child.once("exit", (code, sig) => {
    earlyExitCode = code;
    earlyExitSig = sig;
  });

  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (spawnErr) {
      throw spawnErr;
    }
    if (earlyExitCode !== null || earlyExitSig !== null) {
      const tail = (await readTailLines(logPath, 20)).join("\n");
      throw new Error(
        `Background server exited early (${earlyExitSig || `code ${earlyExitCode}`}).${
          tail ? `\n${tail}` : ""
        }`
      );
    }

    const state = await readServeState();
    if (state && state.pid === child.pid && isProcessAlive(state.pid)) {
      return { alreadyRunning: false, state };
    }
    await sleep(60);
  }

  // Fallback check if process is still alive even before writing state
  if (!isProcessAlive(child.pid)) {
    const tail = (await readTailLines(logPath, 20)).join("\n");
    throw new Error(
      `Background server failed to initialize.${tail ? `\n${tail}` : ""}`
    );
  }

  const fallbackHost = resolveServeHost(options.host);
  const fallbackPort = options.port ?? (process.env.KLOUDIA_PORT ? Number(process.env.KLOUDIA_PORT) : 8787);
  const displayHost = fallbackHost === "0.0.0.0" ? "127.0.0.1" : fallbackHost;
  return {
    alreadyRunning: false,
    state: {
      pid: child.pid,
      host: fallbackHost,
      port: fallbackPort,
      url: `http://${displayHost}:${fallbackPort}`,
      defaultProvider: options.defaultProvider || "devin",
      defaultModel: options.defaultModel,
      defaultMode: options.defaultMode || "build",
      permissionMode: options.permissionMode || "auto",
      hasApiKey: Boolean(options.apiKey || process.env.KLOUDIA_API_KEY),
      startedAt: new Date().toISOString(),
      logPath,
    },
  };
}

export async function getServeDaemonStatus(): Promise<{
  running: boolean;
  healthy: boolean;
  state?: ServeDaemonState;
  logPath: string;
}> {
  const logPath = getServeLogPath();
  const state = await readServeState();
  if (!state || !isProcessAlive(state.pid)) {
    if (state) {
      await rm(getServeStatePath(), { force: true }).catch(() => {});
    }
    return { running: false, healthy: false, logPath };
  }

  let healthy = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    timer.unref?.();
    const res = await fetch(`${state.url}/health`, { signal: controller.signal });
    clearTimeout(timer);
    healthy = res.ok;
  } catch {}

  return { running: true, healthy, state, logPath };
}

export async function stopServeDaemon(): Promise<{
  stopped: boolean;
  pid?: number;
  url?: string;
}> {
  const state = await readServeState();
  if (!state || !isProcessAlive(state.pid)) {
    if (state) {
      await rm(getServeStatePath(), { force: true }).catch(() => {});
    }
    return { stopped: false };
  }

  const pid = state.pid;
  try {
    process.kill(pid, "SIGTERM");
  } catch {}

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await sleep(60);
  }

  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
    await sleep(150);
  }

  await clearServeStateIfOwned(pid);
  return { stopped: true, pid, url: state.url };
}

export async function followServeLogs(
  filePath: string,
  initialLines: number = 50,
  signal?: AbortSignal
): Promise<void> {
  const lines = await readTailLines(filePath, initialLines);
  for (const line of lines) {
    console.log(line);
  }

  let offset = 0;
  try {
    if (existsSync(filePath)) {
      offset = (await stat(filePath)).size;
    }
  } catch {}

  await new Promise<void>((resolve) => {
    const timer = setInterval(async () => {
      if (signal?.aborted) {
        clearInterval(timer);
        resolve();
        return;
      }
      try {
        if (!existsSync(filePath)) return;
        const st = await stat(filePath);
        if (st.size < offset) {
          offset = 0;
        }
        if (st.size > offset) {
          const content = await readFile(filePath, "utf-8");
          const chunk = content.slice(offset);
          offset = st.size;
          process.stdout.write(chunk);
        }
      } catch {}
    }, 300);

    signal?.addEventListener(
      "abort",
      () => {
        clearInterval(timer);
        resolve();
      },
      { once: true }
    );
  });
}
