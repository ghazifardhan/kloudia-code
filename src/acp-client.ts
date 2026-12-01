import { spawn, spawnSync, type ChildProcess } from "child_process";
import { Readable, Writable } from "stream";
import { readFile } from "fs/promises";
import { existsSync } from "fs";
import { homedir } from "os";
import path from "path";
import inquirer from "inquirer";
import pc from "picocolors";
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ActiveSession,
  type InitializeResponse,
  type ContentBlock,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { loadSettings, saveSettings } from "./settings";
import { renderMarkdown, startToolProgress, stopToolProgress } from "./ui";
import { getTaggedFiles, isImageFile } from "./context";
import { buildSimpleDiff, type DiffSummary } from "./tui/diff";
import type { AgentUiCallbacks, PermissionRequestPayload } from "./tui/types";
import pkg from "../package.json";

export type AcpProviderId = "antigravity" | "codex";

export interface AcpPromptResult {
  response: string;
  acpSessionId: string;
}

export interface AcpModelOption {
  modelId: string;
  name: string;
  description?: string | null;
}

export interface AcpConfigChoice {
  value: string;
  name: string;
  description?: string | null;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  description?: string | null;
  currentValue: string;
  options: AcpConfigChoice[];
}

export interface AcpAccountInfo {
  email?: string;
  tier?: string;
  authMethodId?: string;
}

