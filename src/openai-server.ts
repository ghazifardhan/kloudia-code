import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import pc from "picocolors";
import {
  AcpAgentClient,
  type AcpModelOption,
  type AcpProviderId,
} from "./acp-client";
import { loadSettings } from "./settings";
import { resolveServeHost } from "./serve-daemon";

export const ALL_ACP_PROVIDERS: AcpProviderId[] = ["devin", "codex", "antigravity"];

export type ServerPermissionMode = "auto" | "reject";

export interface OpenAiServerOptions {
  host?: string;
  port?: number;
  defaultProvider?: AcpProviderId;
  defaultModel?: string;
  defaultMode?: "build" | "plan";
  permissionMode?: ServerPermissionMode;
  apiKey?: string;
  quiet?: boolean;
  clientFactory?: (provider: AcpProviderId) => AcpAgentClient;
}

export interface OpenAiChatMessage {
  role: string;
  content?: unknown;
  name?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

export interface OpenAiChatCompletionRequest {
  model?: string;
  messages?: OpenAiChatMessage[];
  stream?: boolean;
  stream_options?: {
    include_usage?: boolean;
  };
  mode?: "build" | "plan";
  reasoning_effort?: string;
  user?: string;
}

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MODEL_DISCOVERY_TIMEOUT_MS = 8000;

function isAcpProviderId(val: string): val is AcpProviderId {
  return val === "antigravity" || val === "codex" || val === "devin";
}

export function resolveProviderAndModel(
  requestedModel: string | undefined,
  defaultProvider: AcpProviderId,
  defaultModel?: string
): { provider: AcpProviderId; modelId?: string } {
  const raw = (requestedModel || "").trim();
  if (!raw || raw === "default" || raw === "kloudia") {
    return { provider: defaultProvider, modelId: defaultModel };
  }

  if (isAcpProviderId(raw)) {
    return { provider: raw, modelId: raw === defaultProvider ? defaultModel : undefined };
  }

  const slashIdx = raw.indexOf("/");
  if (slashIdx > 0) {
    const prefix = raw.slice(0, slashIdx).toLowerCase();
    const rest = raw.slice(slashIdx + 1).trim();
    if (isAcpProviderId(prefix)) {
      return {
        provider: prefix,
        modelId: !rest || rest === "default" ? undefined : rest,
      };
    }
  }

  return { provider: defaultProvider, modelId: raw };
}

function extractMessageContent(content: unknown): {
  text: string;
  imageBlocks: ContentBlock[];
} {
  if (typeof content === "string") {
    return { text: content, imageBlocks: [] };
  }
  if (!Array.isArray(content)) {
    return { text: content == null ? "" : JSON.stringify(content), imageBlocks: [] };
  }

  const textParts: string[] = [];
  const imageBlocks: ContentBlock[] = [];

  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const item = part as Record<string, any>;
    if ((item.type === "text" || item.type === "input_text") && typeof item.text === "string") {
      textParts.push(item.text);
    } else if (item.type === "image_url" && item.image_url?.url) {
      const url = String(item.image_url.url);
      const dataMatch = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (dataMatch?.[1] && dataMatch?.[2]) {
        imageBlocks.push({
          type: "image",
          mimeType: dataMatch[1],
          data: dataMatch[2],
        });
      } else {
        textParts.push(`[Image URL: ${url}]`);
      }
    }
  }

  return {
    text: textParts.join("\n"),
    imageBlocks,
  };
}

