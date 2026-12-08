import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "os";
import { join } from "path";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "fs/promises";

function getSessionsDir(): string {
  return process.env.KLOUDIA_SESSIONS_DIR || join(homedir(), ".config", "kloudia", "sessions");
}

const INDEX_FILENAME = "index.json";
const MAX_STORED_MESSAGES = 500;
const MAX_SESSIONS = 200;
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_500;
const SESSION_ID_RE = /^[a-zA-Z0-9._-]+$/;

export interface SessionData {
  id: string;
  updatedAt: string;
  messages: any[];
  workspace?: string;
  workSummary?: string[];
  mode?: "build" | "plan";
  taggedFiles?: string[];
  acpSessionIds?: Record<string, string>;
  messageCount?: number;
}

export interface SessionIndexEntry {
  id: string;
  updatedAt: string;
  workspace?: string;
  messageCount: number;
  messages: any[];
}

interface SessionIndexFile {
  version: 1;
  sessions: Array<{
    id: string;
    updatedAt: string;
    workspace?: string;
    messageCount: number;
  }>;
}

export interface SaveSessionMetadata {
  mode?: "build" | "plan";
  taggedFiles?: string[];
  acpSessionIds?: Record<string, string>;
}

const inProcessLocks = new Map<string, Promise<void>>();

