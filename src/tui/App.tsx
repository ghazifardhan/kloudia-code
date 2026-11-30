import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput } from "ink";
import OpenAI from "openai";
import path from "path";
import { AcpAgentClient, type AcpProviderId } from "../acp-client";
import { runAgentLoop } from "../agent";
import { compressContext, estimateTokenCount } from "../compressor";
import {
  addTaggedFile,
  clearTaggedFiles,
  getTaggedFiles,
  listProjectFiles,
  removeTaggedFile,
} from "../context";
import { runCodeReview } from "../review";
import { listSessions, loadSession, saveSession } from "../session";
import { loadSettings, saveSettings, type ProviderType, type Settings } from "../settings";
import { discoverSkills, loadSkillContent, type SkillMeta } from "../skills";
import { resetPermissions, setToolPermissionHandler } from "../tools";
import { Composer, type SlashCommandItem } from "./components/Composer";
import { MessageView, ToolItemRow } from "./components/MessageView";
import { PermissionPrompt } from "./components/PermissionPrompt";
import { SelectModal, type SelectOption } from "./components/SelectModal";
import { Spinner } from "./components/Spinner";
import { StatusBar } from "./components/StatusBar";
import type {
  AgentUiCallbacks,
  PermissionRequestPayload,
  ToolRunItem,
  TranscriptEntry,
} from "./types";

export interface AppProps {
  version: string;
  initialSessionId: string;
  initialHistory: any[];
  initialSettings: Settings;
  cliProvider?: ProviderType;
  cliModel?: string;
  subscribeResize?: (listener: () => void) => () => void;
}

interface ActiveModalState {
  kind: "model" | "provider" | "login" | "sessions";
  title: string;
  subtitle?: string;
  options: SelectOption[];
  searchable?: boolean;
  targetAcpProvider?: AcpProviderId;
}

function isAcpProvider(p: ProviderType): p is AcpProviderId {
  return p === "antigravity" || p === "codex";
}

function getProviderDisplayName(p: ProviderType): string {
  if (p === "antigravity") return "Antigravity";
  if (p === "codex") return "Codex";
  return "OpenAI";
}

function getProviderColor(p: ProviderType): string {
  if (p === "antigravity") return "cyan";
  if (p === "codex") return "green";
  return "magenta";
}

interface PendingPermissionState {
  request: PermissionRequestPayload;
  resolve: (optionId: string) => void;
}

let entryCounter = 0;
function nextId(prefix: string): string {
  entryCounter += 1;
  return `${prefix}-${Date.now()}-${entryCounter}`;
}