export function messagesToPromptPayload(messages: OpenAiChatMessage[]): {
  prompt: string;
  imageBlocks: ContentBlock[];
} {
  const systemTexts: string[] = [];
  const turns: Array<{ role: string; text: string }> = [];
  const allImages: ContentBlock[] = [];

  for (const msg of messages) {
    const role = (msg.role || "user").toLowerCase();
    const { text, imageBlocks } = extractMessageContent(msg.content);
    if (imageBlocks.length > 0) {
      allImages.push(...imageBlocks);
    }

    if (role === "system" || role === "developer") {
      if (text.trim()) systemTexts.push(text.trim());
      continue;
    }

    let formatted = text;
    if (role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const toolCallsNote = `[Tool calls: ${JSON.stringify(msg.tool_calls)}]`;
      formatted = formatted ? `${formatted}\n${toolCallsNote}` : toolCallsNote;
    }
    if (role === "tool" && msg.tool_call_id) {
      formatted = `[Tool result (${msg.tool_call_id})]: ${formatted}`;
    }

    turns.push({ role, text: formatted });
  }

  const systemBlock = systemTexts.length > 0 ? systemTexts.join("\n\n") : "";

  if (turns.length === 0) {
    return { prompt: systemBlock, imageBlocks: allImages };
  }

  if (turns.length === 1 && turns[0]!.role === "user") {
    const prompt = systemBlock
      ? `System instructions:\n${systemBlock}\n\n${turns[0]!.text}`
      : turns[0]!.text;
    return { prompt, imageBlocks: allImages };
  }

  const lines: string[] = [];
  if (systemBlock) {
    lines.push(`System instructions:\n${systemBlock}`);
  }

  const prior = turns.slice(0, -1);
  const latest = turns[turns.length - 1]!;
  if (prior.length > 0) {
    lines.push(
      "Conversation history:\n" +
        prior.map((t) => `[${t.role.toUpperCase()}]\n${t.text}`).join("\n\n")
    );
  }

  if (latest.role === "user") {
    lines.push(latest.text);
  } else {
    lines.push(`[${latest.role.toUpperCase()}]\n${latest.text}`);
  }

  return {
    prompt: lines.join("\n\n"),
    imageBlocks: allImages,
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, X-Kloudia-Mode, X-Kloudia-Session-Id",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(body);
}

function sendOpenAiError(
  res: ServerResponse,
  status: number,
  message: string,
  type: string = "invalid_request_error",
  code: string | null = null
): void {
  sendJson(res, status, {
    error: {
      message,
      type,
      param: null,
      code,
    },
  });
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error(`Request body exceeded ${MAX_BODY_BYTES} bytes.`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON request body."));
      }
    });

    req.on("error", (err) => reject(err));
  });
}

