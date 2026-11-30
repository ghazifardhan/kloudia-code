import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "os";
import { join } from "path";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "fs/promises";

const SESSIONS_DIR = join(homedir(), ".config", "kloudia", "sessions");

export interface SessionData {
  id: string;
  updatedAt: string;
  messages: any[];
  workspace?: string;
  workSummary?: string[];
}

export function createSessionId(): string {
  return `session-${randomUUID()}`;
}

export function getSessionWorkspace(): string {
  const cwd = process.cwd();
  try {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).replace(/\r?\n$/, "");
    return realpathSync(root);
  } catch {
    return cwd;
  }
}

export async function getSessionPath(sessionId: string): Promise<string> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  return join(SESSIONS_DIR, `${sessionId}.json`);
}

export async function listSessions(): Promise<SessionData[]> {
  try {
    await mkdir(SESSIONS_DIR, { recursive: true });
    const files = await readdir(SESSIONS_DIR);
    const sessions: SessionData[] = [];
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const session = await readSession(join(SESSIONS_DIR, f));
      if (session) sessions.push(session);
    }
    return sessions.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  } catch {
    return [];
  }
}

async function readSession(path: string): Promise<SessionData | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch {
    return undefined;
  }
}

export async function loadSession(sessionId: string): Promise<any[]> {
  try {
    return (await readSession(await getSessionPath(sessionId)))?.messages || [];
  } catch {
    return [];
  }
}

export async function loadWorkSummary(sessionId: string, workspace: string): Promise<string[]> {
  const data = await readSession(await getSessionPath(sessionId));
  return data?.workspace === workspace && Array.isArray(data.workSummary) ? data.workSummary : [];
}

export async function saveSession(sessionId: string, messages: any[], workSummary?: string[], workspace?: string): Promise<void> {
  try {
    const path = await getSessionPath(sessionId);
    const existing = await readSession(path);
    const data: SessionData = {
      id: sessionId,
      updatedAt: new Date().toISOString(),
      messages,
      workspace: existing ? existing.workspace : (workspace ?? getSessionWorkspace()),
    };
    data.workSummary = workSummary && data.workspace === workspace ? workSummary : existing?.workSummary;
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, JSON.stringify(data, null, 2), "utf-8");
      await rename(temporaryPath, path);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => {});
      throw error;
    }
  } catch (err: any) {
    console.error(`Failed to save session ${sessionId}: ${err.message}`);
  }
}
