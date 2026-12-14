import { homedir } from "os";
import { join, dirname } from "path";
import { readFile, writeFile, mkdir } from "fs/promises";
import { existsSync } from "fs";

export type ProviderType = "openai" | "antigravity" | "codex" | "devin";

export interface AntigravitySettings {
  command?: string;
  args?: string[];
  sandbox?: boolean;
  dangerouslySkipPermissions?: boolean;
  authMethodId?: string;
  agent?: string;
  model?: string;
}

export interface CodexSettings {
  command?: string;
  args?: string[];
  authMethodId?: string;
  model?: string;
}

export interface DevinSettings {
  command?: string;
  args?: string[];
  authMethodId?: string;
  model?: string;
  cloud?: boolean;
  processModel?: "daemon" | "in-process";
}

export interface Settings {
  provider?: ProviderType;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  systemPrompt?: string;
  maxContextTokens?: number;
  autoCompress?: boolean;
  antigravity?: AntigravitySettings;
  codex?: CodexSettings;
  devin?: DevinSettings;
}

function getSettingsPath(): string {
  return process.env.KLOUDIA_SETTINGS_PATH || join(homedir(), ".config", "kloudia", "settings.json");
}

async function readRawSettings(): Promise<Settings> {
  try {
    const settingsPath = getSettingsPath();
    if (existsSync(settingsPath)) {
      return JSON.parse(await readFile(settingsPath, "utf-8"));
    }
  } catch {}
  return {};
}

export async function loadSettings(): Promise<Settings> {
  const fileSettings = await readRawSettings();
  const envProvider = process.env.KLOUDIA_PROVIDER as ProviderType | undefined;

  return {
    provider: envProvider || fileSettings.provider || "openai",
    apiKey: process.env.OPENAI_API_KEY || fileSettings.apiKey,
    baseUrl: process.env.OPENAI_BASE_URL || fileSettings.baseUrl || "https://api.openai.com/v1",
    model: process.env.OPENAI_MODEL || fileSettings.model || "gpt-4o",
    systemPrompt: fileSettings.systemPrompt,
    maxContextTokens: fileSettings.maxContextTokens || 20000,
    autoCompress: fileSettings.autoCompress !== false,
    antigravity: {
      command: fileSettings.antigravity?.command || "agy",
      args: fileSettings.antigravity?.args || ["acp", "--stdio"],
      sandbox: fileSettings.antigravity?.sandbox ?? false,
      dangerouslySkipPermissions: fileSettings.antigravity?.dangerouslySkipPermissions ?? false,
      authMethodId: fileSettings.antigravity?.authMethodId,
      agent: fileSettings.antigravity?.agent,
      model: fileSettings.antigravity?.model,
    },
    codex: {
      command: fileSettings.codex?.command,
      args: fileSettings.codex?.args,
      authMethodId: fileSettings.codex?.authMethodId,
      model: fileSettings.codex?.model,
    },
    devin: {
      command: fileSettings.devin?.command || "devin",
      args: fileSettings.devin?.args || ["acp"],
      authMethodId: fileSettings.devin?.authMethodId,
      model: fileSettings.devin?.model,
      cloud: fileSettings.devin?.cloud ?? false,
      processModel: fileSettings.devin?.processModel,
    },
  };
}

export async function saveSettings(partial: Partial<Settings>): Promise<void> {
  const existing = await readRawSettings();
  const merged: Settings = {
    ...existing,
    ...partial,
    antigravity: partial.antigravity
      ? { ...existing.antigravity, ...partial.antigravity }
      : existing.antigravity,
    codex: partial.codex
      ? { ...existing.codex, ...partial.codex }
      : existing.codex,
    devin: partial.devin
      ? { ...existing.devin, ...partial.devin }
      : existing.devin,
  };
  const settingsPath = getSettingsPath();
  await mkdir(dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, JSON.stringify(merged, null, 2), "utf-8");
}
