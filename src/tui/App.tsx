import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput } from "ink";
import OpenAI from "openai";
import path from "path";
import { AcpAgentClient, getAcpProviderDisplayName, type AcpProviderId } from "../acp-client";
import { runCliTurn } from "../turn";
import { compressContext, estimateTokenCount } from "../compressor";
import {
  addTaggedFile,
  clearTaggedFiles,
  getTaggedFiles,
  listProjectFiles,
  removeTaggedFile,
  setTaggedFiles,
  tryAddTaggedFile,
} from "../context";
import { runCodeReview } from "../review";
import { createSessionId, listSessions, loadSession, loadSessionRecord, saveSession } from "../session";
import { loadSettings, saveSettings, type ProviderType, type Settings } from "../settings";
import { discoverSkills, loadSkillContent, type SkillMeta } from "../skills";
import { resetPermissions, setToolPermissionHandler } from "../tools";
import { Composer, type SlashCommandItem } from "./components/Composer";
import { ContextModal } from "./components/ContextModal";
import { MessageView, ToolItemRow } from "./components/MessageView";
import { PermissionPrompt } from "./components/PermissionPrompt";
import { SelectModal, type SelectOption } from "./components/SelectModal";
import { Spinner } from "./components/Spinner";
import { ElapsedTimer } from "./components/ElapsedTimer";
import { ThinkingShimmer } from "./components/ThinkingShimmer";
import { StatusBar } from "./components/StatusBar";
import {
  copyToClipboard,
  extractCodeBlocks,
  getGitDiffOutput,
  getGitModifiedFiles,
} from "./actions";
import { parseUnifiedDiff } from "./diff";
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
  initialMode?: "build" | "plan";
  initialSettings: Settings;
  cliProvider?: ProviderType;
  cliModel?: string;
  subscribeResize?: (listener: () => void) => () => void;
}

interface ActiveModalState {
  kind:
    | "model"
    | "provider"
    | "login"
    | "sessions"
    | "palette"
    | "effort"
    | "config"
    | "config_value"
    | "copy";
  title: string;
  subtitle?: string;
  options: SelectOption[];
  searchable?: boolean;
  targetAcpProvider?: AcpProviderId;
  configId?: string;
}

function isAcpProvider(p: ProviderType): p is AcpProviderId {
  return p === "antigravity" || p === "codex" || p === "devin";
}

function getProviderDisplayName(p: ProviderType): string {
  return isAcpProvider(p) ? getAcpProviderDisplayName(p) : "OpenAI";
}

function getProviderColor(p: ProviderType): string {
  if (p === "antigravity") return "cyan";
  if (p === "codex") return "green";
  if (p === "devin") return "blue";
  return "magenta";
}

