import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compressContext, estimateTokenCount } from "./compressor";
import {
  buildTaggedFilesContext,
  clearTaggedFiles,
  MAX_TAGGED_FILE_BYTES,
  MAX_TOTAL_TAGGED_CHARS,
  readSafeTaggedFile,
  tryAddTaggedFile,
} from "./context";
import {
  assertValidSessionId,
  deleteSession,
  listSessions,
  loadSessionRecord,
  sanitizeSessionMessages,
  saveSession,
} from "./session";

let tempSessionsDir = "";
let tempWorkspaceDir = "";
let originalSessionsEnv: string | undefined;
let originalCwd: string;

beforeEach(async () => {
  originalSessionsEnv = process.env.KLOUDIA_SESSIONS_DIR;
  originalCwd = process.cwd();
  tempSessionsDir = await mkdtemp(join(tmpdir(), "kloudia-sessions-test-"));
  tempWorkspaceDir = await mkdtemp(join(tmpdir(), "kloudia-context-test-"));
  process.env.KLOUDIA_SESSIONS_DIR = tempSessionsDir;
  process.chdir(tempWorkspaceDir);
  clearTaggedFiles();
});

afterEach(async () => {
  clearTaggedFiles();
  process.chdir(originalCwd);
  if (originalSessionsEnv === undefined) delete process.env.KLOUDIA_SESSIONS_DIR;
  else process.env.KLOUDIA_SESSIONS_DIR = originalSessionsEnv;
  await rm(tempSessionsDir, { recursive: true, force: true });
  await rm(tempWorkspaceDir, { recursive: true, force: true });
});

test("session ID validation blocks path traversal", () => {
  expect(() => assertValidSessionId("../escape")).toThrow();
  expect(() => assertValidSessionId("sub/dir")).toThrow();
  expect(() => assertValidSessionId("index")).toThrow();
  expect(() => assertValidSessionId("")).toThrow();
  expect(assertValidSessionId("session-123_abc")).toBe("session-123_abc");
});

