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
import { getTaggedFiles, isImageFile, MAX_TOTAL_TAGGED_CHARS, readSafeTaggedFile } from "./context";
import { runProcessAsync } from "./tools";
import { buildSimpleDiff, type DiffSummary } from "./tui/diff";
import type { AgentUiCallbacks, PermissionRequestPayload } from "./tui/types";
import pkg from "../package.json";

export type AcpProviderId = "antigravity" | "codex" | "devin";

export function getAcpProviderDisplayName(provider: AcpProviderId): string {
  if (provider === "codex") return "Codex";
  if (provider === "devin") return "Devin";
  return "Antigravity";
}

function getAcpProviderCliColor(provider: AcpProviderId) {
  if (provider === "codex") return pc.green;
  if (provider === "devin") return pc.blue;
  return pc.cyan;
}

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

export interface AcpContextUsage {
  used: number;
  size: number;
  cost?: { amount: number; currency: string } | null;
  updatedAt: string;
}

export interface AcpTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AcpQuotaBucket {
  id: string;
  name: string;
  description?: string;
  window?: string;
  remainingFraction: number;
  resetTime?: string;
}

export interface AcpQuotaGroup {
  name: string;
  description?: string;
  buckets: AcpQuotaBucket[];
}

export interface AcpUsageReport {
  provider: AcpProviderId;
  account: AcpAccountInfo;
  model?: string;
  sessionId?: string;
  contextUsage?: AcpContextUsage;
  lastTurnUsage?: AcpTurnUsage;
  totalTurnTokens: number;
  quotaGroups?: AcpQuotaGroup[];
  quotaDescription?: string;
  quotaText?: string;
  quotaError?: string;
}

export function formatResetCountdown(resetTime?: string, description?: string): string {
  if (resetTime) {
    const targetMs = Date.parse(resetTime);
    if (!Number.isNaN(targetMs)) {
      const diffMs = targetMs - Date.now();
      if (diffMs <= 0) return "refreshing soon";
      const totalMins = Math.floor(diffMs / 60000);
      const days = Math.floor(totalMins / (60 * 24));
      const hours = Math.floor((totalMins % (60 * 24)) / 60);
      const mins = totalMins % 60;
      if (days > 0) return `resets in ${days}d ${hours}h`;
      if (hours > 0) return `resets in ${hours}h ${mins}m`;
      return `resets in ${Math.max(1, mins)}m`;
    }
  }
  if (description) {
    const m = description.match(/refresh(?:es)?\s+in\s+([^.]+)/i);
    if (m?.[1]) return `resets in ${m[1].trim()}`;
  }
  return resetTime || "";
}

export function renderGraphicBar(fraction: number, width: number = 24): { bar: string; pct: number } {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  const pct = Math.round(clamped * 100);
  const filled = Math.round(clamped * width);
  const empty = Math.max(0, width - filled);
  return {
    bar: "█".repeat(filled) + "░".repeat(empty),
    pct,
  };
}

function parseRemainingFraction(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1 ? raw / 100 : raw;
  }
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/%$/, "");
    const num = Number(cleaned);
    if (Number.isFinite(num)) {
      return raw.includes("%") || num > 1 ? num / 100 : num;
    }
  }
  return undefined;
}

