import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import { AcpAgentClient, type AcpProviderId } from "./acp-client";
import {
  messagesToPromptPayload,
  resolveProviderAndModel,
  startOpenAiServer,
} from "./openai-server";

test("resolveProviderAndModel handles provider prefixes, shorthands, and defaults", () => {
  expect(resolveProviderAndModel("devin/claude-opus-5-5-medium", "antigravity")).toEqual({
    provider: "devin",
    modelId: "claude-opus-5-5-medium",
  });
  expect(resolveProviderAndModel("codex/gpt-5.6-terra[medium]", "devin")).toEqual({
    provider: "codex",
    modelId: "gpt-5.6-terra[medium]",
  });
  expect(resolveProviderAndModel("antigravity/default", "devin")).toEqual({
    provider: "antigravity",
    modelId: undefined,
  });
  expect(resolveProviderAndModel("codex", "devin")).toEqual({
    provider: "codex",
    modelId: undefined,
  });
  expect(resolveProviderAndModel("swe-2-flash-medium", "devin")).toEqual({
    provider: "devin",
    modelId: "swe-2-flash-medium",
  });
  expect(resolveProviderAndModel(undefined, "devin", "claude-opus-5-5-medium")).toEqual({
    provider: "devin",
    modelId: "claude-opus-5-5-medium",
  });
});

test("messagesToPromptPayload formats single-turn, multi-turn, and base64 images", () => {
  const single = messagesToPromptPayload([
    { role: "system", content: "Be concise." },
    { role: "user", content: "Hello" },
  ]);
  expect(single.prompt).toBe("System instructions:\nBe concise.\n\nHello");
  expect(single.imageBlocks).toHaveLength(0);

  const multi = messagesToPromptPayload([
    { role: "user", content: "First question" },
    { role: "assistant", content: "First answer" },
    {
      role: "user",
      content: [
        { type: "text", text: "Check this image" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    },
  ]);
  expect(multi.prompt).toContain("[USER]\nFirst question");
  expect(multi.prompt).toContain("[ASSISTANT]\nFirst answer");
  expect(multi.prompt).toContain("Check this image");
  expect(multi.imageBlocks).toEqual([{ type: "image", mimeType: "image/png", data: "AAAA" }]);
});

test("startOpenAiServer exposes /v1/models and /v1/chat/completions (streaming & non-streaming) via OpenAI SDK", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kloudia-openai-srv-"));
  const prevSettingsPath = process.env.KLOUDIA_SETTINGS_PATH;
  process.env.KLOUDIA_SETTINGS_PATH = join(dir, "settings.json");
  const mockScript = join(dir, "mock-provider.mjs");

  await writeFile(
    mockScript,
    `
const provider = process.argv[2] || "devin";
let currentModel = provider + "-default";
let activeSessionId = provider + "-sess-1";
let sessCounter = 0;

process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  for (const line of d.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: provider, version: "1.0" }, authMethods: [] },
      }) + "\\n");
    } else if (msg.method === "session/new") {
      sessCounter += 1;
      activeSessionId = provider + "-sess-" + sessCounter;
      const baseResult = { sessionId: activeSessionId };
      if (provider === "devin") {
        baseResult.configOptions = [{
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: currentModel,
          options: [
            { value: "devin-default", name: "Devin Default" },
            { value: "devin-fast", name: "Devin Fast" },
          ],
        }];
      } else {
        baseResult.models = {
          currentModelId: currentModel,
          availableModels: [
            { modelId: provider + "-default", name: provider + " Default" },
            { modelId: provider + "-pro", name: provider + " Pro" },
          ],
        };
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: baseResult }) + "\\n");
    } else if (msg.method === "session/set_model") {
      currentModel = msg.params.modelId;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    } else if (msg.method === "session/set_config_option") {
      if (msg.params?.configId === "model") currentModel = msg.params.value;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          configOptions: [{
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: currentModel,
            options: [
              { value: "devin-default", name: "Devin Default" },
              { value: "devin-fast", name: "Devin Fast" },
            ],
          }],
        },
      }) + "\\n");
    } else if (msg.method === "session/prompt") {
      const promptText = msg.params?.prompt?.[0]?.text || "";
      const sid = msg.params?.sessionId || activeSessionId;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[" + provider + ":" + currentModel + "] " } },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: promptText } },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      }) + "\\n");
    }
  }
});
`,
    "utf-8"
  );

  const serverHandle = await startOpenAiServer({
    host: "127.0.0.1",
    port: 0,
    defaultProvider: "devin",
    apiKey: "secret-token",
    quiet: true,
    clientFactory: (provider: AcpProviderId) => {
      const c = new AcpAgentClient(provider);
      (c as any).buildSpawnSpec = async () => ({
        command: process.execPath,
        args: [mockScript, provider],
        settings: {},
      });
      return c;
    },
  });

  try {
    // Unauthorized request check
    const unauth = await fetch(`${serverHandle.url}/v1/models`);
    expect(unauth.status).toBe(401);

    const openai = new OpenAI({
      baseURL: `${serverHandle.url}/v1`,
      apiKey: "secret-token",
    });

    // Models list
    const models = await openai.models.list();
    const ids = models.data.map((m) => m.id);
    expect(ids).toContain("devin");
    expect(ids).toContain("codex");
    expect(ids).toContain("antigravity");
    expect(ids).toContain("devin/devin-fast");
    expect(ids).toContain("codex/codex-pro");
    expect(ids).toContain("antigravity/antigravity-pro");

    // Non-streaming completion routed to devin/devin-fast
    const comp = await openai.chat.completions.create({
      model: "devin/devin-fast",
      messages: [{ role: "user", content: "ping" }],
    });
    expect(comp.choices[0]?.message?.content).toBe("[devin:devin-fast] ping");
    expect(comp.usage?.total_tokens).toBe(15);

    // Non-streaming completion routed to codex/codex-pro
    const codexComp = await openai.chat.completions.create({
      model: "codex/codex-pro",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(codexComp.choices[0]?.message?.content).toBe("[codex:codex-pro] hello");

    // Streaming completion routed to antigravity/antigravity-pro
    const stream = await openai.chat.completions.create({
      model: "antigravity/antigravity-pro",
      messages: [{ role: "user", content: "stream-test" }],
      stream: true,
      stream_options: { include_usage: true },
    });

    let streamedText = "";
    let streamedUsageTokens = 0;
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) streamedText += delta;
      if (chunk.usage?.total_tokens) {
        streamedUsageTokens = chunk.usage.total_tokens;
      }
    }
    expect(streamedText).toBe("[antigravity:antigravity-pro] stream-test");
    expect(streamedUsageTokens).toBe(15);
  } finally {
    if (prevSettingsPath === undefined) {
      delete process.env.KLOUDIA_SETTINGS_PATH;
    } else {
      process.env.KLOUDIA_SETTINGS_PATH = prevSettingsPath;
    }
    await serverHandle.close();
    await rm(dir, { recursive: true, force: true });
  }
});