function commandAvailable(cmd: string): boolean {
  try {
    const res = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], {
      stdio: "ignore",
      timeout: 1500,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

export interface OpenAiServerHandle {
  server: http.Server;
  url: string;
  host: string;
  port: number;
  defaultProvider: AcpProviderId;
  defaultMode: "build" | "plan";
  permissionMode: ServerPermissionMode;
  hasApiKey: boolean;
  close: () => Promise<void>;
}

export async function startOpenAiServer(
  options: OpenAiServerOptions = {}
): Promise<OpenAiServerHandle> {
  const settings = await loadSettings();
  const host = resolveServeHost(options.host);
  const port =
    options.port ??
    (process.env.KLOUDIA_PORT ? Number(process.env.KLOUDIA_PORT) : 8787);
  const defaultProvider: AcpProviderId =
    options.defaultProvider ||
    (settings.provider && isAcpProviderId(settings.provider) ? settings.provider : "devin");
  const defaultMode: "build" | "plan" = options.defaultMode || "build";
  const permissionMode: ServerPermissionMode = options.permissionMode || "auto";
  const apiKey = options.apiKey ?? process.env.KLOUDIA_API_KEY;
  const createClient =
    options.clientFactory || ((provider: AcpProviderId) => new AcpAgentClient(provider));

  const clients = new Map<AcpProviderId, AcpAgentClient>();
  const locks = new Map<AcpProviderId, Promise<void>>();
  const modelCache = new Map<AcpProviderId, AcpModelOption[]>();
  const createdEpoch = Math.floor(Date.now() / 1000);

  const getOrCreateClient = (provider: AcpProviderId): AcpAgentClient => {
    let client = clients.get(provider);
    if (!client) {
      client = createClient(provider);
      client.setPermissionHandler(async (req) => {
        if (permissionMode === "reject") {
          const rejectOpt =
            req.options.find((o) => o.kind === "reject_once") ||
            req.options.find((o) => o.kind === "reject_always");
          return rejectOpt?.optionId || "";
        }
        const allowOpt =
          req.options.find((o) => o.kind === "allow_always") ||
          req.options.find((o) => o.kind === "allow_once") ||
          req.options[0];
        return allowOpt?.optionId || "";
      });
      clients.set(provider, client);
    }
    return client;
  };

  const withProviderLock = async <T>(
    provider: AcpProviderId,
    fn: () => Promise<T>
  ): Promise<T> => {
    const previous = locks.get(provider) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => gate, () => gate);
    locks.set(provider, next);
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const isProviderDiscoverable = async (provider: AcpProviderId): Promise<boolean> => {
    if (options.clientFactory || provider === defaultProvider || clients.has(provider)) {
      return true;
    }
    const freshSettings = await loadSettings();
    if (provider === "devin") {
      return commandAvailable(freshSettings.devin?.command || "devin");
    }
    if (provider === "antigravity") {
      return commandAvailable(freshSettings.antigravity?.command || "agy");
    }
    if (provider === "codex") {
      return Boolean(
        freshSettings.codex?.command ||
          commandAvailable("codex-acp") ||
          commandAvailable("codex")
      );
    }
    return false;
  };

  const getModelsForProvider = async (
    provider: AcpProviderId
  ): Promise<AcpModelOption[]> => {
    const cached = modelCache.get(provider);
    if (cached) return cached;
    if (!(await isProviderDiscoverable(provider))) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODEL_DISCOVERY_TIMEOUT_MS);
    timer.unref?.();

    try {
      return await withProviderLock(provider, async () => {
        const recheck = modelCache.get(provider);
        if (recheck) return recheck;
        const client = getOrCreateClient(provider);
        await client.ensureSession(defaultMode, controller.signal);
        const list = client.getAvailableModels();
        modelCache.set(provider, list);
        return list;
      });
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  };

  const buildModelEntries = async () => {
    const perProvider = await Promise.all(
      ALL_ACP_PROVIDERS.map(async (provider) => ({
        provider,
        models: await getModelsForProvider(provider),
      }))
    );

    const data: Array<{
      id: string;
      object: "model";
      created: number;
      owned_by: string;
      name?: string;
    }> = [];

    for (const provider of ALL_ACP_PROVIDERS) {
      data.push({
        id: provider,
        object: "model",
        created: createdEpoch,
        owned_by: provider,
      });
    }

    for (const { provider, models } of perProvider) {
      for (const m of models) {
        data.push({
          id: `${provider}/${m.modelId}`,
          object: "model",
          created: createdEpoch,
          owned_by: provider,
          name: m.name,
        });
      }
    }

    return data;
  };

  const isAuthorized = (req: IncomingMessage): boolean => {
    if (!apiKey) return true;
    const header = req.headers.authorization || "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match?.[1] === apiKey;
  };

  const handleChatCompletions = async (req: IncomingMessage, res: ServerResponse) => {
    let body: OpenAiChatCompletionRequest;
    try {
      body = (await readJsonBody(req)) as OpenAiChatCompletionRequest;
    } catch (err: any) {
      sendOpenAiError(res, 400, err?.message || "Invalid request body.");
      return;
    }

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      sendOpenAiError(res, 400, "'messages' must be a non-empty array.");
      return;
    }

    const { provider, modelId } = resolveProviderAndModel(
      body.model,
      defaultProvider,
      options.defaultModel
    );
    const { prompt, imageBlocks } = messagesToPromptPayload(body.messages);
    if (!prompt.trim() && imageBlocks.length === 0) {
      sendOpenAiError(res, 400, "At least one non-empty message is required.");
      return;
    }

    const headerMode = String(req.headers["x-kloudia-mode"] || "").toLowerCase();
    const mode: "build" | "plan" =
      body.mode === "plan" || headerMode === "plan"
        ? "plan"
        : body.mode === "build" || headerMode === "build"
          ? "build"
          : defaultMode;

    const sessionKey =
      typeof req.headers["x-kloudia-session-id"] === "string"
        ? req.headers["x-kloudia-session-id"].trim()
        : "";
    const stream = Boolean(body.stream);
    const includeUsage = Boolean(body.stream_options?.include_usage);
    const completionId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);

    const controller = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) {
        controller.abort(new Error("Client disconnected."));
      }
    };
    res.on("close", onResClose);

    try {
      await withProviderLock(provider, async () => {
        if (controller.signal.aborted) {
          throw new Error("Client disconnected.");
        }

        const client = getOrCreateClient(provider);
        // Stateless OpenAI behavior by default: reset session on the warm ACP connection
        // unless caller explicitly opts into sticky session continuity.
        if (!sessionKey) {
          client.resetSession();
        }
        await client.ensureSession(mode, controller.signal);

        const availableModels = client.getAvailableModels();
        if (availableModels.length > 0) {
          modelCache.set(provider, availableModels);
        }

        if (modelId && modelId !== client.getCurrentModel().modelId) {
          await client.setModel(modelId, false);
        }

        if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) {
          const effortCfg = client.getEffortConfig();
          if (effortCfg && effortCfg.currentValue !== body.reasoning_effort.trim()) {
            await client.setConfigOption(effortCfg.id, body.reasoning_effort.trim());
          }
        }

        const effectiveModelId = client.getCurrentModel().modelId || modelId || "default";
        const responseModel =
          body.model && body.model.trim()
            ? body.model.trim()
            : `${provider}/${effectiveModelId}`;

        if (!stream) {
          const result = await client.sendPrompt(prompt, {
            mode,
            quiet: true,
            signal: controller.signal,
            extraBlocks: imageBlocks,
          });
          const usage = client.getSessionUsage().lastTurnUsage;
          const promptTokens = usage?.inputTokens ?? 0;
          const completionTokens = usage?.outputTokens ?? 0;
          const totalTokens = usage?.totalTokens ?? promptTokens + completionTokens;

          if (!res.writableEnded) {
            sendJson(res, 200, {
              id: completionId,
              object: "chat.completion",
              created,
              model: responseModel,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: result.response,
                  },
                  finish_reason: "stop",
                },
              ],
              usage: {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: totalTokens,
              },
            });
          }
          return;
        }

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          "Access-Control-Allow-Origin": "*",
        });

        const writeEvent = (payload: unknown) => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };

        writeEvent({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: responseModel,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "" },
              finish_reason: null,
            },
          ],
        });

        await client.sendPrompt(prompt, {
          mode,
          quiet: true,
          signal: controller.signal,
          extraBlocks: imageBlocks,
          callbacks: {
            onChunk: (delta) => {
              writeEvent({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: responseModel,
                choices: [
                  {
                    index: 0,
                    delta: { content: delta },
                    finish_reason: null,
                  },
                ],
              });
            },
            onThought: (delta) => {
              writeEvent({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: responseModel,
                choices: [
                  {
                    index: 0,
                    delta: { reasoning_content: delta },
                    finish_reason: null,
                  },
                ],
              });
            },
          },
        });

        writeEvent({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: responseModel,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: "stop",
            },
          ],
        });

        if (includeUsage) {
          const usage = client.getSessionUsage().lastTurnUsage;
          const promptTokens = usage?.inputTokens ?? 0;
          const completionTokens = usage?.outputTokens ?? 0;
          const totalTokens = usage?.totalTokens ?? promptTokens + completionTokens;
          writeEvent({
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: responseModel,
            choices: [],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: totalTokens,
            },
          });
        }

        if (!res.writableEnded && !res.destroyed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      });
    } catch (err: any) {
      if (controller.signal.aborted && res.destroyed) {
        return;
      }
      const message = err?.message || "Internal ACP error";
      if (!res.headersSent) {
        sendOpenAiError(res, 500, message, "server_error");
      } else if (!res.writableEnded && !res.destroyed) {
        res.write(
          `data: ${JSON.stringify({ error: { message, type: "server_error" } })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } finally {
      res.off("close", onResClose);
    }
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const urlPath = new URL(req.url || "/", `http://${host}:${port}`).pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers":
          "Authorization, Content-Type, X-Kloudia-Mode, X-Kloudia-Session-Id",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      });
      res.end();
      return;
    }

    if (method === "GET" && (urlPath === "/" || urlPath === "/health")) {
      sendJson(res, 200, {
        status: "ok",
        service: "kloudia-openai-acp-server",
        defaultProvider,
        providers: ALL_ACP_PROVIDERS,
      });
      return;
    }

    if (!isAuthorized(req)) {
      sendOpenAiError(
        res,
        401,
        "Invalid or missing API key.",
        "invalid_request_error",
        "invalid_api_key"
      );
      return;
    }

    if (method === "GET" && (urlPath === "/v1/models" || urlPath === "/models")) {
      const data = await buildModelEntries();
      sendJson(res, 200, { object: "list", data });
      return;
    }

    if (
      method === "GET" &&
      (urlPath.startsWith("/v1/models/") || urlPath.startsWith("/models/"))
    ) {
      const rawId = decodeURIComponent(
        urlPath.replace(/^\/v1\/models\//, "").replace(/^\/models\//, "")
      );
      const models = await buildModelEntries();
      const found = models.find((m) => m.id === rawId);
      if (found) {
        sendJson(res, 200, found);
        return;
      }
      const resolved = resolveProviderAndModel(rawId, defaultProvider);
      if (rawId.includes("/") || isAcpProviderId(rawId)) {
        sendJson(res, 200, {
          id: rawId,
          object: "model",
          created: createdEpoch,
          owned_by: resolved.provider,
        });
        return;
      }
      sendOpenAiError(res, 404, `Model '${rawId}' not found.`, "invalid_request_error", "model_not_found");
      return;
    }

    if (
      method === "POST" &&
      (urlPath === "/v1/chat/completions" || urlPath === "/chat/completions")
    ) {
      await handleChatCompletions(req, res);
      return;
    }

    sendOpenAiError(
      res,
      404,
      `Unsupported endpoint: ${method} ${urlPath}`,
      "invalid_request_error"
    );
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const displayHost = host === "0.0.0.0" ? "localhost" : host;
  const url = `http://${displayHost}:${actualPort}`;

  if (!options.quiet) {
    console.log(pc.bold(pc.magenta("\n✦ Kloudia OpenAI-Compatible ACP Server")));
    console.log(`  ${pc.gray("Base URL:")}        ${pc.cyan(`${url}/v1`)}`);
    console.log(`  ${pc.gray("Default ACP:")}     ${pc.bold(defaultProvider)}${options.defaultModel ? pc.gray(` (${options.defaultModel})`) : ""}`);
    console.log(`  ${pc.gray("Permissions:")}     ${permissionMode === "auto" ? pc.yellow("auto-approve") : pc.green("reject-tools")}`);
    console.log(`  ${pc.gray("Model Routing:")}   devin/<model> · codex/<model> · antigravity/<model>`);
    if (host === "0.0.0.0" && !apiKey) {
      console.log(pc.yellow("  ⚠ Warning: Bound to 0.0.0.0 without --api-key (KLOUDIA_API_KEY)."));
    }
    console.log(pc.gray("\n  Press Ctrl+C to stop.\n"));
  }

  return {
    server,
    url,
    host,
    port: actualPort,
    defaultProvider,
    defaultMode,
    permissionMode,
    hasApiKey: Boolean(apiKey),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([...clients.values()].map((c) => c.close().catch(() => {})));
      clients.clear();
    },
  };
}