test("sanitizeSessionMessages repairs orphan tool_calls and strips oversized data URIs", () => {
  const broken = [
    { role: "tool", tool_call_id: "orphan-1", content: "stray" },
    {
      role: "user",
      content: [
        { type: "text", text: "look at this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "tc-1", type: "function", function: { name: "read_file", arguments: "{}" } },
        { id: "tc-2", type: "function", function: { name: "bash", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "tc-1", content: "ok" },
    // tc-2 is missing (e.g. crash/abort) before next user turn!
    { role: "user", content: "next turn" },
  ];

  const repaired = sanitizeSessionMessages(broken);
  expect(repaired[0]?.role).toBe("user");
  expect(repaired[0]?.content).toEqual([
    { type: "text", text: "look at this" },
    { type: "text", text: "[Image Attachment]" },
  ]);
  expect(repaired[1]?.tool_calls).toHaveLength(1);
  expect(repaired[1]?.tool_calls[0]?.id).toBe("tc-1");
  expect(repaired[2]?.role).toBe("tool");
  expect(repaired[3]?.role).toBe("user");
});

test("session index, locking, metadata persistence, rebuild, and delete work concurrently", async () => {
  // Concurrent writes to the same session must not corrupt JSON or fail locking
  await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      saveSession(
        "session-concurrent-1",
        [
          { role: "user", content: `msg ${idx}` },
          { role: "assistant", content: `reply ${idx}` },
        ],
        [`summary ${idx}`],
        tempWorkspaceDir,
        { mode: "plan", taggedFiles: ["a.ts"], acpSessionIds: { antigravity: "acp-99" } }
      )
    )
  );

  const rec = await loadSessionRecord("session-concurrent-1");
  expect(rec?.messages).toHaveLength(2);
  expect(rec?.mode).toBe("plan");
  expect(rec?.taggedFiles).toEqual(["a.ts"]);
  expect(rec?.acpSessionIds).toEqual({ antigravity: "acp-99" });

  let listed = await listSessions();
  expect(listed).toHaveLength(1);
  expect(listed[0]?.id).toBe("session-concurrent-1");
  expect(listed[0]?.messageCount).toBe(2);

  // Corrupt index.json -> listSessions should automatically rebuild from session files
  await writeFile(join(tempSessionsDir, "index.json"), "{broken json", "utf-8");
  listed = await listSessions();
  expect(listed).toHaveLength(1);
  expect(listed[0]?.messageCount).toBe(2);

  expect(await deleteSession("session-concurrent-1")).toBe(true);
  expect(await listSessions()).toHaveLength(0);
});

test("context tagging validates existence, blocks binary files, and enforces file/total budgets", async () => {
  await writeFile(join(tempWorkspaceDir, "ok.ts"), "export const x = 1;\n", "utf-8");
  await writeFile(join(tempWorkspaceDir, "bin.dat"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
  await writeFile(join(tempWorkspaceDir, "huge.txt"), "A".repeat(MAX_TAGGED_FILE_BYTES + 5000), "utf-8");

  expect((await tryAddTaggedFile("missing-mention")).ok).toBe(false);
  expect((await tryAddTaggedFile("bin.dat")).ok).toBe(false);
  expect((await tryAddTaggedFile("ok.ts")).ok).toBe(true);
  expect((await tryAddTaggedFile("huge.txt")).ok).toBe(true);

  const hugeRead = await readSafeTaggedFile("huge.txt");
  expect(hugeRead.truncated).toBe(true);
  expect(hugeRead.content).toContain("Truncated by Kloudia Context Guard");

  // Also test total character budget across multiple large files
  for (let i = 0; i < 3; i++) {
    const name = `big-${i}.txt`;
    await writeFile(join(tempWorkspaceDir, name), "B".repeat(100_000), "utf-8");
    await tryAddTaggedFile(name);
  }
  const built = await buildTaggedFilesContext();
  expect(built.length).toBeLessThan(MAX_TOTAL_TAGGED_CHARS + 4000);
  expect(built).toContain("character budget");

  // Verify original test workspace isn't mutated
  const okRaw = await readFile(join(tempWorkspaceDir, "ok.ts"), "utf-8");
  expect(okRaw).toContain("export const x = 1");
});

test("compressContext estimates images realistically and preserves details via extractive fallback on API error", async () => {
  const imgTokens = estimateTokenCount([
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,ABC" } }] },
  ]);
  expect(imgTokens).toBeGreaterThan(700);

  const longHistory = [
    { role: "user", content: "Fix auth deadlock in src/acp-client.ts" },
    { role: "assistant", content: "Inspecting src/acp-client.ts and updating sendPrompt timeout logic. ".repeat(12) },
    { role: "user", content: "Now add unit tests for session locking" },
    { role: "assistant", content: "Created src/session.test.ts with concurrent lock verification. ".repeat(12) },
    { role: "user", content: "Check build" },
    { role: "assistant", content: "Build succeeded." },
    { role: "user", content: "Recent msg 1" },
    { role: "assistant", content: "Recent reply 1" },
    { role: "user", content: "Recent msg 2" },
    { role: "assistant", content: "Recent reply 2" },
    { role: "user", content: "Recent msg 3" },
    { role: "assistant", content: "Recent reply 3" },
  ];

  // Failing OpenAI client must trigger extractive fallback instead of wiping context
  const failingClient = {
    chat: {
      completions: {
        create: async () => {
          throw new Error("Simulated 503 Service Unavailable");
        },
      },
    },
  } as any;

  const res = await compressContext(longHistory, failingClient, "gpt-4o", { force: true });
  expect(res.isCompressed).toBe(true);
  expect(res.usedFallback).toBe(true);
  expect(res.fallbackReason).toContain("503");
  expect(res.tokenAfter).toBeLessThan(res.tokenBefore);
  expect(res.compressedHistory[0]?.content).toContain("src/acp-client.ts");
  expect(res.compressedHistory[0]?.content).toContain("Extractive summary");
});