function extractQuotaData(raw: unknown): {
  groups: AcpQuotaGroup[];
  description?: string;
} {
  if (!raw || typeof raw !== "object") return { groups: [] };
  const obj = raw as Record<string, any>;
  const data = obj.command?.data && typeof obj.command.data === "object" ? obj.command.data : obj;
  const description = typeof data.description === "string" ? data.description : undefined;

  if (Array.isArray(data.groups)) {
    const groups: AcpQuotaGroup[] = [];
    for (const g of data.groups) {
      if (!g || typeof g !== "object") continue;
      const buckets: AcpQuotaBucket[] = [];
      if (Array.isArray(g.buckets)) {
        for (const b of g.buckets) {
          if (!b || typeof b !== "object") continue;
          const frac =
            parseRemainingFraction(b.remaining_fraction ?? b.remainingFraction ?? b.remaining) ?? 0;
          buckets.push({
            id: String(b.id || b.window || b.name || buckets.length),
            name: String(b.name || b.window || b.id || "Limit"),
            description: typeof b.description === "string" ? b.description : undefined,
            window: typeof b.window === "string" ? b.window : undefined,
            remainingFraction: Math.max(0, Math.min(1, frac)),
            resetTime: typeof b.reset_time === "string" ? b.reset_time : typeof b.resetTime === "string" ? b.resetTime : undefined,
          });
        }
      }
      groups.push({
        name: String(g.name || "Models"),
        description: typeof g.description === "string" ? g.description : undefined,
        buckets,
      });
    }
    if (groups.length > 0) return { groups, description };
  }

  if (Array.isArray(data.models)) {
    const buckets: AcpQuotaBucket[] = [];
    for (const m of data.models) {
      if (!m || typeof m !== "object") continue;
      const frac = parseRemainingFraction(m.remaining_fraction ?? m.remainingFraction ?? m.remaining);
      if (frac === undefined) continue;
      buckets.push({
        id: String(m.id || m.modelId || m.model || buckets.length),
        name: String(m.name || m.model || m.modelId || "Model"),
        remainingFraction: Math.max(0, Math.min(1, frac)),
        resetTime: typeof m.resetAt === "string" ? m.resetAt : typeof m.reset_time === "string" ? m.reset_time : undefined,
      });
    }
    if (buckets.length > 0) {
      return { groups: [{ name: "Models", buckets }], description };
    }
  }

  return { groups: [], description };
}

function colorizeBar(bar: string, pct: number): string {
  if (pct >= 50) return pc.green(bar);
  if (pct >= 20) return pc.yellow(bar);
  return pc.red(bar);
}

export function formatAcpUsageReport(report: AcpUsageReport): string {
  const providerName = getAcpProviderDisplayName(report.provider);
  const headerColor = getAcpProviderCliColor(report.provider);
  const lines: string[] = [pc.bold(headerColor(`✦ ${providerName} ACP Usage`))];

  const accountParts = [report.account.email, report.account.tier].filter(Boolean);
  if (accountParts.length > 0) {
    lines.push(`  ${pc.gray("Account:")} ${accountParts.join(" · ")}`);
  }
  if (report.model) {
    lines.push(`  ${pc.gray("Model:")}   ${report.model}`);
  }

  if (report.quotaGroups && report.quotaGroups.length > 0) {
    for (const group of report.quotaGroups) {
      lines.push("");
      lines.push(`  ${pc.bold(group.name)}${group.description ? pc.gray(` — ${group.description}`) : ""}`);
      for (const b of group.buckets) {
        const { bar, pct } = renderGraphicBar(b.remainingFraction, 24);
        const label = b.name.replace(/\s+Remaining$/i, "").padEnd(18);
        const reset = formatResetCountdown(b.resetTime, b.description);
        lines.push(
          `    ${label} ${colorizeBar(bar, pct)} ${pc.bold(`${String(pct).padStart(3)}%`)} left${reset ? pc.gray(` · ↻ ${reset}`) : ""}`
        );
      }
    }
  } else if (report.quotaText) {
    lines.push("", report.quotaText);
  } else if (report.quotaError) {
    lines.push("", `  ${pc.yellow("⚠")} ${report.quotaError}`);
  }

  if (report.contextUsage) {
    const { used, size, cost } = report.contextUsage;
    const ratio = size > 0 ? Math.max(0, Math.min(1, used / size)) : 0;
    const { bar, pct } = renderGraphicBar(ratio, 20);
    const costStr =
      cost && typeof cost.amount === "number"
        ? ` · ${cost.amount.toFixed(4)} ${cost.currency || "USD"}`
        : "";
    lines.push("");
    lines.push(
      `  ${pc.gray("Session Context:")} ${colorizeBar(bar, 100 - pct)} ${used.toLocaleString()} / ${size.toLocaleString()} tokens (${pct}%)${costStr}`
    );
  }

  if (report.lastTurnUsage) {
    const u = report.lastTurnUsage;
    const parts: string[] = [];
    if (typeof u.inputTokens === "number") parts.push(`in=${u.inputTokens.toLocaleString()}`);
    if (typeof u.outputTokens === "number") parts.push(`out=${u.outputTokens.toLocaleString()}`);
    if (typeof u.cachedReadTokens === "number") parts.push(`cached=${u.cachedReadTokens.toLocaleString()}`);
    if (typeof u.thoughtTokens === "number") parts.push(`thought=${u.thoughtTokens.toLocaleString()}`);
    if (typeof u.totalTokens === "number") parts.push(`total=${u.totalTokens.toLocaleString()}`);
    if (parts.length > 0) {
      lines.push(`  ${pc.gray("Last Turn:")} ${parts.join(" · ")}`);
    }
  }
  if (report.totalTurnTokens > 0) {
    lines.push(`  ${pc.gray("Cumulative:")} ${report.totalTurnTokens.toLocaleString()} tokens`);
  }

  return lines.join("\n");
}