function getDefaultModelLabel(p: ProviderType, settings: Settings, override?: string): string {
  if (isAcpProvider(p)) {
    return override || settings[p]?.model || `${p} (acp)`;
  }
  return override || settings.model || "gpt-4o";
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
  initialMode,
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
  const [mode, setMode] = useState<"build" | "plan">(initialMode || "build");
  const [sessionId, setSessionId] = useState(initialSessionId);
  const [history, setHistory] = useState<any[]>(initialHistory);
  const [promptHistory, setPromptHistory] = useState<string[]>(() =>
    initialHistory
      .filter((m) => m?.role === "user" && typeof m?.content === "string")
      .map((m) => m.content)
  );

  const [displayModel, setDisplayModel] = useState<string>(() =>
    getDefaultModelLabel(initialProvider, initialSettings, cliModel)
  );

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
  const [effort, setEffort] = useState<string | undefined>();
  const [taggedCount, setTaggedCount] = useState<number>(() => getTaggedFiles().length);
  const [contextModalOpen, setContextModalOpen] = useState(false);
  const [contextTaggedFiles, setContextTaggedFiles] = useState<string[]>([]);
  const [contextGitModified, setContextGitModified] = useState<string[]>([]);
  const copyCandidatesRef = useRef<Map<string, string>>(new Map());

  const [skills, setSkills] = useState<SkillMeta[]>([]);
  const [projectFiles, setProjectFiles] = useState<string[]>([]);

  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [queuedPrompts, setQueuedPrompts] = useState<string[]>([]);
  const [expandedDetails, setExpandedDetails] = useState(false);
  const [isBooting, setIsBooting] = useState(true);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamStartedAt, setStreamStartedAt] = useState<number | null>(null);
  const [liveText, setLiveText] = useState("");
  const [liveThought, setLiveThought] = useState("");
  const [liveStatus, setLiveStatus] = useState("");
  const [liveTools, setLiveTools] = useState<ToolRunItem[]>([]);

  const handleSubmitRef = useRef<(raw: string) => Promise<void>>(async () => {});

  const [pendingPermission, setPendingPermission] =
    useState<PendingPermissionState | null>(null);
  const pendingPermissionRef = useRef<PendingPermissionState | null>(null);
  const permissionQueueRef = useRef<PendingPermissionState[]>([]);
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

  const denyOptionFor = (req: PermissionRequestPayload): string => {
    const reject =
      req.options.find((o) => o.kind === "reject_once" || o.kind === "reject_always") ||
      req.options[req.options.length - 1];
    return reject?.optionId || "no";
  };

  const resolveActivePermission = useCallback((optionId: string) => {
    const current = pendingPermissionRef.current;
    const next = permissionQueueRef.current.shift() ?? null;
    pendingPermissionRef.current = next;
    setPendingPermission(next);
    current?.resolve(optionId);
  }, []);

  const clearAllPendingPermissions = useCallback(() => {
    const current = pendingPermissionRef.current;
    const queued = permissionQueueRef.current.splice(0);
    pendingPermissionRef.current = null;
    setPendingPermission(null);
    if (current) {
      current.resolve(denyOptionFor(current.request));
    }
    for (const item of queued) {
      item.resolve(denyOptionFor(item.request));
    }
  }, []);

  // Register unified Ink permission handler for both ACP and local OpenAI tools
  useEffect(() => {
    const handler = (req: PermissionRequestPayload): Promise<string> => {
      return new Promise((resolve) => {
        const entry: PendingPermissionState = { request: req, resolve };
        if (!pendingPermissionRef.current) {
          pendingPermissionRef.current = entry;
          setPendingPermission(entry);
        } else {
          permissionQueueRef.current.push(entry);
        }
      });
    };

    permissionHandlerRef.current = handler;
    acpClientRef.current?.setPermissionHandler(handler);
    setToolPermissionHandler(handler);

    return () => {
      permissionHandlerRef.current = null;
      acpClientRef.current?.setPermissionHandler(null);
      setToolPermissionHandler(null);
      clearAllPendingPermissions();
      acpClientRef.current?.close().catch(() => {});
    };
  }, [clearAllPendingPermissions]);

  // Initial load: skills, project files, and ACP handshake (Antigravity or Codex)
  useEffect(() => {
    let cancelled = false;
    const bootController = new AbortController();

    void discoverSkills().then(items => { if (!cancelled) setSkills(items); }).catch(() => {});
    void listProjectFiles().then(files => { if (!cancelled) setProjectFiles(files); }).catch(() => {});

    async function boot() {
      let resolvedModel = displayModel;
      let resolvedEmail: string | undefined;
      let resolvedTier: string | undefined;
      let bootWarning: string | undefined;

      if (isAcpProvider(provider)) {
        try {
          const client = await getOrCreateAcpClient(provider);
          await client.ensureSession("build", bootController.signal);
          if (cliModel) {
            try {
              await client.setModel(cliModel, false);
            } catch {}
          }
          const acc = await client.getAccountInfo();
          const mod = client.getCurrentModel();
          const curEffort = client.getCurrentEffort();
          resolvedEmail = acc.email;
          resolvedTier = acc.tier;
          resolvedModel = mod.name || mod.modelId || resolvedModel;
          if (!cancelled) {
            setAccountEmail(resolvedEmail);
            setAccountTier(resolvedTier);
            setDisplayModel(resolvedModel);
            setEffort(curEffort);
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
      bootController.abort();
    };
  }, []);

  // Keep one persistent active useInput so raw mode stays stable across modal/composer swaps.
  useInput(() => {});

  const toggleMode = useCallback(() => {
    setMode((prev) => {
      const next = prev === "build" ? "plan" : "build";
      pushNotice(
        next === "plan" ? "warn" : "success",
        next === "plan"
          ? "Switched to PLAN mode (read-only architectural planning)."
          : "Switched to BUILD mode (full tool access unlocked)."
      );
      return next;
    });
  }, [pushNotice]);

  const toggleDetails = useCallback(() => {
    setExpandedDetails((prev) => !prev);
    if (process.stdout.isTTY) {
      process.stdout.write("\x1B[2J\x1B[3J\x1B[H");
    }
    setResizeKey((k) => k + 1);
  }, []);

  const handleCancelStream = useCallback(() => {
    setQueuedPrompts([]);
    clearAllPendingPermissions();
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    } else {
      setIsStreaming(false);
      setStreamStartedAt(null);
      setLiveStatus("");
    }
  }, [clearAllPendingPermissions]);

  const handleEscape = useCallback(() => {
    if (queuedPrompts.length > 0) {
      setQueuedPrompts([]);
      return;
    }
    if (isStreaming && !pendingPermission) {
      abortControllerRef.current?.abort();
    }
  }, [isStreaming, pendingPermission, queuedPrompts.length]);

  const enqueuePrompt = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    setQueuedPrompts((prev) => [...prev, trimmed]);
  }, []);

  const commands = useMemo<SlashCommandItem[]>(() => {
    return [
      { value: "/model", description: "Select or switch active model" },
      { value: "/effort", description: "Set reasoning/thinking effort (ACP)" },
      { value: "/config", description: "Configure ACP session options (effort, fast-mode, mode)" },
      { value: "/provider", description: "Switch provider (antigravity | codex | devin | openai)" },
      { value: "/login", description: "Authenticate with Antigravity, Codex, or Devin via ACP" },
      { value: "/usage", description: "Check ACP account quota & session token usage" },
      { value: "/plan", description: "Switch to Read-Only PLAN mode (Shift+Tab)" },
      { value: "/build", description: "Switch to full BUILD mode (Shift+Tab)" },
      { value: "/context", description: "Interactive context manager & token meter" },
      { value: "/copy", description: "Copy last response or code block to clipboard" },
      { value: "/diff", description: "Show colorized git diff in transcript" },
      { value: "/new", description: "Start a fresh conversation session" },
      { value: "/sessions", description: "Browse and resume saved sessions" },
      { value: "/tag", description: "Tag a file into context (/tag <path>)" },
      { value: "/untag", description: "Remove a tagged file (/untag <path>)" },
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

  const openCommandPalette = useCallback(() => {
    setActiveModal({
      kind: "palette",
      title: "Command Palette",
      subtitle: "Search commands, shortcuts, or skills",
      searchable: true,
      options: [
        {
          value: "__toggle_mode",
          label: `Switch to ${mode === "build" ? "PLAN" : "BUILD"} mode`,
          description: "Shift+Tab",
        },
        {
          value: "__toggle_details",
          label: `${expandedDetails ? "Collapse" : "Expand"} tool outputs & thinking`,
          description: "Ctrl+O",
        },
        ...commands.map((c) => ({
          value: c.value,
          label: c.value,
          description: c.description,
        })),
      ],
    });
  }, [commands, expandedDetails, mode]);

  const handleExit = useCallback(async () => {
    clearAllPendingPermissions();
    abortControllerRef.current?.abort();
    const closePromise = acpClientRef.current?.close().catch(() => {});
    if (closePromise) {
      await Promise.race([
        closePromise,
        new Promise<void>((resolve) => setTimeout(resolve, 500)),
      ]);
    }
    exit();
  }, [clearAllPendingPermissions, exit]);

  const syncAcpInfo = useCallback(
    async (target: AcpProviderId, signal?: AbortSignal) => {
      const client = await getOrCreateAcpClient(target);
      await client.ensureSession(mode, signal);
      const acc = await client.getAccountInfo();
      const mod = client.getCurrentModel();
      setAccountEmail(acc.email);
      setAccountTier(acc.tier);
      setEffort(client.getCurrentEffort());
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
      setStreamStartedAt(Date.now());
      setLiveText("");
      setLiveThought("");
      setLiveStatus("");
      setLiveTools([]);

      let accText = "";
      let accTools: ToolRunItem[] = [];
      let accThought = "";
      let flushTimer: NodeJS.Timeout | undefined;
      let dirtyText = false;
      let dirtyThought = false;

      const flushLiveText = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = undefined;
        }
        if (dirtyText) {
          dirtyText = false;
          setLiveText(accText);
        }
        if (dirtyThought) {
          dirtyThought = false;
          setLiveThought(accThought);
        }
      };

      const scheduleLiveFlush = () => {
        if (flushTimer) return;
        flushTimer = setTimeout(flushLiveText, 32);
      };

      const callbacks: AgentUiCallbacks = {
        onChunk: (delta) => {
          accText += delta;
          dirtyText = true;
          scheduleLiveFlush();
        },
        onThought: (delta) => {
          accThought += delta;
          dirtyThought = true;
          scheduleLiveFlush();
        },
        onStatus: (msg) => {
          setLiveStatus(msg);
        },
        onToolStart: (toolCallId, title, detail) => {
          flushLiveText();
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
        onToolUpdate: (toolCallId, status, title, detail, output) => {
          flushLiveText();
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
                    output: output ?? existing.output,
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
                output,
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
        const client = isAcpProvider(provider) ? await getOrCreateAcpClient(provider) : undefined;
        const { response, updatedHistory } = await runCliTurn({
          prompt: promptText, history, sessionId, client, mode, signal: controller.signal, callbacks,
        });
        flushLiveText();
        setHistory(updatedHistory);
        pushEntry({
          id: nextId("assistant"), kind: "assistant", provider,
          model: client?.getCurrentModel().name || displayModel,
          text: response || accText, tools: accTools,
          thoughtPreview: accThought.trim() || undefined,
        });
      } catch (err: any) {
        flushLiveText();
        if (controller.signal.aborted || err?.message?.includes("cancelled")) {
          setQueuedPrompts([]);
          if (accText.trim() || accTools.length > 0) {
            pushEntry({
              id: nextId("assistant"),
              kind: "assistant",
              provider,
              model: displayModel,
              text: accText,
              tools: accTools,
              thoughtPreview: accThought.trim() || undefined,
            });
          }
          pushNotice("warn", "Prompt cancelled.");
        } else {
          pushNotice("error", err?.message || String(err));
        }
        const reloaded = await loadSession(sessionId);
        setHistory(reloaded);
      } finally {
        if (flushTimer) clearTimeout(flushTimer);
        clearAllPendingPermissions();
        abortControllerRef.current = null;
        setIsStreaming(false);
        setStreamStartedAt(null);
        setLiveText("");
        setLiveThought("");
        setLiveStatus("");
        setLiveTools([]);
      }
    },
    [clearAllPendingPermissions, displayModel, getOrCreateAcpClient, history, mode, provider, pushEntry, pushNotice, sessionId]
  );

  const handleModalSelect = useCallback(
    async (value: string) => {
      const modal = activeModal;
      setActiveModal(null);
      if (!modal) return;

      if (modal.kind === "palette") {
        if (value === "__toggle_mode") {
          toggleMode();
          return;
        }
        if (value === "__toggle_details") {
          toggleDetails();
          return;
        }
        if (isBooting || isStreaming) {
          enqueuePrompt(value);
          return;
        }
        void handleSubmitRef.current(value);
        return;
      }

      if (modal.kind === "effort") {
        const target = modal.targetAcpProvider || (isAcpProvider(provider) ? provider : "antigravity");
        const configId = modal.configId || "thought_level";
        try {
          const client = await getOrCreateAcpClient(target);
          await client.setConfigOption(configId, value);
          setEffort(client.getCurrentEffort() || value);
          pushNotice("success", `${getProviderDisplayName(target)} effort set to ${value}`);
        } catch (err: any) {
          pushNotice("error", `Failed to set effort: ${err.message}`);
        }
        return;
      }

      if (modal.kind === "config") {
        const target = modal.targetAcpProvider || (isAcpProvider(provider) ? provider : "antigravity");
        try {
          const client = await getOrCreateAcpClient(target);
          const cfg = client.getConfigOptions().find((c) => c.id === value);
          if (!cfg) return;
          setActiveModal({
            kind: "config_value",
            title: `${cfg.name}`,
            subtitle: cfg.description || `Current: ${cfg.currentValue}`,
            searchable: cfg.options.length > 8,
            targetAcpProvider: target,
            configId: cfg.id,
            options: cfg.options.map((opt) => ({
              value: opt.value,
              label: opt.name,
              description: opt.description || opt.value,
              isCurrent: opt.value === cfg.currentValue,
            })),
          });
        } catch (err: any) {
          pushNotice("error", `Failed to open config option: ${err.message}`);
        }
        return;
      }

      if (modal.kind === "config_value") {
        const target = modal.targetAcpProvider || (isAcpProvider(provider) ? provider : "antigravity");
        const configId = modal.configId;
        if (!configId) return;
        try {
          const client = await getOrCreateAcpClient(target);
          await client.setConfigOption(configId, value);
          setEffort(client.getCurrentEffort());
          const updatedMod = client.getCurrentModel();
          if (updatedMod.name || updatedMod.modelId) {
            setDisplayModel(updatedMod.name || updatedMod.modelId || displayModel);
          }
          pushNotice("success", `Updated ${configId} -> ${value}`);
        } catch (err: any) {
          pushNotice("error", `Failed to update ${configId}: ${err.message}`);
        }
        return;
      }

      if (modal.kind === "copy") {
        const content = copyCandidatesRef.current.get(value);
        if (!content) return;
        const ok = copyToClipboard(content);
        if (ok) {
          pushNotice("success", `Copied to clipboard (${content.length.toLocaleString()} chars).`);
        } else {
          pushNotice("error", "Clipboard tool not available (tried pbcopy / wl-copy / xclip / clip).");
        }
        return;
      }

      if (modal.kind === "model") {
        const target = modal.targetAcpProvider || (isAcpProvider(provider) ? provider : "antigravity");
        try {
          const client = await getOrCreateAcpClient(target);
          await client.setModel(value, true);
          const updated = client.getCurrentModel();
          const name = updated.name || value;
          setDisplayModel(name);
          setEffort(client.getCurrentEffort());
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
          setDisplayModel(getDefaultModelLabel(nextProvider, settingsRef.current));
          setAccountEmail(undefined);
          setAccountTier(undefined);
          setEffort(undefined);
        } else {
          setAccountEmail(undefined);
          setAccountTier(undefined);
          setEffort(undefined);
          setDisplayModel(getDefaultModelLabel(nextProvider, settingsRef.current));
        }
        setProvider(nextProvider);
        await saveSettings({ provider: nextProvider });
        if (isAcpProvider(nextProvider)) {
          const controller = new AbortController();
          abortControllerRef.current = controller;
          setIsStreaming(true);
          setLiveStatus(`Connecting to ${getProviderDisplayName(nextProvider)} ACP...`);
          try {
            const { acc, mod } = await syncAcpInfo(nextProvider, controller.signal);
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
            abortControllerRef.current = null;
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
        const controller = new AbortController();
        abortControllerRef.current = controller;
        setIsStreaming(true);
        setLiveStatus(`Authenticating with ${getProviderDisplayName(target)} (${value})...`);
        try {
          const client = await getOrCreateAcpClient(target);
          const acc = await client.authenticateWithMethod(value, controller.signal);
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
          abortControllerRef.current = null;
          setIsStreaming(false);
          setLiveStatus("");
        }
        return;
      }

      if (modal.kind === "sessions") {
        const record = await loadSessionRecord(value);
        const loaded = record?.messages || [];
        setSessionId(value);
        setHistory(loaded);
        if (record?.mode) setMode(record.mode);
        if (Array.isArray(record?.taggedFiles)) {
          setTaggedFiles(record.taggedFiles);
          setTaggedCount(getTaggedFiles().length);
        }
        acpClientRef.current?.resetSession();
        pushNotice("success", `Resumed session ${value} (${loaded.length} messages)`);
      }
    },
    [
      activeModal,
      enqueuePrompt,
      getOrCreateAcpClient,
      isBooting,
      isStreaming,
      provider,
      pushNotice,
      syncAcpInfo,
      toggleDetails,
      toggleMode,
    ]
  );

  const handleSubmit = useCallback(
    async (rawInput: string) => {
      const trimmed = rawInput.trim();
      if (!trimmed) return;

      // Auto-tag @file mentions only when they resolve to an existing regular non-binary file
      const atMentions = trimmed.match(/@([^\s]+)/g);
      if (atMentions) {
        const taggedNames: string[] = [];
        for (const m of atMentions) {
          const filePath = m.slice(1);
          const res = await tryAddTaggedFile(filePath);
          if (res.ok && res.path) {
            taggedNames.push(path.relative(process.cwd(), res.path));
          }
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
        const freshId = createSessionId();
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
          const res = await tryAddTaggedFile(target);
          setTaggedCount(getTaggedFiles().length);
          if (res.ok && res.path) {
            pushNotice("success", `Tagged file: ${path.relative(process.cwd(), res.path)}`);
          } else {
            pushNotice("warn", `Cannot tag '${target}': ${res.reason || "invalid file"}`);
          }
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
          const gitModified = getGitModifiedFiles();
          setContextTaggedFiles(tagged);
          setContextGitModified(gitModified);
          setContextModalOpen(true);
        }
        return;
      }

      if (trimmed === "/effort" || trimmed.startsWith("/effort ")) {
        if (!isAcpProvider(provider)) {
          pushNotice("warn", "/effort is available for ACP providers (antigravity, codex, devin).");
          return;
        }
        const arg = trimmed.replace(/^\/effort\s*/, "").trim();
        try {
          const client = await getOrCreateAcpClient(provider);
          await client.ensureSession(mode);
          const effortCfg = client.getEffortConfig();
          if (!effortCfg) {
            pushNotice("warn", `${getProviderDisplayName(provider)} did not advertise a thinking/reasoning effort option.`);
            return;
          }
          if (arg) {
            await client.setConfigOption(effortCfg.id, arg);
            setEffort(client.getCurrentEffort() || arg);
            pushNotice("success", `${getProviderDisplayName(provider)} effort set to ${arg}`);
            return;
          }
          setActiveModal({
            kind: "effort",
            title: `${getProviderDisplayName(provider)} ${effortCfg.name}`,
            subtitle: `Current: ${effortCfg.currentValue}`,
            searchable: false,
            targetAcpProvider: provider,
            configId: effortCfg.id,
            options: effortCfg.options.map((opt) => ({
              value: opt.value,
              label: opt.name,
              description: opt.description || opt.value,
              isCurrent: opt.value === effortCfg.currentValue,
            })),
          });
        } catch (err: any) {
          pushNotice("error", `Failed to load effort options: ${err.message}`);
        }
        return;
      }

      if (trimmed === "/config") {
        if (!isAcpProvider(provider)) {
          pushNotice("warn", "/config is available for ACP providers (antigravity, codex, devin).");
          return;
        }
        try {
          const client = await getOrCreateAcpClient(provider);
          await client.ensureSession(mode);
          const cfgs = client.getConfigOptions();
          if (cfgs.length === 0) {
            pushNotice("info", `${getProviderDisplayName(provider)} has no configurable session options.`);
            return;
          }
          setActiveModal({
            kind: "config",
            title: `${getProviderDisplayName(provider)} Session Config`,
            subtitle: "Select an option to configure",
            searchable: false,
            targetAcpProvider: provider,
            options: cfgs.map((c) => ({
              value: c.id,
              label: c.name,
              description: `current: ${c.currentValue}`,
            })),
          });
        } catch (err: any) {
          pushNotice("error", `Failed to load ACP config: ${err.message}`);
        }
        return;
      }

      if (trimmed === "/copy" || trimmed.startsWith("/copy ")) {
        const sub = trimmed.replace(/^\/copy\s*/, "").trim();
        const lastAssistant = [...transcript]
          .reverse()
          .find((e) => e.kind === "assistant" && e.text.trim());
        const lastText =
          lastAssistant && lastAssistant.kind === "assistant"
            ? lastAssistant.text
            : [...history]
                .reverse()
                .find((m) => m?.role === "assistant" && typeof m?.content === "string")?.content;

        if (!lastText || !lastText.trim()) {
          pushNotice("warn", "No assistant response available to copy yet.");
          return;
        }

        const blocks = extractCodeBlocks(lastText);
        if (sub === "all" || blocks.length === 0) {
          const ok = copyToClipboard(lastText);
          pushNotice(
            ok ? "success" : "error",
            ok
              ? `Copied last response to clipboard (${lastText.length.toLocaleString()} chars).`
              : "Clipboard tool not available (tried pbcopy / wl-copy / xclip / clip)."
          );
          return;
        }

        const map = new Map<string, string>();
        map.set("full", lastText);
        const options: SelectOption[] = [
          {
            value: "full",
            label: "Full last response",
            description: `${lastText.length.toLocaleString()} chars`,
          },
        ];
        blocks.forEach((b, idx) => {
          const key = `block-${idx}`;
          map.set(key, b.code);
          options.push({
            value: key,
            label: `Code block #${idx + 1} (${b.lang})`,
            description: b.preview,
          });
        });
        copyCandidatesRef.current = map;
        setActiveModal({
          kind: "copy",
          title: "Copy to Clipboard",
          subtitle: "Choose full response or a code block",
          searchable: false,
          options,
        });
        return;
      }

      if (trimmed === "/diff" || trimmed.startsWith("/diff ")) {
        const sub = trimmed.replace(/^\/diff\s*/, "").trim();
        const { raw, source } = getGitDiffOutput(process.cwd(), sub === "staged");
        if (!raw.trim()) {
          const modified = getGitModifiedFiles();
          pushNotice(
            "info",
            modified.length > 0
              ? `No tracked diff output. Untracked/changed files: ${modified.join(", ")}`
              : "Working tree is clean (no git diff)."
          );
          return;
        }
        const parsed = parseUnifiedDiff(raw);
        pushEntry({
          id: nextId("diff"),
          kind: "diff",
          title: source,
          diff: parsed,
        });
        return;
      }

      if (trimmed === "/compact" || trimmed === "/compress") {
        const controller = new AbortController();
        abortControllerRef.current = controller;
        setIsStreaming(true);
        setLiveStatus("Compressing context...");
        try {
          const freshSettings = await loadSettings();
          const client = freshSettings.apiKey
            ? new OpenAI({
                apiKey: freshSettings.apiKey,
                baseURL: freshSettings.baseUrl,
                timeout: 60000,
                maxRetries: 2,
              })
            : null;
          const comp = await compressContext(history, client, freshSettings.model || "gpt-4o", {
            force: true,
            signal: controller.signal,
          });
          if (comp.isCompressed) {
            setHistory(comp.compressedHistory);
            await saveSession(sessionId, comp.compressedHistory, undefined, undefined, {
              mode,
              taggedFiles: getTaggedFiles(),
            });
            const pct = Math.round((1 - comp.tokenAfter / comp.tokenBefore) * 100);
            const note = comp.usedFallback
              ? ` (extractive fallback${comp.fallbackReason ? `: ${comp.fallbackReason}` : ""})`
              : "";
            pushNotice(
              "success",
              `Compressed context: ${comp.tokenBefore.toLocaleString()} -> ${comp.tokenAfter.toLocaleString()} tokens (${pct}% reduction)${note}`
            );
          } else {
            pushNotice(
              "info",
              `History is already compact (${comp.tokenBefore.toLocaleString()} tokens).`
            );
          }
        } catch (err: any) {
          if (controller.signal.aborted) {
            pushNotice("warn", "Context compression cancelled.");
          } else {
            pushNotice("error", `Failed to compress context: ${err.message}`);
          }
        } finally {
          abortControllerRef.current = null;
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
            description: `${s.messageCount ?? s.messages?.length ?? 0} msgs · ${s.updatedAt}`,
            isCurrent: s.id === sessionId,
          })),
        });
        return;
      }

      if (trimmed === "/provider" || trimmed.startsWith("/provider ")) {
        const arg = trimmed.replace(/^\/provider\s*/, "").trim();
        if (arg === "openai" || arg === "antigravity" || arg === "codex" || arg === "devin") {
          setActiveModal(null);
          if (!isAcpProvider(arg)) {
            await acpClientRef.current?.close();
            acpClientRef.current = null;
            setDisplayModel(getDefaultModelLabel(arg, settingsRef.current));
            setAccountEmail(undefined);
            setAccountTier(undefined);
            setEffort(undefined);
          } else {
            setAccountEmail(undefined);
            setAccountTier(undefined);
            setEffort(undefined);
            setDisplayModel(getDefaultModelLabel(arg, settingsRef.current));
          }
          setProvider(arg);
          await saveSettings({ provider: arg });
          if (isAcpProvider(arg)) {
            const controller = new AbortController();
            abortControllerRef.current = controller;
            setIsStreaming(true);
            setLiveStatus(`Connecting to ${getProviderDisplayName(arg)} ACP...`);
            try {
              const { acc, mod } = await syncAcpInfo(arg, controller.signal);
              pushNotice(
                "success",
                `Switched to ${getProviderDisplayName(arg)} (${[acc.email, acc.tier, mod.name || mod.modelId]
                  .filter(Boolean)
                  .join(" · ")})`
              );
            } catch (err: any) {
              pushNotice("warn", `Switched to ${getProviderDisplayName(arg)}: ${err.message}`);
            } finally {
              abortControllerRef.current = null;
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
              value: "devin",
              label: "Devin (ACP)",
              description: "Connect via devin acp",
              isCurrent: provider === "devin",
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

      if (trimmed === "/usage" || trimmed.startsWith("/usage ")) {
        const arg = trimmed.replace(/^\/usage\s*/, "").trim().toLowerCase();
        const explicitTarget: AcpProviderId | undefined =
          arg === "antigravity" || arg === "codex" || arg === "devin" ? arg : undefined;
        if (arg && !explicitTarget) {
          pushNotice("warn", "Usage: /usage [antigravity | codex | devin]");
          return;
        }

        const targetProvider: AcpProviderId | null =
          explicitTarget ?? (isAcpProvider(provider) ? provider : null);

        if (!targetProvider) {
          const usedTokens = estimateTokenCount(history);
          const maxTokens = settingsRef.current.maxContextTokens || 20000;
          pushEntry({
            id: nextId("usage"),
            kind: "usage",
            openaiUsage: {
              model: displayModel,
              usedTokens,
              maxTokens,
            },
          });
          return;
        }

        const controller = new AbortController();
        abortControllerRef.current = controller;
        setIsStreaming(true);
        setLiveStatus(`Fetching ${getProviderDisplayName(targetProvider)} ACP usage...`);
        const isCurrentClient = acpClientRef.current?.provider === targetProvider;
        const client = isCurrentClient
          ? acpClientRef.current!
          : new AcpAgentClient(targetProvider);
        try {
          const report = await client.getUsageReport(controller.signal);
          pushEntry({
            id: nextId("usage"),
            kind: "usage",
            report,
          });
        } catch (err: any) {
          if (controller.signal.aborted) {
            pushNotice("warn", "Usage check cancelled.");
          } else {
            pushNotice("error", `Failed to check ACP usage: ${err.message}`);
          }
        } finally {
          if (!isCurrentClient) {
            await client.close().catch(() => {});
          }
          abortControllerRef.current = null;
          setIsStreaming(false);
          setLiveStatus("");
        }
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

        if (parts[0] === "codex" || parts[0] === "antigravity" || parts[0] === "devin") {
          targetProvider = parts[0];
          methodArg = parts[1];
        } else {
          methodArg = parts[0];
        }

        const label = getProviderDisplayName(targetProvider);
        const controller = new AbortController();
        abortControllerRef.current = controller;
        setIsStreaming(true);
        setLiveStatus(`Connecting to ${label} ACP...`);
        try {
          const client = await getOrCreateAcpClient(targetProvider);
          const init = await client.connect(controller.signal);
          const methods = init.authMethods || [];
          setIsStreaming(false);
          setLiveStatus("");

          if (methodArg) {
            setIsStreaming(true);
            setLiveStatus(`Authenticating with ${label} (${methodArg})...`);
            try {
              const acc = await client.authenticateWithMethod(methodArg, controller.signal);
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
              abortControllerRef.current = null;
              setIsStreaming(false);
              setLiveStatus("");
            }
            return;
          }
          if (methods.length === 0) {
            setProvider(targetProvider);
            await saveSettings({ provider: targetProvider });
            await syncAcpInfo(targetProvider, controller.signal);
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
          if (controller.signal.aborted) {
            pushNotice("warn", `${label} ACP login cancelled.`);
          } else {
            pushNotice("error", `Failed to connect to ${label} ACP: ${err.message}`);
          }
        } finally {
          abortControllerRef.current = null;
          setIsStreaming(false);
          setLiveStatus("");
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
        const controller = new AbortController();
        abortControllerRef.current = controller;
        setIsStreaming(true);
        setLiveStatus("Running AI code review...");
        try {
          const report = await runCodeReview(target || undefined, {
            signal: controller.signal,
            silentConsole: true,
          });
          pushEntry({
            id: nextId("assistant"),
            kind: "assistant",
            provider,
            model: displayModel,
            text: report,
            tools: [],
          });
        } catch (err: any) {
          if (controller.signal.aborted) {
            pushNotice("warn", "Code review cancelled.");
          } else {
            pushNotice("error", `Code review failed: ${err.message}`);
          }
        } finally {
          abortControllerRef.current = null;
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
      transcript,
      version,
    ]
  );

  handleSubmitRef.current = handleSubmit;

  useEffect(() => {
    if (isBooting || isStreaming || queuedPrompts.length === 0) return;
    const [next, ...rest] = queuedPrompts;
    if (!next) return;
    setQueuedPrompts(rest);
    void handleSubmit(next);
  }, [isBooting, isStreaming, queuedPrompts, handleSubmit]);

  const activeColor = getProviderColor(provider);
  const activeHeader = isAcpProvider(provider)
    ? `✦ ${getProviderDisplayName(provider)}`
    : "✦ Kloudia";

  const liveThoughtLines = useMemo(() => {
    if (!liveThought.trim()) return [];
    return liveThought
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }, [liveThought]);

  const lastThoughtLine = (liveThoughtLines[liveThoughtLines.length - 1] || "").slice(0, 100);

  return (
    <Box flexDirection="column" width={safeWidth}>
      <Static key={resizeKey} items={transcript}>
        {(entry) => (
          <MessageView key={entry.id} entry={entry} expandedDetails={expandedDetails} />
        )}
      </Static>

      {isBooting && (
        <Box gap={1} paddingX={1} marginBottom={1}>
          <ThinkingShimmer
            color={activeColor}
            text={`Connecting to ${isAcpProvider(provider) ? `${getProviderDisplayName(provider)} ACP` : "Kloudia"}…`}
            maxWidth={Math.max(24, safeWidth - 10)}
          />
        </Box>
      )}

      {isStreaming && (
        <Box flexDirection="column" marginBottom={1}>
          {liveTools.length > 0 && (
            <Box flexDirection="column" marginBottom={liveText ? 1 : 0}>
              {liveTools.map((tool) => (
                <ToolItemRow key={tool.id} tool={tool} expanded={expandedDetails} />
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
                {streamStartedAt && <ElapsedTimer startedAt={streamStartedAt} />}
                {liveTools.length > 0 && (
                  <Text dimColor>
                    · {liveTools.length} {liveTools.length === 1 ? "tool" : "tools"}
                  </Text>
                )}
              </Box>
              <Text>{liveText}</Text>
            </Box>
          ) : (
            <Box flexDirection="column" paddingX={1}>
              <Box gap={1}>
                <ThinkingShimmer
                  color={activeColor}
                  text={liveStatus || lastThoughtLine || undefined}
                  hasRunningTools={liveTools.some((t) => t.status === "running")}
                  maxWidth={Math.max(24, safeWidth - 28)}
                />
                {streamStartedAt && <ElapsedTimer startedAt={streamStartedAt} />}
                {liveTools.length > 0 && (
                  <Text dimColor>
                    · {liveTools.length} {liveTools.length === 1 ? "tool" : "tools"}
                  </Text>
                )}
                <Text dimColor>(Esc cancel)</Text>
              </Box>
              {expandedDetails && liveThoughtLines.length > 1 && (
                <Box flexDirection="column" marginLeft={2}>
                  {liveThoughtLines.slice(-8).map((line, idx) => (
                    <Box key={idx} gap={1}>
                      <Text dimColor>│</Text>
                      <Text dimColor italic wrap="truncate-end">
                        {line}
                      </Text>
                    </Box>
                  ))}
                </Box>
              )}
            </Box>
          )}
        </Box>
      )}

      {queuedPrompts.length > 0 && !pendingPermission && !contextModalOpen && !activeModal && (
        <Box flexDirection="column" paddingX={1} marginBottom={0}>
          {queuedPrompts.map((q, idx) => (
            <Box key={idx} gap={1}>
              <Text color="yellow" bold>
                ↳ Queued{queuedPrompts.length > 1 ? ` #${idx + 1}` : ""}:
              </Text>
              <Text dimColor wrap="truncate-end">
                {q.replace(/\n/g, " ")}
              </Text>
              {idx === 0 && <Text dimColor>(Esc to clear)</Text>}
            </Box>
          ))}
        </Box>
      )}

      {pendingPermission ? (
        <PermissionPrompt
          request={pendingPermission.request}
          onResolve={resolveActivePermission}
        />
      ) : contextModalOpen ? (
        <ContextModal
          messageCount={history.length}
          estimatedTokens={estimateTokenCount(history)}
          maxTokens={settingsRef.current.maxContextTokens || 20000}
          taggedFiles={contextTaggedFiles}
          gitModifiedFiles={contextGitModified}
          onToggleTag={(relPath) => {
            const isTagged = contextTaggedFiles.includes(relPath);
            if (isTagged) {
              removeTaggedFile(relPath);
            } else {
              addTaggedFile(relPath);
            }
            const updated = getTaggedFiles().map((f) => path.relative(process.cwd(), f));
            setContextTaggedFiles(updated);
            setTaggedCount(updated.length);
          }}
          onUntag={(relPath) => {
            removeTaggedFile(relPath);
            const updated = getTaggedFiles().map((f) => path.relative(process.cwd(), f));
            setContextTaggedFiles(updated);
            setTaggedCount(updated.length);
          }}
          onClearTags={() => {
            clearTaggedFiles();
            setContextTaggedFiles([]);
            setTaggedCount(0);
          }}
          onCompact={() => {
            void handleSubmitRef.current("/compact");
          }}
          onClose={() => setContextModalOpen(false)}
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
          isStreaming={isStreaming}
          placeholder={
            isBooting ? "Type a prompt to queue while connecting..." : undefined
          }
          onSubmit={(value) => {
            const trimmed = value.trim();
            if (trimmed === "/quit" || trimmed === "exit" || trimmed === "quit") {
              void handleExit();
              return;
            }
            if (isBooting || isStreaming) {
              enqueuePrompt(value);
            } else {
              void handleSubmit(value);
            }
          }}
          onExit={handleExit}
          onToggleMode={toggleMode}
          onOpenPalette={openCommandPalette}
          onToggleDetails={toggleDetails}
          onEscape={handleEscape}
          onCancelStream={handleCancelStream}
        />
      )}

      <StatusBar
        mode={mode}
        provider={provider}
        model={displayModel}
        effort={effort}
        accountEmail={accountEmail}
        accountTier={accountTier}
        taggedCount={taggedCount}
        isStreaming={isStreaming}
        queuedCount={queuedPrompts.length}
        expandedDetails={expandedDetails}
      />
    </Box>
  );
}