export function App({
  version,
  initialSessionId,
  initialHistory,
  initialSettings,
  cliProvider,
  cliModel,
  subscribeResize,
}: AppProps) {
  const { exit } = useApp();
  const [resizeKey, setResizeKey] = useState(0);
  const [terminalWidth, setTerminalWidth] = useState(() => process.stdout.columns || 80);

  useEffect(() => {
    if (!subscribeResize) return;
    return subscribeResize(() => {
      setTerminalWidth(process.stdout.columns || 80);
      setResizeKey((k) => k + 1);
    });
  }, [subscribeResize]);

  const safeWidth = Math.max(40, terminalWidth - 1);

  const initialProvider: ProviderType = cliProvider || initialSettings.provider || "openai";
  const acpClientRef = useRef<AcpAgentClient | null>(
    isAcpProvider(initialProvider) ? new AcpAgentClient(initialProvider) : null
  );
  const permissionHandlerRef = useRef<((req: PermissionRequestPayload) => Promise<string>) | null>(
    null
  );

  const abortControllerRef = useRef<AbortController | null>(null);
  const settingsRef = useRef<Settings>(initialSettings);

  const [provider, setProvider] = useState<ProviderType>(initialProvider);
  const [mode, setMode] = useState<"build" | "plan">("build");
  const [sessionId, setSessionId] = useState(initialSessionId);
  const [history, setHistory] = useState<any[]>(initialHistory);
  const [promptHistory, setPromptHistory] = useState<string[]>(() =>
    initialHistory
      .filter((m) => m?.role === "user" && typeof m?.content === "string")
      .map((m) => m.content)
  );

  const [displayModel, setDisplayModel] = useState<string>(() => {
    if (initialProvider === "antigravity") {
      return cliModel || initialSettings.antigravity?.model || "antigravity (acp)";
    }
    if (initialProvider === "codex") {
      return cliModel || initialSettings.codex?.model || "codex (acp)";
    }
    return cliModel || initialSettings.model || "gpt-4o";
  });

  const getOrCreateAcpClient = useCallback(async (target: AcpProviderId): Promise<AcpAgentClient> => {
    const existing = acpClientRef.current;
    if (existing && existing.provider === target) {
      return existing;
    }
    if (existing) {
      existing.setPermissionHandler(null);
      await existing.close().catch(() => {});
    }
    const next = new AcpAgentClient(target);
    next.setPermissionHandler(permissionHandlerRef.current);
    acpClientRef.current = next;
    return next;
  }, []);
  const [accountEmail, setAccountEmail] = useState<string | undefined>();
  const [accountTier, setAccountTier] = useState<string | undefined>();
  const [taggedCount, setTaggedCount] = useState<number>(() => getTaggedFiles().length);

  const [skills, setSkills] = useState<SkillMeta[]>([]);
  const [projectFiles, setProjectFiles] = useState<string[]>([]);

  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [isBooting, setIsBooting] = useState(true);
  const [isStreaming, setIsStreaming] = useState(false);
  const [liveText, setLiveText] = useState("");
  const [liveThought, setLiveThought] = useState("");
  const [liveStatus, setLiveStatus] = useState("");
  const [liveTools, setLiveTools] = useState<ToolRunItem[]>([]);

  const [pendingPermission, setPendingPermission] =
    useState<PendingPermissionState | null>(null);
  const [activeModal, setActiveModal] = useState<ActiveModalState | null>(null);

  const pushEntry = useCallback((entry: TranscriptEntry) => {
    setTranscript((prev) => [...prev, entry]);
  }, []);

  const pushNotice = useCallback(
    (tone: "info" | "success" | "warn" | "error", text: string) => {
      pushEntry({ id: nextId("notice"), kind: "notice", tone, text });
    },
    [pushEntry]
  );

  // Register unified Ink permission handler for both ACP and local OpenAI tools
  useEffect(() => {
    const handler = (req: PermissionRequestPayload): Promise<string> => {
      return new Promise((resolve) => {
        setPendingPermission({ request: req, resolve });
      });
    };

    permissionHandlerRef.current = handler;
    acpClientRef.current?.setPermissionHandler(handler);
    setToolPermissionHandler(handler);

    return () => {
      permissionHandlerRef.current = null;
      acpClientRef.current?.setPermissionHandler(null);
      setToolPermissionHandler(null);
      acpClientRef.current?.close().catch(() => {});
    };
  }, []);

  // Initial load: skills, project files, and ACP handshake (Antigravity or Codex)
  useEffect(() => {
    let cancelled = false;

    async function boot() {
      const [discoveredSkills, files] = await Promise.all([
        discoverSkills().catch(() => []),
        listProjectFiles().catch(() => []),
      ]);
      if (cancelled) return;
      setSkills(discoveredSkills);
      setProjectFiles(files);

      let resolvedModel = displayModel;
      let resolvedEmail: string | undefined;
      let resolvedTier: string | undefined;
      let bootWarning: string | undefined;

      if (isAcpProvider(provider)) {
        try {
          const client = await getOrCreateAcpClient(provider);
          await client.ensureSession("build");
          if (cliModel) {
            try {
              await client.setModel(cliModel, false);
            } catch {}
          }
          const acc = await client.getAccountInfo();
          const mod = client.getCurrentModel();
          resolvedEmail = acc.email;
          resolvedTier = acc.tier;
          resolvedModel = mod.name || mod.modelId || resolvedModel;
          if (!cancelled) {
            setAccountEmail(resolvedEmail);
            setAccountTier(resolvedTier);
            setDisplayModel(resolvedModel);
          }
        } catch (err: any) {
          bootWarning = `${getProviderDisplayName(provider)} ACP not ready: ${err.message} (run /login)`;
        }
      }

      if (cancelled) return;
      setTranscript([
        {
          id: nextId("banner"),
          kind: "banner",
          version,
          provider,
          model: resolvedModel,
          accountEmail: resolvedEmail,
          accountTier: resolvedTier,
          cwd: process.cwd(),
          sessionId,
          loadedMessages: initialHistory.length,
        },
        ...(bootWarning
          ? [
              {
                id: nextId("notice"),
                kind: "notice" as const,
                tone: "warn" as const,
                text: bootWarning,
              },
            ]
          : []),
      ]);
      setIsBooting(false);
    }

    boot();
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep one persistent active useInput so raw mode stays stable across modal/composer swaps,
  // and handle Esc / Ctrl+C cancellation while streaming.
  useInput((input, key) => {
    if (!isStreaming || pendingPermission) return;
    if (key.escape || (key.ctrl && input === "c")) {
      abortControllerRef.current?.abort();
    }
  });

  const commands = useMemo<SlashCommandItem[]>(() => {
    return [
      { value: "/model", description: "Select or switch active model" },
      { value: "/provider", description: "Switch provider (antigravity | codex | openai)" },
      { value: "/login", description: "Authenticate with Antigravity or Codex via ACP" },
      { value: "/plan", description: "Switch to Read-Only PLAN mode" },
      { value: "/build", description: "Switch to full BUILD mode" },
      { value: "/new", description: "Start a fresh conversation session" },
      { value: "/sessions", description: "Browse and resume saved sessions" },
      { value: "/tag", description: "Tag a file into context (/tag <path>)" },
      { value: "/untag", description: "Remove a tagged file (/untag <path>)" },
      { value: "/context", description: "Show context stats or /context clear" },
      { value: "/compact", description: "Compress conversation history" },
      { value: "/review", description: "Run AI code review on git diff" },
      { value: "/reset-permissions", description: "Reset session tool permissions" },
      { value: "/clear", description: "Clear screen and show banner" },
      { value: "/help", description: "List available commands" },
      { value: "/quit", description: "Exit Kloudia Code" },
      ...skills.map((s) => ({
        value: `/${s.name}`,
        description: s.description.slice(0, 50),
      })),
    ];
  }, [skills]);

  const handleExit = useCallback(async () => {
    await acpClientRef.current?.close().catch(() => {});
    exit();
  }, [exit]);

  const syncAcpInfo = useCallback(
    async (target: AcpProviderId) => {
      const client = await getOrCreateAcpClient(target);
      await client.ensureSession(mode);
      const acc = await client.getAccountInfo();
      const mod = client.getCurrentModel();
      setAccountEmail(acc.email);
      setAccountTier(acc.tier);
      setDisplayModel(mod.name || mod.modelId || `${target} (acp)`);
      return { acc, mod, client };
    },
    [getOrCreateAcpClient, mode]
  );

  const runPrompt = useCallback(
    async (promptText: string) => {
      pushEntry({ id: nextId("user"), kind: "user", text: promptText });
      setPromptHistory((prev) => [...prev, promptText]);

      const controller = new AbortController();
      abortControllerRef.current = controller;

      setIsStreaming(true);
      setLiveText("");
      setLiveThought("");
      setLiveStatus("");
      setLiveTools([]);

      let accText = "";
      let accTools: ToolRunItem[] = [];
      let accThought = "";

      const callbacks: AgentUiCallbacks = {
        onChunk: (delta) => {
          accText += delta;
          setLiveText(accText);
        },
        onThought: (delta) => {
          accThought += delta;
          const lastLine =
            accThought
              .split("\n")
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(-1)[0] || "";
          setLiveThought(lastLine.slice(0, 100));
        },
        onStatus: (msg) => {
          setLiveStatus(msg);
        },
        onToolStart: (toolCallId, title, detail) => {
          const item: ToolRunItem = {
            id: toolCallId,
            title,
            detail,
            status: "running",
            startedAt: Date.now(),
          };
          accTools = [...accTools, item];
          setLiveTools(accTools);
        },
        onToolUpdate: (toolCallId, status, title, detail) => {
          const idx = accTools.findIndex((t) => t.id === toolCallId);
          if (idx >= 0) {
            const existing = accTools[idx]!;
            accTools = accTools.map((t, i) =>
              i === idx
                ? {
                    ...existing,
                    status,
                    title: title || existing.title,
                    detail: detail ?? existing.detail,
                    endedAt: status === "running" ? existing.endedAt : Date.now(),
                  }
                : t
            );
          } else {
            accTools = [
              ...accTools,
              {
                id: toolCallId,
                title: title || "tool",
                detail,
                status,
                startedAt: Date.now(),
                endedAt: status === "running" ? undefined : Date.now(),
              },
            ];
          }
          setLiveTools(accTools);
        },
      };

      try {
        if (isAcpProvider(provider)) {
          const client = await getOrCreateAcpClient(provider);
          const { response } = await client.sendPrompt(promptText, {
            signal: controller.signal,
            mode,
            callbacks,
          });
          const finalContent = response || accText;
          const nextHist = [
            ...history,
            { role: "user", content: promptText },
            { role: "assistant", content: finalContent },
          ];
          setHistory(nextHist);
          await saveSession(sessionId, nextHist);

          pushEntry({
            id: nextId("assistant"),
            kind: "assistant",
            provider,
            model: client.getCurrentModel().name || displayModel,
            text: finalContent,
            tools: accTools,
          });
        } else {
          const { response, updatedHistory } = await runAgentLoop(
            promptText,
            history,
            false,
            controller.signal,
            mode,
            sessionId,
            callbacks
          );
          setHistory(updatedHistory);
          pushEntry({
            id: nextId("assistant"),
            kind: "assistant",
            provider: "openai",
            model: settingsRef.current.model || "gpt-4o",
            text: response || accText,
            tools: accTools,
          });
        }
      } catch (err: any) {
        if (controller.signal.aborted || err?.message?.includes("cancelled")) {
          if (accText.trim() || accTools.length > 0) {
            pushEntry({
              id: nextId("assistant"),
              kind: "assistant",
              provider,
              model: displayModel,
              text: accText,
              tools: accTools,
            });
          }
          pushNotice("warn", "Prompt cancelled.");
        } else {
          pushNotice("error", err?.message || String(err));
        }
        const reloaded = await loadSession(sessionId);
        setHistory(reloaded);
      } finally {
        abortControllerRef.current = null;
        setIsStreaming(false);
        setLiveText("");
        setLiveThought("");
        setLiveStatus("");
        setLiveTools([]);
      }
    },
    [displayModel, getOrCreateAcpClient, history, mode, provider, pushEntry, pushNotice, sessionId]
  );

  const handleModalSelect = useCallback(
    async (value: string) => {
      const modal = activeModal;
      setActiveModal(null);
      if (!modal) return;

      if (modal.kind === "model") {
        const target = modal.targetAcpProvider || (isAcpProvider(provider) ? provider : "antigravity");
        try {
          const client = await getOrCreateAcpClient(target);
          await client.setModel(value, true);
          const updated = client.getCurrentModel();
          const name = updated.name || value;
          setDisplayModel(name);
          pushNotice("success", `${getProviderDisplayName(target)} model switched to ${name} (${value})`);
        } catch (err: any) {
          pushNotice("error", `Failed to switch model: ${err.message}`);
        }
        return;
      }

      if (modal.kind === "provider") {
        const nextProvider = value as ProviderType;
        if (!isAcpProvider(nextProvider)) {
          await acpClientRef.current?.close();
          acpClientRef.current = null;
          setDisplayModel(settingsRef.current.model || "gpt-4o");
          setAccountEmail(undefined);
          setAccountTier(undefined);
        } else {
          setAccountEmail(undefined);
          setAccountTier(undefined);
          setDisplayModel(
            nextProvider === "codex"
              ? settingsRef.current.codex?.model || "codex (acp)"
              : settingsRef.current.antigravity?.model || "antigravity (acp)"
          );
        }
        setProvider(nextProvider);
        await saveSettings({ provider: nextProvider });
        if (isAcpProvider(nextProvider)) {
          setIsStreaming(true);
          setLiveStatus(`Connecting to ${getProviderDisplayName(nextProvider)} ACP...`);
          try {
            const { acc, mod } = await syncAcpInfo(nextProvider);
            const info = [acc.email, acc.tier, mod.name || mod.modelId]
              .filter(Boolean)
              .join(" · ");
            pushNotice("success", `Switched to ${getProviderDisplayName(nextProvider)} (${info})`);
          } catch (err: any) {
            pushNotice(
              "warn",
              `Switched to ${getProviderDisplayName(nextProvider)}, but not connected: ${err.message}`
            );
          } finally {
            setIsStreaming(false);
            setLiveStatus("");
          }
        } else {
          pushNotice("success", `Switched to OpenAI (${settingsRef.current.model || "gpt-4o"})`);
        }
        return;
      }

      if (modal.kind === "login") {
        const target = modal.targetAcpProvider || (isAcpProvider(provider) ? provider : "antigravity");
        setIsStreaming(true);
        setLiveStatus(`Authenticating with ${getProviderDisplayName(target)} (${value})...`);
        try {
          const client = await getOrCreateAcpClient(target);
          const acc = await client.authenticateWithMethod(value);
          const mod = client.getCurrentModel();
          setProvider(target);
          setAccountEmail(acc.email);
          setAccountTier(acc.tier);
          setDisplayModel(mod.name || mod.modelId || `${target} (acp)`);
          const summary = [acc.email, acc.tier, mod.name || mod.modelId]
            .filter(Boolean)
            .join(" · ");
          pushNotice("success", `Logged in to ${getProviderDisplayName(target)} (${summary})`);
        } catch (err: any) {
          pushNotice(
            "error",
            `ACP login failed: ${err.message}. For browser OAuth, run 'kloudia login ${target}' from terminal.`
          );
        } finally {
          setIsStreaming(false);
          setLiveStatus("");
        }
        return;
      }

      if (modal.kind === "sessions") {
        const loaded = await loadSession(value);
        setSessionId(value);
        setHistory(loaded);
        acpClientRef.current?.resetSession();
        pushNotice("success", `Resumed session ${value} (${loaded.length} messages)`);
      }
    },
    [activeModal, getOrCreateAcpClient, provider, pushNotice, syncAcpInfo]
  );

  const handleSubmit = useCallback(
    async (rawInput: string) => {
      const trimmed = rawInput.trim();
      if (!trimmed) return;

      // Auto-tag @file mentions
      const atMentions = trimmed.match(/@([^\s]+)/g);
      if (atMentions) {
        const taggedNames: string[] = [];
        for (const m of atMentions) {
          const filePath = m.slice(1);
          const resolved = addTaggedFile(filePath);
          taggedNames.push(path.relative(process.cwd(), resolved));
        }
        setTaggedCount(getTaggedFiles().length);
        if (taggedNames.length > 0) {
          pushNotice("info", `Tagged: ${taggedNames.join(", ")}`);
        }
      }

      if (trimmed === "/quit" || trimmed === "exit" || trimmed === "quit") {
        await handleExit();
        return;
      }

      if (trimmed === "/clear") {
        process.stdout.write("\x1B[2J\x1B[3J\x1B[H");
        setTranscript([
          {
            id: nextId("banner"),
            kind: "banner",
            version,
            provider,
            model: displayModel,
            accountEmail,
            accountTier,
            cwd: process.cwd(),
            sessionId,
            loadedMessages: history.length,
          },
        ]);
        return;
      }

      if (trimmed === "/help") {
        const text = commands.map((c) => `${c.value.padEnd(20)} ${c.description}`).join("\n");
        pushNotice("info", `Available commands:\n${text}`);
        return;
      }

      if (trimmed === "/new") {
        const freshId = `session-${Date.now()}`;
        setSessionId(freshId);
        setHistory([]);
        acpClientRef.current?.resetSession();
        pushNotice("success", `Started new session: ${freshId}`);
        return;
      }

      if (trimmed === "/plan") {
        setMode("plan");
        pushNotice("warn", "Switched to PLAN mode (read-only architectural planning).");
        return;
      }

      if (trimmed === "/build") {
        setMode("build");
        pushNotice("success", "Switched to BUILD mode (full tool access unlocked).");
        return;
      }

      if (trimmed === "/reset-permissions") {
        resetPermissions();
        acpClientRef.current?.resetPermissions();
        pushNotice("success", "Tool execution permissions cleared for this session.");
        return;
      }

      if (trimmed.startsWith("/tag")) {
        const target = trimmed.replace(/^\/tag\s*/, "").trim();
        if (!target) {
          pushNotice("warn", "Usage: /tag <filepath>");
        } else {
          const added = addTaggedFile(target);
          setTaggedCount(getTaggedFiles().length);
          pushNotice("success", `Tagged file: ${path.relative(process.cwd(), added)}`);
        }
        return;
      }

      if (trimmed.startsWith("/untag")) {
        const target = trimmed.replace(/^\/untag\s*/, "").trim();
        if (!target) {
          pushNotice("warn", "Usage: /untag <filepath>");
        } else {
          const removed = removeTaggedFile(target);
          setTaggedCount(getTaggedFiles().length);
          pushNotice(
            removed ? "success" : "warn",
            removed ? `Untagged: ${target}` : `Not tagged: ${target}`
          );
        }
        return;
      }

      if (trimmed.startsWith("/context")) {
        const sub = trimmed.replace(/^\/context\s*/, "").trim();
        if (sub === "clear") {
          clearTaggedFiles();
          setTaggedCount(0);
          pushNotice("success", "Cleared all tagged files.");
        } else {
          const tagged = getTaggedFiles().map((f) => path.relative(process.cwd(), f));
          const estTokens = estimateTokenCount(history);
          pushNotice(
            "info",
            `Messages: ${history.length} · Est. Tokens: ${estTokens.toLocaleString()} · Tagged: ${
              tagged.length > 0 ? tagged.join(", ") : "None"
            }`
          );
        }
        return;
      }

      if (trimmed === "/compact" || trimmed === "/compress") {
        setIsStreaming(true);
        setLiveStatus("Compressing context...");
        try {
          const freshSettings = await loadSettings();
          const client = new OpenAI({
            apiKey: freshSettings.apiKey || "dummy",
            baseURL: freshSettings.baseUrl,
            timeout: 60000,
            maxRetries: 2,
          });
          const comp = await compressContext(history, client, freshSettings.model || "gpt-4o", {
            force: true,
          });
          if (comp.isCompressed) {
            setHistory(comp.compressedHistory);
            await saveSession(sessionId, comp.compressedHistory);
            const pct = Math.round((1 - comp.tokenAfter / comp.tokenBefore) * 100);
            pushNotice(
              "success",
              `Compressed context: ${comp.tokenBefore.toLocaleString()} -> ${comp.tokenAfter.toLocaleString()} tokens (${pct}% reduction)`
            );
          } else {
            pushNotice(
              "info",
              `History is already compact (${comp.tokenBefore.toLocaleString()} tokens).`
            );
          }
        } catch (err: any) {
          pushNotice("error", `Failed to compress context: ${err.message}`);
        } finally {
          setIsStreaming(false);
          setLiveStatus("");
        }
        return;
      }

      if (trimmed === "/sessions") {
        const sessions = await listSessions();
        if (sessions.length === 0) {
          pushNotice("info", "No saved sessions yet.");
          return;
        }
        setActiveModal({
          kind: "sessions",
          title: "Saved Sessions",
          subtitle: "Select a session to resume",
          options: sessions.map((s) => ({
            value: s.id,
            label: s.id,
            description: `${s.messages?.length || 0} msgs · ${s.updatedAt}`,
            isCurrent: s.id === sessionId,
          })),
        });
        return;
      }

      if (trimmed === "/provider" || trimmed.startsWith("/provider ")) {
        const arg = trimmed.replace(/^\/provider\s*/, "").trim();
        if (arg === "openai" || arg === "antigravity" || arg === "codex") {
          setActiveModal(null);
          if (!isAcpProvider(arg)) {
            await acpClientRef.current?.close();
            acpClientRef.current = null;
            setDisplayModel(settingsRef.current.model || "gpt-4o");
            setAccountEmail(undefined);
            setAccountTier(undefined);
          } else {
            setAccountEmail(undefined);
            setAccountTier(undefined);
            setDisplayModel(
              arg === "codex"
                ? settingsRef.current.codex?.model || "codex (acp)"
                : settingsRef.current.antigravity?.model || "antigravity (acp)"
            );
          }
          setProvider(arg);
          await saveSettings({ provider: arg });
          if (isAcpProvider(arg)) {
            setIsStreaming(true);
            setLiveStatus(`Connecting to ${getProviderDisplayName(arg)} ACP...`);
            try {
              const { acc, mod } = await syncAcpInfo(arg);
              pushNotice(
                "success",
                `Switched to ${getProviderDisplayName(arg)} (${[acc.email, acc.tier, mod.name || mod.modelId]
                  .filter(Boolean)
                  .join(" · ")})`
              );
            } catch (err: any) {
              pushNotice("warn", `Switched to ${getProviderDisplayName(arg)}: ${err.message}`);
            } finally {
              setIsStreaming(false);
              setLiveStatus("");
            }
          } else {
            pushNotice("success", `Switched to OpenAI (${settingsRef.current.model || "gpt-4o"})`);
          }
          return;
        }
        setActiveModal({
          kind: "provider",
          title: "Select Backend Provider",
          searchable: false,
          options: [
            {
              value: "antigravity",
              label: "Antigravity (ACP)",
              description: "Connect via agy acp",
              isCurrent: provider === "antigravity",
            },
            {
              value: "codex",
              label: "Codex (ACP)",
              description: "Connect via @agentclientprotocol/codex-acp",
              isCurrent: provider === "codex",
            },
            {
              value: "openai",
              label: "OpenAI API",
              description: settingsRef.current.baseUrl || "https://api.openai.com/v1",
              isCurrent: provider === "openai",
            },
          ],
        });
        return;
      }

      if (trimmed === "/login" || trimmed.startsWith("/login ")) {
        const parts = trimmed
          .replace(/^\/login\s*/, "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        let targetProvider: AcpProviderId = isAcpProvider(provider) ? provider : "antigravity";
        let methodArg: string | undefined;

        if (parts[0] === "codex" || parts[0] === "antigravity") {
          targetProvider = parts[0];
          methodArg = parts[1];
        } else {
          methodArg = parts[0];
        }

        const label = getProviderDisplayName(targetProvider);
        setIsStreaming(true);
        setLiveStatus(`Connecting to ${label} ACP...`);
        try {
          const client = await getOrCreateAcpClient(targetProvider);
          const init = await client.connect();
          const methods = init.authMethods || [];
          setIsStreaming(false);
          setLiveStatus("");

          if (methodArg) {
            setIsStreaming(true);
            setLiveStatus(`Authenticating with ${label} (${methodArg})...`);
            try {
              const acc = await client.authenticateWithMethod(methodArg);
              const mod = client.getCurrentModel();
              setProvider(targetProvider);
              setAccountEmail(acc.email);
              setAccountTier(acc.tier);
              setDisplayModel(mod.name || mod.modelId || `${targetProvider} (acp)`);
              pushNotice(
                "success",
                `Logged in to ${label} (${[acc.email, acc.tier, mod.name || mod.modelId]
                  .filter(Boolean)
                  .join(" · ")})`
              );
            } finally {
              setIsStreaming(false);
              setLiveStatus("");
            }
            return;
          }
          if (methods.length === 0) {
            setProvider(targetProvider);
            await saveSettings({ provider: targetProvider });
            await syncAcpInfo(targetProvider);
            pushNotice("success", `${label} ACP ready (no extra auth required).`);
            return;
          }
          setActiveModal({
            kind: "login",
            title: `${label} ACP Login`,
            subtitle: "Choose an authentication method",
            searchable: false,
            targetAcpProvider: targetProvider,
            options: methods.map((m) => ({
              value: m.id,
              label: m.name,
              description: m.description || m.id,
            })),
          });
        } catch (err: any) {
          setIsStreaming(false);
          setLiveStatus("");
          pushNotice("error", `Failed to connect to ${label} ACP: ${err.message}`);
        }
        return;
      }

      if (trimmed === "/model" || trimmed.startsWith("/model ")) {
        const arg = trimmed.replace(/^\/model\s*/, "").trim();
        if (isAcpProvider(provider)) {
          const label = getProviderDisplayName(provider);
          try {
            const client = await getOrCreateAcpClient(provider);
            await client.ensureSession(mode);
            const available = client.getAvailableModels();
            const current = client.getCurrentModel();
            if (arg) {
              await client.setModel(arg, true);
              const updated = client.getCurrentModel();
              setDisplayModel(updated.name || arg);
              pushNotice("success", `${label} model switched to ${updated.name || arg} (${arg})`);
              return;
            }
            if (available.length === 0) {
              pushNotice("warn", `No selectable models returned by ${label} ACP.`);
              return;
            }
            setActiveModal({
              kind: "model",
              title: `Select ${label} Model`,
              subtitle: `Current: ${current.name || current.modelId || "default"}`,
              searchable: true,
              targetAcpProvider: provider,
              options: available.map((m) => ({
                value: m.modelId,
                label: m.name,
                description: m.modelId,
                isCurrent: m.modelId === current.modelId,
              })),
            });
          } catch (err: any) {
            pushNotice("error", `Failed to load ${label} models: ${err.message}`);
          }
          return;
        }

        if (!arg) {
          pushNotice(
            "info",
            `Current OpenAI model: ${settingsRef.current.model || "gpt-4o"}. Use /model <model-id> to change it.`
          );
          return;
        }
        settingsRef.current = { ...settingsRef.current, model: arg };
        setDisplayModel(arg);
        await saveSettings({ model: arg });
        pushNotice("success", `OpenAI model switched to ${arg}`);
        return;
      }

      if (trimmed.startsWith("/review")) {
        const target = trimmed.replace(/^\/review\s*/, "").trim();
        setIsStreaming(true);
        setLiveStatus("Running AI code review...");
        try {
          const report = await runCodeReview(target || undefined);
          pushEntry({
            id: nextId("assistant"),
            kind: "assistant",
            provider,
            model: displayModel,
            text: report,
            tools: [],
          });
        } catch (err: any) {
          pushNotice("error", `Code review failed: ${err.message}`);
        } finally {
          setIsStreaming(false);
          setLiveStatus("");
        }
        return;
      }

      // Check skill slash commands
      let promptToRun = trimmed;
      if (trimmed.startsWith("/")) {
        const skillName = trimmed.slice(1).split(/\s+/)[0] || "";
        const skillContent = await loadSkillContent(skillName);
        if (skillContent) {
          promptToRun = `Execute skill '${skillName}':\n${skillContent}`;
        } else {
          pushNotice("error", `Unknown command or skill: ${trimmed}. Type /help to list commands.`);
          return;
        }
      }

      await runPrompt(promptToRun);
    },
    [
      accountEmail,
      accountTier,
      commands,
      displayModel,
      getOrCreateAcpClient,
      handleExit,
      history,
      mode,
      provider,
      pushEntry,
      pushNotice,
      runPrompt,
      sessionId,
      syncAcpInfo,
      version,
    ]
  );

  const activeColor = getProviderColor(provider);
  const activeHeader =
    provider === "antigravity"
      ? "✦ Antigravity"
      : provider === "codex"
        ? "✦ Codex"
        : "✦ Kloudia";

  return (
    <Box flexDirection="column" width={safeWidth}>
      <Static key={resizeKey} items={transcript}>
        {(entry) => <MessageView key={entry.id} entry={entry} />}
      </Static>

      {isBooting && (
        <Box gap={1} paddingX={1} marginBottom={1}>
          <Spinner color={activeColor} />
          <Text dimColor>
            Connecting to {isAcpProvider(provider) ? `${getProviderDisplayName(provider)} ACP` : "Kloudia"}...
          </Text>
        </Box>
      )}

      {isStreaming && (
        <Box flexDirection="column" marginBottom={1}>
          {liveTools.length > 0 && (
            <Box flexDirection="column" marginBottom={liveText ? 1 : 0}>
              {liveTools.map((tool) => (
                <ToolItemRow key={tool.id} tool={tool} />
              ))}
            </Box>
          )}

          {liveText ? (
            <Box flexDirection="column">
              <Box gap={1}>
                <Text bold color={activeColor}>
                  {activeHeader}
                </Text>
                <Spinner color={activeColor} />
              </Box>
              <Text>{liveText}</Text>
            </Box>
          ) : (
            <Box gap={1} paddingX={1}>
              <Spinner color={activeColor} />
              <Text dimColor>
                {liveStatus || liveThought || "Thinking..."}
              </Text>
            </Box>
          )}
        </Box>
      )}

      {pendingPermission ? (
        <PermissionPrompt
          request={pendingPermission.request}
          onResolve={(optionId) => {
            const resolver = pendingPermission.resolve;
            setPendingPermission(null);
            resolver(optionId);
          }}
        />
      ) : activeModal ? (
        <SelectModal
          title={activeModal.title}
          subtitle={activeModal.subtitle}
          options={activeModal.options}
          searchable={activeModal.searchable}
          onSelect={handleModalSelect}
          onCancel={() => setActiveModal(null)}
        />
      ) : (
        <Composer
          commands={commands}
          projectFiles={projectFiles}
          history={promptHistory}
          disabled={isStreaming || isBooting}
          onSubmit={handleSubmit}
          onExit={handleExit}
        />
      )}

      <StatusBar
        mode={mode}
        provider={provider}
        model={displayModel}
        accountEmail={accountEmail}
        accountTier={accountTier}
        taggedCount={taggedCount}
        isStreaming={isStreaming}
      />
    </Box>
  );
}