export function assertValidSessionId(sessionId: string): string {
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    sessionId.length > 128 ||
    sessionId.includes("..") ||
    !SESSION_ID_RE.test(sessionId) ||
    sessionId === "index"
  ) {
    throw new Error(`Invalid session ID: ${JSON.stringify(sessionId)}`);
  }
  return sessionId;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withFileLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessLocks.get(lockKey) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chained = previous.then(() => gate, () => gate);
  inProcessLocks.set(lockKey, chained);

  await previous.catch(() => {});

  const dir = getSessionsDir();
  await mkdir(dir, { recursive: true });
  const lockPath = join(dir, `${lockKey}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;

  try {
    while (Date.now() < deadline) {
      try {
        const handle = await open(lockPath, "wx");
        try {
          await handle.writeFile(`${process.pid}:${Date.now()}`, "utf-8");
        } finally {
          await handle.close().catch(() => {});
        }
        acquired = true;
        break;
      } catch (err: any) {
        if (err?.code !== "EEXIST") {
          throw err;
        }
        try {
          const info = await stat(lockPath);
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            await rm(lockPath, { force: true }).catch(() => {});
            continue;
          }
        } catch {
          continue;
        }
        await sleep(15 + Math.floor(Math.random() * 25));
      }
    }

    if (!acquired) {
      throw new Error(`Timed out waiting for session lock (${lockKey}).`);
    }

    return await fn();
  } finally {
    if (acquired) {
      await rm(lockPath, { force: true }).catch(() => {});
    }
    releaseInProcess();
    if (inProcessLocks.get(lockKey) === chained) {
      inProcessLocks.delete(lockKey);
    }
  }
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, JSON.stringify(value, null, 2), "utf-8");
    await rename(tempPath, filePath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

function stripOversizedDataUris(content: any): any {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (
      part?.type === "image_url" &&
      typeof part?.image_url?.url === "string" &&
      part.image_url.url.startsWith("data:")
    ) {
      return { type: "text", text: "[Image Attachment]" };
    }
    return part;
  });
}

/**
 * Ensures message history preserves valid OpenAI tool_calls <-> tool invariants,
 * strips oversized inline base64 data URIs for storage, and bounds history length.
 */
export function sanitizeSessionMessages(messages: any[], maxMessages: number = MAX_STORED_MESSAGES): any[] {
  if (!Array.isArray(messages)) return [];

  const cleaned: any[] = [];
  let pendingToolIds: Set<string> | null = null;
  let pendingAssistantIdx = -1;
  const answeredToolIds = new Set<string>();

  const reconcilePendingTools = () => {
    if (!pendingToolIds || pendingAssistantIdx < 0) return;
    const assistantMsg = cleaned[pendingAssistantIdx];
    if (assistantMsg && Array.isArray(assistantMsg.tool_calls)) {
      const keptCalls = assistantMsg.tool_calls.filter((tc: any) => tc?.id && answeredToolIds.has(tc.id));
      if (keptCalls.length > 0) {
        assistantMsg.tool_calls = keptCalls;
      } else {
        delete assistantMsg.tool_calls;
        if (!assistantMsg.content) {
          assistantMsg.content = "[Interrupted tool call]";
        }
      }
    }
    pendingToolIds = null;
    pendingAssistantIdx = -1;
    answeredToolIds.clear();
  };

  for (const raw of messages) {
    if (!raw || typeof raw !== "object" || typeof raw.role !== "string") continue;

    if (raw.role === "tool") {
      const id = typeof raw.tool_call_id === "string" ? raw.tool_call_id : "";
      if (!pendingToolIds || !id || !pendingToolIds.has(id) || answeredToolIds.has(id)) {
        continue;
      }
      answeredToolIds.add(id);
      cleaned.push({
        ...raw,
        content: typeof raw.content === "string" ? raw.content : JSON.stringify(raw.content ?? ""),
      });
      if (answeredToolIds.size === pendingToolIds.size) {
        pendingToolIds = null;
        pendingAssistantIdx = -1;
        answeredToolIds.clear();
      }
      continue;
    }

    // Any non-tool message ends the previous pending tool_calls block.
    reconcilePendingTools();

    if (raw.role === "assistant" && Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) {
      const validCalls = raw.tool_calls.filter((tc: any) => tc && typeof tc.id === "string" && tc.id.length > 0);
      const copy: any = {
        ...raw,
        content: stripOversizedDataUris(raw.content),
      };
      if (validCalls.length > 0) {
        copy.tool_calls = validCalls;
        pendingAssistantIdx = cleaned.length;
        pendingToolIds = new Set(validCalls.map((tc: any) => tc.id));
        answeredToolIds.clear();
      } else {
        delete copy.tool_calls;
      }
      cleaned.push(copy);
      continue;
    }

    cleaned.push({
      ...raw,
      content: stripOversizedDataUris(raw.content),
    });
  }

  reconcilePendingTools();

  if (cleaned.length <= maxMessages) {
    return cleaned;
  }

  // Trim from the oldest valid 'user' message boundary so we never orphan tool calls.
  const minStart = cleaned.length - maxMessages;
  let splitIdx = cleaned.findIndex((m, idx) => idx >= minStart && m.role === "user");
  if (splitIdx < 0) {
    splitIdx = minStart;
  }
  return cleaned.slice(splitIdx);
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
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).replace(/\r?\n$/, "");
    return realpathSync(root);
  } catch {
    return cwd;
  }
}

export async function getSessionPath(sessionId: string): Promise<string> {
  assertValidSessionId(sessionId);
  const dir = getSessionsDir();
  await mkdir(dir, { recursive: true });
  return join(dir, `${sessionId}.json`);
}

async function readSessionFile(path: string): Promise<SessionData | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf-8"));
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") {
      return undefined;
    }
    return parsed as SessionData;
  } catch {
    return undefined;
  }
}

async function readIndexFile(): Promise<SessionIndexFile | null> {
  try {
    const raw = await readFile(join(getSessionsDir(), INDEX_FILENAME), "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version === 1 && Array.isArray(parsed.sessions)) {
      return parsed as SessionIndexFile;
    }
  } catch {}
  return null;
}

async function rebuildIndexUnlocked(): Promise<SessionIndexFile> {
  const dir = getSessionsDir();
  await mkdir(dir, { recursive: true });
  const files = (await readdir(dir)).filter(
    (f) => f.endsWith(".json") && f !== INDEX_FILENAME && !f.endsWith(".tmp")
  );

  const entries: SessionIndexFile["sessions"] = [];
  for (let i = 0; i < files.length; i += 16) {
    const batch = files.slice(i, i + 16);
    const loaded = await Promise.all(batch.map((f) => readSessionFile(join(dir, f))));
    for (const session of loaded) {
      if (!session) continue;
      entries.push({
        id: session.id,
        updatedAt: session.updatedAt || new Date(0).toISOString(),
        workspace: session.workspace,
        messageCount: Array.isArray(session.messages) ? session.messages.length : session.messageCount ?? 0,
      });
    }
  }

  entries.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  const index: SessionIndexFile = { version: 1, sessions: entries };
  await atomicWriteJson(join(dir, INDEX_FILENAME), index).catch(() => {});
  return index;
}

async function updateIndexEntry(entry: {
  id: string;
  updatedAt: string;
  workspace?: string;
  messageCount: number;
}): Promise<void> {
  await withFileLock("__index__", async () => {
    const dir = getSessionsDir();
    const index = (await readIndexFile()) ?? (await rebuildIndexUnlocked());
    const filtered = index.sessions.filter((s) => s.id !== entry.id);
    filtered.unshift(entry);
    filtered.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

    const removed = filtered.splice(MAX_SESSIONS);
    for (const stale of removed) {
      if (SESSION_ID_RE.test(stale.id)) {
        await rm(join(dir, `${stale.id}.json`), { force: true }).catch(() => {});
      }
    }

    await atomicWriteJson(join(dir, INDEX_FILENAME), {
      version: 1,
      sessions: filtered,
    } satisfies SessionIndexFile);
  });
}

export async function listSessions(): Promise<SessionIndexEntry[]> {
  try {
    const dir = getSessionsDir();
    await mkdir(dir, { recursive: true });
    let index = await readIndexFile();
    if (!index) {
      index = await withFileLock("__index__", async () => {
        return (await readIndexFile()) ?? (await rebuildIndexUnlocked());
      });
    }
    return index.sessions
      .slice()
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .map((s) => ({
        ...s,
        messages: [],
      }));
  } catch {
    return [];
  }
}

export async function loadSessionRecord(sessionId: string): Promise<SessionData | undefined> {
  try {
    const path = await getSessionPath(sessionId);
    const record = await readSessionFile(path);
    if (!record) return undefined;
    return {
      ...record,
      messages: sanitizeSessionMessages(record.messages || []),
    };
  } catch {
    return undefined;
  }
}

export async function loadSession(sessionId: string): Promise<any[]> {
  const record = await loadSessionRecord(sessionId);
  return record?.messages || [];
}

export async function loadWorkSummary(sessionId: string, workspace: string): Promise<string[]> {
  try {
    const data = await readSessionFile(await getSessionPath(sessionId));
    return data?.workspace === workspace && Array.isArray(data.workSummary) ? data.workSummary : [];
  } catch {
    return [];
  }
}

export async function deleteSession(sessionId: string): Promise<boolean> {
  try {
    assertValidSessionId(sessionId);
    const path = await getSessionPath(sessionId);
    await withFileLock(sessionId, async () => {
      await rm(path, { force: true });
    });
    await withFileLock("__index__", async () => {
      const index = await readIndexFile();
      if (!index) return;
      const next = index.sessions.filter((s) => s.id !== sessionId);
      await atomicWriteJson(join(getSessionsDir(), INDEX_FILENAME), {
        version: 1,
        sessions: next,
      } satisfies SessionIndexFile);
    });
    return true;
  } catch {
    return false;
  }
}

export async function saveSession(
  sessionId: string,
  messages: any[],
  workSummary?: string[],
  workspace?: string,
  metadata?: SaveSessionMetadata
): Promise<void> {
  try {
    assertValidSessionId(sessionId);
    const path = await getSessionPath(sessionId);
    const sanitized = sanitizeSessionMessages(messages);
    const updatedAt = new Date().toISOString();
    let savedWorkspace = workspace;

    await withFileLock(sessionId, async () => {
      const existing = await readSessionFile(path);
      const resolvedWorkspace = existing?.workspace || workspace || getSessionWorkspace();
      savedWorkspace = resolvedWorkspace;

      const data: SessionData = {
        id: sessionId,
        updatedAt,
        messages: sanitized,
        messageCount: sanitized.length,
        workspace: resolvedWorkspace,
        workSummary:
          workSummary && resolvedWorkspace === workspace ? workSummary : existing?.workSummary,
        mode: metadata?.mode ?? existing?.mode,
        taggedFiles: metadata?.taggedFiles ?? existing?.taggedFiles,
        acpSessionIds: metadata?.acpSessionIds
          ? { ...(existing?.acpSessionIds || {}), ...metadata.acpSessionIds }
          : existing?.acpSessionIds,
      };
      await atomicWriteJson(path, data);
    });

    await updateIndexEntry({
      id: sessionId,
      updatedAt,
      workspace: savedWorkspace,
      messageCount: sanitized.length,
    });
  } catch (err: any) {
    console.error(`Failed to save session ${sessionId}: ${err.message}`);
  }
}