function commandExists(cmd: string): boolean {
  try {
    const res = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], {
      stdio: "ignore",
      timeout: 2000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new Error(`${label} cancelled by user.`));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${label} cancelled by user.`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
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
  private hasSessionModelsList: boolean = false;
  private configOptions: AcpConfigOption[] = [];
  private permissionHandler: ((req: PermissionRequestPayload) => Promise<string>) | null = null;
  private disconnectListeners = new Set<(err: Error) => void>();
  private connectPromise: Promise<InitializeResponse> | null = null;
  private lastContextUsage?: AcpContextUsage;
  private lastTurnUsage?: AcpTurnUsage;
  private totalTurnTokens: number = 0;

  constructor(provider: AcpProviderId = "antigravity") {
    this.provider = provider;
  }

  get displayName(): string {
    return getAcpProviderDisplayName(this.provider);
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

  private getModelConfigOption(): AcpConfigOption | undefined {
    return this.configOptions.find((c) => c.category === "model" || c.id === "model");
  }

  private syncModelsFromConfigOptions(): void {
    if (this.hasSessionModelsList) return;
    const modelCfg = this.getModelConfigOption();
    if (!modelCfg) return;
    this.availableModels = modelCfg.options.map((opt) => ({
      modelId: opt.value,
      name: opt.name,
      description: opt.description ?? null,
    }));
    this.currentModelId = modelCfg.currentValue;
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
    } else if (this.provider === "codex") {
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
    } else if (this.provider === "devin") {
      const devinInfo = await this.readActiveDevinAccount();
      if (!this.accountEmail && devinInfo.email) {
        this.accountEmail = devinInfo.email;
      }
      if (!this.accountTier && devinInfo.tier) {
        this.accountTier = devinInfo.tier;
      }
      if (!this.authMethodId) {
        const settings = await loadSettings();
        this.authMethodId = settings.devin?.authMethodId || devinInfo.authMethodId;
      }
    }

    return {
      email: this.accountEmail,
      tier: this.accountTier,
      authMethodId: this.authMethodId,
    };
  }

  private async readActiveDevinAccount(): Promise<AcpAccountInfo> {
    try {
      const { command } = await this.buildSpawnSpec();
      const res = await runProcessAsync(command, ["auth", "status"], {
        timeoutMs: 5000,
        env: { ...process.env, PAGER: "cat", TERM: "dumb" },
      });
      if (res.code !== 0 || !res.stdout) return {};
      const emailMatch = res.stdout.match(/^\s*Email:\s*(.+)$/im);
      const tierMatch = res.stdout.match(/^\s*Tier:\s*(.+)$/im);
      const planMatch = res.stdout.match(/^\s*Plan:\s*(.+)$/im);
      const loggedIn = /Logged in/i.test(res.stdout);
      const email = emailMatch?.[1]?.trim() || undefined;
      const tier = tierMatch?.[1]?.trim() || planMatch?.[1]?.trim() || undefined;
      return {
        email,
        tier,
        authMethodId: loggedIn ? "devin-browser" : undefined,
      };
    } catch {
      return {};
    }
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
    const patch = {
      ...(partial.authMethodId !== undefined ? { authMethodId: partial.authMethodId } : {}),
      ...(partial.model !== undefined ? { model: partial.model } : {}),
    };

    if (this.provider === "codex") {
      await saveSettings({
        ...(partial.setActiveProvider ? { provider: "codex" as const } : {}),
        codex: patch,
      });
    } else if (this.provider === "devin") {
      await saveSettings({
        ...(partial.setActiveProvider ? { provider: "devin" as const } : {}),
        devin: patch,
      });
    } else {
      await saveSettings({
        ...(partial.setActiveProvider ? { provider: "antigravity" as const } : {}),
        antigravity: patch,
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

    if (this.provider === "devin") {
      const dv = settings.devin || {};
      const command = dv.command || "devin";
      const args = [...(dv.args || ["acp"])];
      if (dv.cloud && !args.includes("--cloud")) {
        args.push("--cloud");
      }
      if (dv.processModel && !args.includes("--process-model")) {
        args.push("--process-model", dv.processModel);
      }
      return { command, args, settings };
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

  private notifyDisconnect(err: Error): void {
    for (const listener of [...this.disconnectListeners]) {
      try {
        listener(err);
      } catch {}
    }
    this.disconnectListeners.clear();
  }

  async connect(signal?: AbortSignal): Promise<InitializeResponse> {
    if (this.isConnected && this.initResponse) {
      return this.initResponse;
    }
    if (this.connectPromise) {
      return await withTimeout(this.connectPromise, 20000, `${this.displayName} ACP connect`, signal);
    }

    const doConnect = async (): Promise<InitializeResponse> => {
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

      const formatFailure = (reason: string) => {
        const stderr = this.stderrBuffer.trim();
        return new Error(stderr ? `${reason}\n${stderr}` : reason);
      };

      let spawnReject: ((err: Error) => void) | null = null;
      const earlyFailure = new Promise<never>((_, reject) => {
        spawnReject = reject;
      });
      // Prevent unhandled rejection if initialize wins the race first
      void earlyFailure.catch(() => {});

      child.on("error", (err: Error) => {
        const failure = formatFailure(`Failed to start ${command}: ${err.message}`);
        this.activeSession = null;
        this.connection = null;
        this.child = null;
        spawnReject?.(failure);
        this.notifyDisconnect(failure);
      });

      child.on("exit", (code, sig) => {
        const reason = sig ? `${command} exited (signal ${sig})` : `${command} exited with code ${code ?? "unknown"}`;
        const failure = formatFailure(reason);
        this.activeSession = null;
        this.connection = null;
        this.child = null;
        spawnReject?.(failure);
        this.notifyDisconnect(failure);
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

      const init = await Promise.race([
        conn.agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: {
            name: "kloudia-code",
            version: pkg.version || "1.18.0",
          },
          clientCapabilities: {},
        }),
        earlyFailure,
      ]);

      this.initResponse = init;
      return init;
    };

    this.connectPromise = doConnect();
    try {
      return await withTimeout(this.connectPromise, 20000, `${this.displayName} ACP initialize`, signal);
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    } finally {
      this.connectPromise = null;
    }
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

  async authenticateWithMethod(methodId: string, signal?: AbortSignal): Promise<AcpAccountInfo> {
    await this.connect(signal);
    this.authMethodId = methodId;
    const authRes: any = await withTimeout(
      this.connection!.agent.request("authenticate", { methodId }),
      120000,
      `${this.displayName} authentication`,
      signal
    );
    this.accountTier = this.extractTier(authRes?._meta) || this.accountTier;
    await this.persistProviderSettings({ authMethodId: methodId, setActiveProvider: true });
    await this.ensureSession("build", signal);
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
        (this.provider === "codex" && methodId === "chat-gpt") ||
        (this.provider === "devin" && methodId === "devin-browser");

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
        : this.provider === "devin"
          ? [(await this.buildSpawnSpec()).command, ["auth", "login"]]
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

  async ensureSession(mode: "build" | "plan" = "build", signal?: AbortSignal): Promise<ActiveSession> {
    await this.connect(signal);
    if (!this.connection) {
      throw new Error("ACP connection not initialized.");
    }

    if (!this.activeSession) {
      this.activeSession = await withTimeout(
        this.connection.agent.buildSession(process.cwd()).start(),
        25000,
        `${this.displayName} session startup`,
        signal
      );
      const resp: any = this.activeSession.newSessionResponse;
      this.hasSessionModelsList = Boolean(resp?.models?.availableModels?.length);
      if (resp?.models?.availableModels) {
        this.availableModels = resp.models.availableModels;
      }
      if (resp?.models?.currentModelId) {
        this.currentModelId = resp.models.currentModelId;
      }
      if (resp?.configOptions) {
        this.configOptions = this.normalizeConfigOptions(resp.configOptions);
      }
      this.syncModelsFromConfigOptions();
      this.accountTier = this.extractTier(resp?._meta) || this.accountTier;
      await this.getAccountInfo();

      const settings = await loadSettings();
      const savedModel = settings[this.provider]?.model;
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

    const modelCfg = this.getModelConfigOption();
    if (!this.hasSessionModelsList && modelCfg) {
      await this.setConfigOption(modelCfg.id, modelId, false);
    } else {
      try {
        await withTimeout(
          this.connection.agent.request("session/set_model", {
            sessionId: this.activeSession.sessionId,
            modelId,
          }),
          15000,
          `${this.displayName} set_model`
        );
      } catch (err) {
        if (modelCfg) {
          await this.setConfigOption(modelCfg.id, modelId, false);
        } else {
          throw err;
        }
      }
    }
    this.currentModelId = modelId;

    if (persist) {
      await this.persistProviderSettings({ model: modelId });
    }
  }

  async setConfigOption(configId: string, value: string, persistModel: boolean = true): Promise<AcpConfigOption[]> {
    if (!this.activeSession) {
      await this.ensureSession();
    }
    if (!this.connection || !this.activeSession) {
      throw new Error("ACP session is not active.");
    }

    const res: any = await withTimeout(
      this.connection.agent.request("session/set_config_option", {
        sessionId: this.activeSession.sessionId,
        configId,
        value,
      }),
      15000,
      `${this.displayName} set_config_option`
    );

    if (res?.configOptions) {
      this.configOptions = this.normalizeConfigOptions(res.configOptions);
    } else {
      this.configOptions = this.configOptions.map((c) =>
        c.id === configId ? { ...c, currentValue: value } : c
      );
    }
    this.syncModelsFromConfigOptions();

    const updated = this.configOptions.find((c) => c.id === configId);
    if (updated && (updated.category === "model" || updated.id === "model")) {
      this.currentModelId = updated.currentValue;
      if (persistModel) {
        await this.persistProviderSettings({ model: updated.currentValue });
      }
    }

    return this.configOptions;
  }

  resetSession(): void {
    this.contextualizedSession = undefined;
    this.lastContextUsage = undefined;
    this.lastTurnUsage = undefined;
    this.totalTurnTokens = 0;
    this.hasSessionModelsList = false;
    this.activeSession?.dispose();
    this.activeSession = null;
  }

  getSessionUsage(): { contextUsage?: AcpContextUsage; lastTurnUsage?: AcpTurnUsage; totalTurnTokens: number } {
    return {
      contextUsage: this.lastContextUsage,
      lastTurnUsage: this.lastTurnUsage,
      totalTurnTokens: this.totalTurnTokens,
    };
  }

  async getUsageReport(signal?: AbortSignal): Promise<AcpUsageReport> {
    const account = await this.getAccountInfo();
    const mod = this.getCurrentModel();
    const report: AcpUsageReport = {
      provider: this.provider,
      account,
      model: mod.name || mod.modelId,
      sessionId: this.currentSessionId,
      contextUsage: this.lastContextUsage,
      lastTurnUsage: this.lastTurnUsage,
      totalTurnTokens: this.totalTurnTokens,
    };

    if (this.provider === "antigravity") {
      const { command } = await this.buildSpawnSpec();
      const res = await runProcessAsync(command, ["usage", "--json"], {
        timeoutMs: 10000,
        signal,
        env: { ...process.env, PAGER: "cat", TERM: "dumb" },
      });

      if (res.aborted) {
        throw new Error("Usage check cancelled by user.");
      }
      if (res.timedOut) {
        report.quotaError = `Timed out running '${command} usage --json'.`;
      } else if (res.error) {
        report.quotaError = `Failed to run '${command} usage': ${res.error.message}`;
      } else if (res.code === 0 && res.stdout.trim()) {
        try {
          const parsed = JSON.parse(res.stdout.trim());
          const { groups, description } = extractQuotaData(parsed);
          if (groups.length > 0) {
            report.quotaGroups = groups;
            report.quotaDescription = description;
          } else if (typeof parsed?.response === "string" && parsed.response.trim()) {
            report.quotaText = parsed.response.trim();
          } else {
            report.quotaText = res.stdout.trim();
          }
        } catch {
          report.quotaText = res.stdout.trim();
        }
      } else {
        const plain = await runProcessAsync(command, ["usage"], {
          timeoutMs: 10000,
          signal,
          env: { ...process.env, PAGER: "cat", TERM: "dumb" },
        });
        if (plain.aborted) {
          throw new Error("Usage check cancelled by user.");
        }
        if (plain.code === 0 && plain.stdout.trim()) {
          report.quotaText = plain.stdout.trim();
        } else {
          const msg = (plain.stderr || plain.stdout || res.stderr || res.stdout).trim();
          report.quotaError = msg || `${command} usage exited with code ${plain.code ?? res.code ?? "unknown"}`;
        }
      }
    } else {
      report.quotaError = `${this.displayName} ACP does not expose a separate CLI quota endpoint; live session/turn token metrics appear above once a prompt runs.`;
    }

    return report;
  }

  private async buildPromptBlocks(userPrompt: string): Promise<ContentBlock[]> {
    const blocks: ContentBlock[] = [{ type: "text", text: userPrompt }];
    const tagged = getTaggedFiles();
    let usedChars = 0;

    for (const filePath of tagged) {
      const rel = path.relative(process.cwd(), filePath);
      try {
        if (isImageFile(filePath)) {
          const img = await readSafeTaggedFile(filePath);
          if (img.kind === "image" && img.mimeType) {
            blocks.push({
              type: "image",
              mimeType: img.mimeType,
              data: img.content,
            });
          }
        } else {
          if (usedChars >= MAX_TOTAL_TAGGED_CHARS) {
            blocks.push({
              type: "text",
              text: `\n[Skipped ${rel}: tagged context budget reached]`,
            });
            continue;
          }
          const res = await readSafeTaggedFile(filePath);
          const remaining = MAX_TOTAL_TAGGED_CHARS - usedChars;
          const content =
            res.content.length > remaining
              ? `${res.content.slice(0, Math.max(0, remaining))}\n... [Truncated due to total tagged context budget] ...`
              : res.content;
          usedChars += content.length;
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
      extraBlocks?: ContentBlock[];
      callbacks?: AgentUiCallbacks;
    } = {}
  ): Promise<AcpPromptResult> {
    const callbacks = options.callbacks;
    const silentConsole = Boolean(options.quiet || callbacks);
    const session = await this.ensureSession(options.mode || "build", options.signal);
    const blocks = await this.buildPromptBlocks(userPrompt);
    if (options.extraBlocks && options.extraBlocks.length > 0) {
      blocks.push(...options.extraBlocks);
    }

    if (this.contextualizedSession !== session && options.resumeContext) {
      blocks.unshift({ type: "text", text: "Prior conversation notes for reference:\n" + options.resumeContext });
    }

    const loopController = new AbortController();
    let disconnectError: Error | null = null;
    const onDisconnect = (err: Error) => {
      disconnectError = err;
      loopController.abort(err);
    };
    this.disconnectListeners.add(onDisconnect);

    const onAbort = () => {
      if (this.connection && this.activeSession) {
        this.connection.agent
          .notify("session/cancel", { sessionId: this.activeSession.sessionId })
          .catch(() => {});
      }
      loopController.abort(new Error("Prompt cancelled by user."));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        this.disconnectListeners.delete(onDisconnect);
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
    let promptError: unknown = null;
    let promptRejected = false;
    let turnCompleted = false;
    // Attach immediately so a fast RPC rejection cannot trigger UnhandledPromiseRejection
    // or strand session.nextUpdate() waiting forever.
    const promptSettled = promptPromise.then(
      (res: any) => {
        turnCompleted = true;
        if (res?.usage && typeof res.usage === "object") {
          this.lastTurnUsage = {
            inputTokens: typeof res.usage.inputTokens === "number" ? res.usage.inputTokens : undefined,
            outputTokens: typeof res.usage.outputTokens === "number" ? res.usage.outputTokens : undefined,
            cachedReadTokens: typeof res.usage.cachedReadTokens === "number" ? res.usage.cachedReadTokens : undefined,
            cachedWriteTokens: typeof res.usage.cachedWriteTokens === "number" ? res.usage.cachedWriteTokens : undefined,
            thoughtTokens: typeof res.usage.thoughtTokens === "number" ? res.usage.thoughtTokens : undefined,
            totalTokens: typeof res.usage.totalTokens === "number" ? res.usage.totalTokens : undefined,
          };
          const total =
            typeof res.usage.totalTokens === "number"
              ? res.usage.totalTokens
              : (Number(res.usage.inputTokens) || 0) + (Number(res.usage.outputTokens) || 0);
          this.totalTurnTokens += total;
        }
      },
      (err) => {
        promptError = err;
        promptRejected = true;
        loopController.abort(err);
      }
    );

    const abortPromise = new Promise<never>((_, reject) => {
      if (loopController.signal.aborted) {
        reject(loopController.signal.reason ?? new Error("Prompt cancelled by user."));
        return;
      }
      loopController.signal.addEventListener(
        "abort",
        () => reject(loopController.signal.reason ?? new Error("Prompt cancelled by user.")),
        { once: true }
      );
    });
    void abortPromise.catch(() => {});

    try {
      while (true) {
        if (options.signal?.aborted) {
          throw new Error("Prompt cancelled by user.");
        }
        if (promptRejected) {
          throw promptError;
        }
        if (disconnectError) {
          throw disconnectError;
        }

        let msg;
        try {
          const nextPromise = session.nextUpdate();
          void nextPromise.catch(() => {});
          msg = await Promise.race([nextPromise, abortPromise]);
        } catch (err) {
          if (options.signal?.aborted) {
            throw new Error("Prompt cancelled by user.");
          }
          if (promptRejected) {
            throw promptError;
          }
          if (disconnectError) {
            throw disconnectError;
          }
          throw err;
        }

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
        } else if (update.sessionUpdate === "usage_update") {
          this.lastContextUsage = {
            used: Number((update as any).used) || 0,
            size: Number((update as any).size) || 0,
            cost: (update as any).cost ?? null,
            updatedAt: new Date().toISOString(),
          };
        } else if ((update as any).sessionUpdate === "config_option_update") {
          const nextOpts = this.normalizeConfigOptions((update as any).configOptions);
          if (nextOpts.length > 0) {
            this.configOptions = nextOpts;
            this.syncModelsFromConfigOptions();
          }
        }
      }

      await promptSettled;
      if (promptRejected) {
        throw promptError;
      }
    } catch (err: any) {
      if (!spinnerStopped && !silentConsole) {
        stopToolProgress();
      }
      if (options.signal?.aborted || err?.message?.includes("cancelled")) {
        if (!turnCompleted) {
          this.resetSession();
        }
        throw new Error("Prompt cancelled by user.");
      }
      if (this.stderrBuffer.trim()) {
        throw new Error(`${err.message}\n${pc.gray(this.stderrBuffer.trim())}`);
      }
      throw err;
    } finally {
      this.disconnectListeners.delete(onDisconnect);
      options.signal?.removeEventListener("abort", onAbort);
    }

    if (!spinnerStopped && !silentConsole) {
      stopToolProgress();
    }

    if (fullText && !silentConsole) {
      const headerColor = getAcpProviderCliColor(this.provider);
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
    this.notifyDisconnect(new Error(`${this.displayName} ACP connection closed.`));
    this.resetSession();
    try {
      this.connection?.close();
    } catch {}
    this.connection = null;
    const child = this.child;
    this.child = null;
    this.initResponse = null;
    if (child && !child.killed && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(killTimer);
          clearTimeout(waitTimer);
          resolve();
        };
        child.once("exit", finish);
        try {
          child.kill("SIGTERM");
        } catch {
          finish();
          return;
        }
        const killTimer = setTimeout(() => {
          try {
            if (child.exitCode === null) child.kill("SIGKILL");
          } catch {}
        }, 250);
        killTimer.unref?.();
        const waitTimer = setTimeout(finish, 400);
        waitTimer.unref?.();
      });
    }
  }
}

export class AntigravityAcpClient extends AcpAgentClient {
  constructor() {
    super("antigravity");
  }
}