function commandExists(cmd: string): boolean {
  try {
    const res = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], {
      stdio: "ignore",
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function formatPlanTier(planType?: string): string | undefined {
  if (!planType) return undefined;
  const normalized = planType.trim().toLowerCase();
  if (!normalized) return undefined;
  const label = normalized.charAt(0).toUpperCase() + normalized.slice(1);
  return `ChatGPT ${label}`;
}

export class AcpAgentClient {
  readonly provider: AcpProviderId;
  private child: ChildProcess | null = null;
  private connection: ClientConnection | null = null;
  private initResponse: InitializeResponse | null = null;
  private contextualizedSession?: ActiveSession;
  private activeSession: ActiveSession | null = null;
  private alwaysAllowedTools: Set<string> = new Set();
  private stderrBuffer: string = "";
  private accountEmail?: string;
  private accountTier?: string;
  private authMethodId?: string;
  private availableModels: AcpModelOption[] = [];
  private currentModelId?: string;
  private configOptions: AcpConfigOption[] = [];
  private permissionHandler: ((req: PermissionRequestPayload) => Promise<string>) | null = null;

  constructor(provider: AcpProviderId = "antigravity") {
    this.provider = provider;
  }

  get displayName(): string {
    return this.provider === "codex" ? "Codex" : "Antigravity";
  }

  setPermissionHandler(handler: ((req: PermissionRequestPayload) => Promise<string>) | null): void {
    this.permissionHandler = handler;
  }

  resetPermissions(): void {
    this.alwaysAllowedTools.clear();
  }

  get isConnected(): boolean {
    return this.connection !== null && this.child !== null && !this.child.killed;
  }

  get currentSessionId(): string | undefined {
    return this.activeSession?.sessionId;
  }

  get authMethods() {
    return this.initResponse?.authMethods ?? [];
  }

  getAvailableModels(): AcpModelOption[] {
    return this.availableModels;
  }

  getConfigOptions(): AcpConfigOption[] {
    return this.configOptions;
  }

  getEffortConfig(): AcpConfigOption | undefined {
    return this.configOptions.find(
      (c) =>
        c.category === "thought_level" ||
        c.id === "thought_level" ||
        c.id === "reasoning_effort"
    );
  }

  getCurrentEffort(): string | undefined {
    return this.getEffortConfig()?.currentValue;
  }

  private normalizeConfigOptions(raw: any): AcpConfigOption[] {
    if (!Array.isArray(raw)) return [];
    const result: AcpConfigOption[] = [];
    for (const item of raw) {
      if (!item || typeof item.id !== "string" || !Array.isArray(item.options)) continue;
      const flatOptions: AcpConfigChoice[] = [];
      for (const opt of item.options) {
        if (opt && typeof opt.value === "string") {
          flatOptions.push({
            value: opt.value,
            name: typeof opt.name === "string" ? opt.name : opt.value,
            description: opt.description ?? null,
          });
        } else if (opt && Array.isArray(opt.options)) {
          for (const sub of opt.options) {
            if (sub && typeof sub.value === "string") {
              flatOptions.push({
                value: sub.value,
                name: typeof sub.name === "string" ? sub.name : sub.value,
                description: sub.description ?? null,
              });
            }
          }
        }
      }
      if (flatOptions.length > 0) {
        result.push({
          id: item.id,
          name: typeof item.name === "string" ? item.name : item.id,
          category: typeof item.category === "string" ? item.category : undefined,
          description: item.description ?? null,
          currentValue: typeof item.currentValue === "string" ? item.currentValue : flatOptions[0]!.value,
          options: flatOptions,
        });
      }
    }
    return result;
  }

  getCurrentModel(): { modelId?: string; name?: string } {
    const id = this.currentModelId;
    const found = this.availableModels.find((m) => m.modelId === id);
    return { modelId: id, name: found?.name || id };
  }

  async getAccountInfo(): Promise<AcpAccountInfo> {
    if (this.provider === "antigravity") {
      if (!this.accountEmail) {
        this.accountEmail = await this.readActiveGoogleAccount();
      }
      if (!this.authMethodId) {
        const settings = await loadSettings();
        this.authMethodId = settings.antigravity?.authMethodId;
      }
    } else {
      const codexInfo = await this.readActiveCodexAccount();
      if (!this.accountEmail && codexInfo.email) {
        this.accountEmail = codexInfo.email;
      }
      if (!this.accountTier && codexInfo.tier) {
        this.accountTier = codexInfo.tier;
      }
      if (!this.authMethodId) {
        const settings = await loadSettings();
        this.authMethodId = settings.codex?.authMethodId || codexInfo.authMethodId;
      }
    }

    return {
      email: this.accountEmail,
      tier: this.accountTier,
      authMethodId: this.authMethodId,
    };
  }

  private async readActiveGoogleAccount(): Promise<string | undefined> {
    try {
      const accountsPath = path.join(homedir(), ".gemini", "google_accounts.json");
      if (existsSync(accountsPath)) {
        const data = JSON.parse(await readFile(accountsPath, "utf-8"));
        if (typeof data?.active === "string" && data.active.trim()) {
          return data.active.trim();
        }
      }
    } catch {}
    return undefined;
  }

  private async readActiveCodexAccount(): Promise<AcpAccountInfo> {
    try {
      const authPath = path.join(homedir(), ".codex", "auth.json");
      if (!existsSync(authPath)) return {};
      const data = JSON.parse(await readFile(authPath, "utf-8"));
      const authMode = typeof data?.auth_mode === "string" ? data.auth_mode : undefined;
      const idToken = data?.tokens?.id_token;
      if (typeof idToken === "string" && idToken.includes(".")) {
        const payloadPart = idToken.split(".")[1];
        if (payloadPart) {
          const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf-8"));
          const email = typeof payload?.email === "string" ? payload.email : undefined;
          const planType = payload?.["https://api.openai.com/auth"]?.chatgpt_plan_type;
          return {
            email,
            tier: formatPlanTier(planType) || (authMode === "chatgpt" ? "ChatGPT" : undefined),
            authMethodId: authMode === "chatgpt" ? "chat-gpt" : authMode,
          };
        }
      }
      if (authMode === "api_key" || data?.OPENAI_API_KEY) {
        return { tier: "API Key", authMethodId: "api-key" };
      }
    } catch {}
    return {};
  }

  private extractTier(meta: any): string | undefined {
    const tier = meta?.antigravity?.tier;
    if (tier && typeof tier.name === "string") {
      return tier.name;
    }
    return undefined;
  }

  private async persistProviderSettings(partial: { authMethodId?: string; model?: string; setActiveProvider?: boolean }) {
    if (this.provider === "codex") {
      await saveSettings({
        ...(partial.setActiveProvider ? { provider: "codex" as const } : {}),
        codex: {
          ...(partial.authMethodId !== undefined ? { authMethodId: partial.authMethodId } : {}),
          ...(partial.model !== undefined ? { model: partial.model } : {}),
        },
      });
    } else {
      await saveSettings({
        ...(partial.setActiveProvider ? { provider: "antigravity" as const } : {}),
        antigravity: {
          ...(partial.authMethodId !== undefined ? { authMethodId: partial.authMethodId } : {}),
          ...(partial.model !== undefined ? { model: partial.model } : {}),
        },
      });
    }
  }

  private async buildSpawnSpec() {
    const settings = await loadSettings();

    if (this.provider === "codex") {
      const cx = settings.codex || {};
      if (cx.command) {
        return { command: cx.command, args: [...(cx.args || [])], settings };
      }
      if (commandExists("codex-acp")) {
        return { command: "codex-acp", args: [...(cx.args || [])], settings };
      }
      if (commandExists("bunx")) {
        return {
          command: "bunx",
          args: ["@agentclientprotocol/codex-acp", ...(cx.args || [])],
          settings,
        };
      }
      return {
        command: "npx",
        args: ["-y", "@agentclientprotocol/codex-acp", ...(cx.args || [])],
        settings,
      };
    }

    const ag = settings.antigravity || {};
    const command = ag.command || "agy";
    const args = [...(ag.args || ["acp", "--stdio"])];

    if (ag.sandbox && !args.includes("--sandbox")) {
      args.push("--sandbox");
    }
    if (ag.dangerouslySkipPermissions && !args.includes("--dangerously-skip-permissions")) {
      args.push("--dangerously-skip-permissions");
    }
    if (ag.agent && !args.includes("--agent")) {
      args.push("--agent", ag.agent);
    }

    return { command, args, settings };
  }

  async connect(): Promise<InitializeResponse> {
    if (this.isConnected && this.initResponse) {
      return this.initResponse;
    }

    const { command, args } = await this.buildSpawnSpec();
    this.stderrBuffer = "";

    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: process.cwd(),
      env: process.env,
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrBuffer += chunk.toString();
      if (this.stderrBuffer.length > 4000) {
        this.stderrBuffer = this.stderrBuffer.slice(-4000);
      }
    });

    child.on("exit", () => {
      this.activeSession = null;
      this.connection = null;
      this.child = null;
    });

    this.child = child;

    if (!child.stdin || !child.stdout) {
      throw new Error(`Failed to open stdio streams for ${command}`);
    }

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
    );

    const app = client().onRequest(
      "session/request_permission",
      async ({ params }) => await this.handlePermissionRequest(params)
    );

    const conn = app.connect(stream);
    this.connection = conn;

    const init = await conn.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: {
        name: "kloudia-code",
        version: pkg.version || "1.16.0",
      },
      clientCapabilities: {},
    });

    this.initResponse = init;
    return init;
  }

  private async handlePermissionRequest(
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    stopToolProgress();

    const toolTitle = params.toolCall?.title || params.toolCall?.kind || "tool";
    const toolKey = `${params.toolCall?.kind || "tool"}:${toolTitle}`;

    const allowAlwaysOpt = params.options.find((o) => o.kind === "allow_always");
    const allowOnceOpt = params.options.find((o) => o.kind === "allow_once");
    const rejectOpt =
      params.options.find((o) => o.kind === "reject_once") ||
      params.options.find((o) => o.kind === "reject_always");

    if (this.alwaysAllowedTools.has(toolKey) && (allowAlwaysOpt || allowOnceOpt)) {
      return {
        outcome: {
          outcome: "selected",
          optionId: (allowAlwaysOpt || allowOnceOpt)!.optionId,
        },
      };
    }

    let selectedOptionId: string | undefined;

    if (this.permissionHandler) {
      const { diff, command } = this.extractPermissionPreview(params.toolCall);
      selectedOptionId = await this.permissionHandler({
        title: toolTitle,
        detail: params.toolCall?.kind || undefined,
        diff,
        command,
        options: params.options.map((opt) => ({
          optionId: opt.optionId,
          name: opt.name,
          kind: opt.kind,
        })),
      });
    } else {
      console.log(`\n${pc.bold(pc.yellow(`⚠ ${this.displayName} Permission Request`))}`);
      console.log(`  ${pc.cyan("Action:")} ${pc.bold(toolTitle)}`);

      const choices = params.options.map((opt) => ({
        name: opt.name,
        value: opt.optionId,
      }));

      const answer = await inquirer.prompt([
        {
          type: "list",
          name: "optionId",
          message: `Allow ${this.displayName} to execute this action?`,
          choices,
        },
      ]);
      selectedOptionId = answer.optionId;
    }

    const chosen = params.options.find((o) => o.optionId === selectedOptionId);
    if (chosen?.kind === "allow_always") {
      this.alwaysAllowedTools.add(toolKey);
    }

    if (!selectedOptionId && rejectOpt) {
      return {
        outcome: { outcome: "selected", optionId: rejectOpt.optionId },
      };
    }

    return {
      outcome: {
        outcome: "selected",
        optionId: selectedOptionId || params.options[0]?.optionId || "",
      },
    };
  }

  private extractPermissionPreview(toolCall: any): { diff?: DiffSummary; command?: string } {
    let diff: DiffSummary | undefined;
    let command: string | undefined;

    if (Array.isArray(toolCall?.content)) {
      for (const item of toolCall.content) {
        if (item?.type === "diff" && typeof item.newText === "string") {
          diff = buildSimpleDiff(
            typeof item.oldText === "string" ? item.oldText : "",
            item.newText,
            typeof item.path === "string" ? item.path : undefined
          );
          break;
        }
      }
    }

    const rawInput = toolCall?.rawInput;
    if (rawInput && typeof rawInput === "object") {
      if (!command) {
        const cmd = rawInput.command || rawInput.CommandLine || rawInput.cmd;
        if (typeof cmd === "string" && cmd.trim()) {
          command = cmd.trim();
        } else if (Array.isArray(cmd)) {
          command = cmd.join(" ");
        }
      }
      if (!diff && typeof rawInput.newString === "string" && typeof rawInput.oldString === "string") {
        diff = buildSimpleDiff(rawInput.oldString, rawInput.newString, rawInput.path || rawInput.filePath);
      }
    }

    return { diff, command };
  }

  async authenticateWithMethod(methodId: string): Promise<AcpAccountInfo> {
    await this.connect();
    this.authMethodId = methodId;
    const authRes: any = await this.connection!.agent.request("authenticate", { methodId });
    this.accountTier = this.extractTier(authRes?._meta) || this.accountTier;
    await this.persistProviderSettings({ authMethodId: methodId, setActiveProvider: true });
    await this.ensureSession();
    return await this.getAccountInfo();
  }

  async login(preferredMethodId?: string): Promise<void> {
    const init = await this.connect();
    const methods = init.authMethods || [];

    if (methods.length === 0) {
      console.log(pc.green(`\n✔ ${this.displayName} ACP does not require additional authentication.`));
      await this.persistProviderSettings({ setActiveProvider: true });
      return;
    }

    let methodId = preferredMethodId;
    if (!methodId) {
      const answer = await inquirer.prompt([
        {
          type: "list",
          name: "methodId",
          message: `Select ${this.displayName} ACP authentication method:`,
          choices: methods.map((m) => ({
            name: m.description ? `${m.name} — ${pc.gray(m.description)}` : m.name,
            value: m.id,
          })),
        },
      ]);
      methodId = answer.methodId;
    }

    if (!methodId) {
      throw new Error("No authentication method selected.");
    }

    this.authMethodId = methodId;
    startToolProgress(`Authenticating with ${this.displayName} (${methodId})...`);
    try {
      const authRes: any = await this.connection!.agent.request("authenticate", { methodId });
      stopToolProgress();
      this.accountTier = this.extractTier(authRes?._meta) || this.accountTier;
    } catch (err: any) {
      stopToolProgress();
      const canFallbackInteractive =
        (this.provider === "antigravity" &&
          (methodId === "oauth-personal" || methodId === "oauth-business")) ||
        (this.provider === "codex" && methodId === "chat-gpt");

      if (canFallbackInteractive) {
        console.log(
          pc.yellow(
            `\nℹ Launching interactive ${this.displayName} login (${err.message || "terminal auth"})...`
          )
        );
        await this.runInteractiveCliLogin();
      } else {
        throw err;
      }
    }

    await this.persistProviderSettings({ authMethodId: methodId, setActiveProvider: true });

    await this.ensureSession();
    const account = await this.getAccountInfo();
    const model = this.getCurrentModel();

    console.log(
      pc.green(`\n✔ Logged in to ${this.displayName} via ACP (${methodId}) and set as active provider.`)
    );
    if (account.email || account.tier) {
      const accLabel = [account.email, account.tier ? pc.cyan(account.tier) : undefined]
        .filter(Boolean)
        .join(" · ");
      console.log(`  ${pc.gray("Account:")} ${accLabel}`);
    }
    if (model.modelId) {
      console.log(`  ${pc.gray("Model:")}   ${pc.bold(model.name || model.modelId)} ${pc.gray(`(${model.modelId})`)}`);
    }
    console.log();
  }

  private async runInteractiveCliLogin(): Promise<void> {
    await this.close();

    const [loginCmd, loginArgs] =
      this.provider === "codex"
        ? ["codex", ["login"]]
        : [(await this.buildSpawnSpec()).command, ["acp", "--login"]];

    await new Promise<void>((resolve, reject) => {
      const loginProc = spawn(loginCmd, loginArgs, {
        stdio: "inherit",
        cwd: process.cwd(),
        env: process.env,
      });
      loginProc.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${loginCmd} ${loginArgs.join(" ")} exited with code ${code}`));
      });
      loginProc.on("error", reject);
    });

    await this.connect();
  }

  async ensureSession(mode: "build" | "plan" = "build"): Promise<ActiveSession> {
    await this.connect();
    if (!this.connection) {
      throw new Error("ACP connection not initialized.");
    }

    if (!this.activeSession) {
      this.activeSession = await this.connection.agent.buildSession(process.cwd()).start();
      const resp: any = this.activeSession.newSessionResponse;
      if (resp?.models?.availableModels) {
        this.availableModels = resp.models.availableModels;
      }
      if (resp?.models?.currentModelId) {
        this.currentModelId = resp.models.currentModelId;
      }
      if (resp?.configOptions) {
        this.configOptions = this.normalizeConfigOptions(resp.configOptions);
      }
      this.accountTier = this.extractTier(resp?._meta) || this.accountTier;
      await this.getAccountInfo();

      const settings = await loadSettings();
      const savedModel =
        this.provider === "codex" ? settings.codex?.model : settings.antigravity?.model;
      if (savedModel && savedModel !== this.currentModelId) {
        try {
          await this.setModel(savedModel, false);
        } catch {}
      }
    }

    if (mode === "plan" && this.activeSession.modes) {
      const planMode = this.activeSession.modes.availableModes.find(
        (m) =>
          m.id === "plan" ||
          m.id === "read-only" ||
          m.name.toLowerCase().includes("plan") ||
          m.name.toLowerCase().includes("read-only")
      );
      if (planMode && this.activeSession.modes.currentModeId !== planMode.id) {
        try {
          await this.connection.agent.request("session/set_mode", {
            sessionId: this.activeSession.sessionId,
            modeId: planMode.id,
          });
        } catch {}
      }
    }

    return this.activeSession;
  }

  async setModel(modelId: string, persist: boolean = true): Promise<void> {
    if (!this.activeSession) {
      await this.ensureSession();
    }
    if (!this.connection || !this.activeSession) {
      throw new Error("ACP session is not active.");
    }

    await this.connection.agent.request("session/set_model", {
      sessionId: this.activeSession.sessionId,
      modelId,
    });
    this.currentModelId = modelId;

    if (persist) {
      await this.persistProviderSettings({ model: modelId });
    }
  }

  async setConfigOption(configId: string, value: string): Promise<AcpConfigOption[]> {
    if (!this.activeSession) {
      await this.ensureSession();
    }
    if (!this.connection || !this.activeSession) {
      throw new Error("ACP session is not active.");
    }

    const res: any = await this.connection.agent.request("session/set_config_option", {
      sessionId: this.activeSession.sessionId,
      configId,
      value,
    });

    if (res?.configOptions) {
      this.configOptions = this.normalizeConfigOptions(res.configOptions);
    } else {
      this.configOptions = this.configOptions.map((c) =>
        c.id === configId ? { ...c, currentValue: value } : c
      );
    }

    return this.configOptions;
  }

  resetSession(): void {
    this.contextualizedSession = undefined;
    this.activeSession?.dispose();
    this.activeSession = null;
  }

  private async buildPromptBlocks(userPrompt: string): Promise<ContentBlock[]> {
    const blocks: ContentBlock[] = [{ type: "text", text: userPrompt }];
    const tagged = getTaggedFiles();

    for (const filePath of tagged) {
      try {
        if (isImageFile(filePath)) {
          const buf = await readFile(filePath);
          const ext = path.extname(filePath).toLowerCase().replace(".", "");
          const mimeType = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
          blocks.push({
            type: "image",
            mimeType,
            data: buf.toString("base64"),
          });
        } else {
          const rel = path.relative(process.cwd(), filePath);
          const content = await readFile(filePath, "utf-8");
          blocks.push({
            type: "text",
            text: `\n\`\`\`${rel}\n${content}\n\`\`\``,
          });
        }
      } catch {}
    }

    return blocks;
  }

  private extractToolUpdateOutput(update: any): string | undefined {
    const parts: string[] = [];
    if (Array.isArray(update?.content)) {
      for (const item of update.content) {
        if (item?.type === "content" && item?.content?.type === "text" && typeof item.content.text === "string") {
          parts.push(item.content.text);
        } else if (item?.type === "text" && typeof item.text === "string") {
          parts.push(item.text);
        } else if (item?.type === "diff" && typeof item.path === "string") {
          parts.push(`Modified ${item.path}`);
        }
      }
    }
    if (parts.length > 0) {
      return parts.join("\n").trim();
    }
    if (typeof update?.rawOutput === "string" && update.rawOutput.trim()) {
      return update.rawOutput.trim();
    }
    if (update?.rawOutput && typeof update.rawOutput === "object") {
      if (typeof update.rawOutput.output === "string") return update.rawOutput.output.trim();
      if (typeof update.rawOutput.stdout === "string") return update.rawOutput.stdout.trim();
    }
    return undefined;
  }

  async sendPrompt(
    userPrompt: string,
    options: {
      signal?: AbortSignal;
      mode?: "build" | "plan";
      quiet?: boolean;
      resumeContext?: string;
      callbacks?: AgentUiCallbacks;
    } = {}
  ): Promise<AcpPromptResult> {
    const callbacks = options.callbacks;
    const silentConsole = Boolean(options.quiet || callbacks);
    const session = await this.ensureSession(options.mode || "build");
    const blocks = await this.buildPromptBlocks(userPrompt);

    if (this.contextualizedSession !== session && options.resumeContext) {
      blocks.unshift({ type: "text", text: "Prior conversation notes for reference:\n" + options.resumeContext });
    }

    const onAbort = () => {
      if (this.connection && this.activeSession) {
        this.connection.agent
          .notify("session/cancel", { sessionId: this.activeSession.sessionId })
          .catch(() => {});
      }
    };

    if (options.signal) {
      if (options.signal.aborted) {
        throw new Error("Prompt cancelled by user.");
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (!silentConsole) {
      startToolProgress(`Thinking (${this.displayName})...`);
    }

    let fullText = "";
    let spinnerStopped = false;
    const activeToolTitles = new Map<string, string>();

    const promptPromise = session.prompt(blocks);

    try {
      while (true) {
        if (options.signal?.aborted) {
          throw new Error("Prompt cancelled by user.");
        }

        const msg = await session.nextUpdate();

        if (msg.kind === "stop") {
          break;
        }

        const update = msg.update;

        if (update.sessionUpdate === "agent_message_chunk") {
          if (!spinnerStopped && !silentConsole) {
            stopToolProgress();
            spinnerStopped = true;
          }
          if (update.content.type === "text") {
            fullText += update.content.text;
            callbacks?.onChunk?.(update.content.text);
          }
        } else if (update.sessionUpdate === "agent_thought_chunk") {
          if (update.content.type === "text") {
            callbacks?.onThought?.(update.content.text);
          }
          if (!spinnerStopped && !silentConsole) {
            startToolProgress(`Thinking (${this.displayName})...`);
          }
        } else if (update.sessionUpdate === "tool_call") {
          const title = update.title || update.kind || "tool";
          activeToolTitles.set(update.toolCallId, title);
          callbacks?.onToolStart?.(update.toolCallId, title, update.kind || undefined);
          if (!silentConsole) {
            startToolProgress(title);
            spinnerStopped = false;
          }
        } else if (update.sessionUpdate === "tool_call_update") {
          const title = update.title || activeToolTitles.get(update.toolCallId) || "tool";
          const extractedOutput = this.extractToolUpdateOutput(update);
          if (update.status === "completed" || update.status === "failed") {
            callbacks?.onToolUpdate?.(update.toolCallId, update.status, title, undefined, extractedOutput);
            if (!silentConsole) {
              stopToolProgress(title, undefined, update.status !== "failed");
              spinnerStopped = true;
            }
          } else if (update.status === "in_progress") {
            callbacks?.onToolUpdate?.(update.toolCallId, "running", title, undefined, extractedOutput);
          }
        }
      }

      await promptPromise;
    } catch (err: any) {
      if (!spinnerStopped && !silentConsole) {
        stopToolProgress();
      }
      if (this.stderrBuffer.trim() && !err.message?.includes("cancelled")) {
        throw new Error(`${err.message}\n${pc.gray(this.stderrBuffer.trim())}`);
      }
      throw err;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }

    if (!spinnerStopped && !silentConsole) {
      stopToolProgress();
    }

    if (fullText && !silentConsole) {
      const headerColor = this.provider === "codex" ? pc.green : pc.cyan;
      console.log(`\n${pc.bold(headerColor(`✦ ${this.displayName}`))}`);
      console.log(renderMarkdown(fullText));
    }

    this.contextualizedSession = session;
    return {
      response: fullText,
      acpSessionId: session.sessionId,
    };
  }

  async close(): Promise<void> {
    this.resetSession();
    try {
      this.connection?.close();
    } catch {}
    this.connection = null;
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
    this.child = null;
    this.initResponse = null;
  }
}

export class AntigravityAcpClient extends AcpAgentClient {
  constructor() {
    super("antigravity");
  }
}
