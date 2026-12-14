import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAgentClient, formatAcpUsageReport } from "./acp-client";

test("AcpAgentClient('devin') resolves configOptions models, setModel, config_option_update, and auth status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kloudia-devin-acp-"));
  const prevSettingsPath = process.env.KLOUDIA_SETTINGS_PATH;
  process.env.KLOUDIA_SETTINGS_PATH = join(dir, "settings.json");
  const mockScript = join(dir, "mock-devin.mjs");
  const wrapper = join(dir, "devin-mock.sh");

  await writeFile(
    mockScript,
    `
if (process.argv[2] === "auth" && process.argv[3] === "status") {
  process.stdout.write([
    "Logged in (via Devin).",
    "",
    "User:",
    "  Name:              Test User",
    "  Email:             dev@example.com",
    "",
    "Account:",
    "  Tier:              Devin Max",
    "  Plan:              Max",
  ].join("\\n"));
  process.exit(0);
}

let currentModel = "claude-opus-5-5-medium";
let currentEffort = "high";

const makeConfigOptions = () => ([
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [
      { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
      { value: "swe-2-flash-medium", name: "SWE-2 Flash Medium" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: currentEffort,
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
]);

process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  for (const line of d.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {},
          agentInfo: { name: "affogato", title: "Devin Agent", version: "3000.17.16" },
          authMethods: [{ id: "devin-browser", name: "Log in with browser" }],
        },
      }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "devin-sess-1",
          modes: {
            currentModeId: "accept-edits",
            availableModes: [
              { id: "accept-edits", name: "Code" },
              { id: "plan", name: "Plan" },
            ],
          },
          configOptions: makeConfigOptions(),
        },
      }) + "\\n");
    } else if (msg.method === "session/set_model") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not found" },
      }) + "\\n");
    } else if (msg.method === "session/set_config_option") {
      if (msg.params?.configId === "model") currentModel = msg.params.value;
      if (msg.params?.configId === "thought_level") currentEffort = msg.params.value;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { configOptions: makeConfigOptions() },
      }) + "\\n");
    } else if (msg.method === "session/prompt") {
      currentEffort = "low";
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "devin-sess-1",
          update: { sessionUpdate: "config_option_update", configOptions: makeConfigOptions() },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "devin-sess-1",
          update: { sessionUpdate: "usage_update", used: 4200, size: 200000 },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "devin-sess-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from Devin" } },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 3000, outputTokens: 1200, totalTokens: 4200 } },
      }) + "\\n");
    }
  }
});
`,
    "utf-8"
  );

  await writeFile(wrapper, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, { mode: 0o755 });

  const client = new AcpAgentClient("devin");
  (client as any).buildSpawnSpec = async () => ({
    command: wrapper,
    args: ["acp"],
    settings: {},
  });

  try {
    expect(client.displayName).toBe("Devin");
    await client.ensureSession("build");

    const acc = await client.getAccountInfo();
    expect(acc.email).toBe("dev@example.com");
    expect(acc.tier).toBe("Devin Max");

    const models = client.getAvailableModels();
    expect(models).toHaveLength(2);
    expect(client.getCurrentModel().modelId).toBe("claude-opus-5-5-medium");

    await client.setModel("swe-2-flash-medium", false);
    expect(client.getCurrentModel()).toEqual({
      modelId: "swe-2-flash-medium",
      name: "SWE-2 Flash Medium",
    });

    const res = await client.sendPrompt("hi", { quiet: true });
    expect(res.response).toBe("Hello from Devin");
    expect(client.getCurrentEffort()).toBe("low");

    const report = await client.getUsageReport();
    const formatted = formatAcpUsageReport(report);
    expect(formatted).toContain("Devin ACP Usage");
    expect(formatted).toContain("dev@example.com · Devin Max");
    expect(formatted).toContain("SWE-2 Flash Medium");
  } finally {
    if (prevSettingsPath === undefined) {
      delete process.env.KLOUDIA_SETTINGS_PATH;
    } else {
      process.env.KLOUDIA_SETTINGS_PATH = prevSettingsPath;
    }
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
