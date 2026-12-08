import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAgentClient, formatAcpUsageReport } from "./acp-client";
import { executeTool, runProcessAsync, setToolPermissionHandler } from "./tools";

test("runProcessAsync keeps event loop responsive and aborts process tree immediately", async () => {
  let ticks = 0;
  const interval = setInterval(() => {
    ticks += 1;
  }, 20);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 120);

  const startedAt = Date.now();
  try {
    const res = await runProcessAsync("sh", ["-c", "sleep 30"], {
      signal: controller.signal,
      timeoutMs: 10000,
    });
    const elapsed = Date.now() - startedAt;
    expect(res.aborted).toBe(true);
    expect(elapsed).toBeLessThan(2000);
    expect(ticks).toBeGreaterThanOrEqual(2);
  } finally {
    clearInterval(interval);
  }
});

test("executeTool bash respects AbortSignal without blocking", async () => {
  setToolPermissionHandler(async () => "yes");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);

  try {
    const startedAt = Date.now();
    const out = await executeTool("bash", { command: "sleep 20" }, undefined, controller.signal);
    const elapsed = Date.now() - startedAt;
    expect(out).toContain("cancelled");
    expect(elapsed).toBeLessThan(2000);
  } finally {
    setToolPermissionHandler(null);
  }
});

test("AcpAgentClient sendPrompt unblocks on AbortSignal and prompt error instead of hanging", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kloudia-acp-mock-"));
  const mockScript = join(dir, "mock-acp.mjs");

  // Mock ACP server that handles initialize and session/new, ignores session/cancel on "hang",
  // and returns a JSON-RPC error on "fail".
  await writeFile(
    mockScript,
    `
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  for (const line of d.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1.0" }, authMethods: [] },
      }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } }) + "\\n");
    } else if (msg.method === "session/set_model") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    } else if (msg.method === "session/prompt") {
      const text = msg.params?.prompt?.[0]?.text || "";
      if (text === "fail") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Simulated prompt failure" } }) + "\\n");
      } else if (text === "hang") {
        // Simulate an active turn that streams a thought/chunk and then stalls before responding
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-1",
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "working..." } },
          },
        }) + "\\n");
      }
    }
  }
});
`,
    "utf-8"
  );

  const client = new AcpAgentClient("antigravity");
  // Override buildSpawnSpec by monkey-patching for isolated test
  (client as any).buildSpawnSpec = async () => ({
    command: process.execPath,
    args: [mockScript],
    settings: {},
  });

  try {
    // 1. Prompt rejection should throw immediately instead of hanging in nextUpdate()
    await expect(client.sendPrompt("fail", { quiet: true })).rejects.toThrow(/Simulated prompt failure/);

    // 2. AbortSignal should unblock sendPrompt immediately even if server never sends stop
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 120);
    const startedAt = Date.now();
    await expect(
      client.sendPrompt("hang", { signal: controller.signal, quiet: true })
    ).rejects.toThrow(/cancelled/);
    expect(Date.now() - startedAt).toBeLessThan(2000);
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("AcpAgentClient tracks usage_update, turn usage, and formats quota report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kloudia-acp-usage-"));
  const mockScript = join(dir, "mock-acp-usage.mjs");

  await writeFile(
    mockScript,
    `
if (process.argv[2] === "usage" && process.argv[3] === "--json") {
  process.stdout.write(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        description: "Quota group info",
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Hydrogen",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", remaining_fraction: 0.3154, reset_time: "2099-12-13T13:36:29Z" },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", remaining_fraction: 0.2674, reset_time: "2099-12-08T05:18:44Z" }
            ]
          }
        ]
      }
    }
  }));
  process.exit(0);
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  for (const line of d.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "mock", version: "1.0" }, authMethods: [] },
      }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-usage-1" } }) + "\\n");
    } else if (msg.method === "session/set_model") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-usage-1",
          update: { sessionUpdate: "usage_update", used: 12500, size: 100000, cost: { amount: 0.0125, currency: "USD" } },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-usage-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 250, totalTokens: 1250 } },
      }) + "\\n");
    }
  }
});
`,
    "utf-8"
  );

  const client = new AcpAgentClient("antigravity");
  (client as any).buildSpawnSpec = async () => ({
    command: process.execPath,
    args: [mockScript],
    settings: {},
  });

  try {
    const res = await client.sendPrompt("hello", { quiet: true });
    expect(res.response).toBe("ok");

    const usage = client.getSessionUsage();
    expect(usage.contextUsage?.used).toBe(12500);
    expect(usage.contextUsage?.size).toBe(100000);
    expect(usage.lastTurnUsage?.totalTokens).toBe(1250);
    expect(usage.totalTurnTokens).toBe(1250);

    // Override buildSpawnSpec to invoke mockScript directly for `usage --json`
    (client as any).buildSpawnSpec = async () => ({
      command: mockScript,
      args: [],
      settings: {},
    });
    // Wait: mockScript needs shebang or bun; use bash wrapper or skip executable bit by invoking process.execPath
    const wrapper = join(dir, "agy-mock.sh");
    await writeFile(wrapper, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, { mode: 0o755 });
    (client as any).buildSpawnSpec = async () => ({
      command: wrapper,
      args: [],
      settings: {},
    });

    const report = await client.getUsageReport();
    expect(report.quotaGroups).toHaveLength(1);
    expect(report.quotaGroups?.[0]?.buckets).toHaveLength(2);
    const text = formatAcpUsageReport(report);
    expect(text).toContain("12,500 / 100,000 tokens (13%)");
    expect(text).toContain("total=1,250");
    expect(text).toContain("Gemini Models");
    expect(text).toContain("Weekly Limit");
    expect(text).toContain("32%");
    expect(text).toContain("27%");
    expect(text).toContain("█");
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
