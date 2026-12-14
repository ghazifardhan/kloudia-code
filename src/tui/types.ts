import type { AcpUsageReport } from "../acp-client";
import type { ProviderType } from "../settings";
import type { DiffSummary } from "./diff";

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface PermissionRequestPayload {
  title: string;
  detail?: string;
  command?: string;
  diff?: DiffSummary;
  options: PermissionOption[];
}

export interface AgentUiCallbacks {
  onChunk?: (delta: string) => void;
  onThought?: (delta: string) => void;
  onToolStart?: (toolCallId: string, title: string, detail?: string) => void;
  onToolUpdate?: (
    toolCallId: string,
    status: "running" | "completed" | "failed",
    title?: string,
    detail?: string,
    output?: string
  ) => void;
  onPermissionRequest?: (req: PermissionRequestPayload) => Promise<string>;
  onStatus?: (message: string) => void;
}

export interface ToolRunItem {
  id: string;
  title: string;
  detail?: string;
  output?: string;
  status: "running" | "completed" | "failed";
  startedAt: number;
  endedAt?: number;
}

export type TranscriptEntry =
  | {
      id: string;
      kind: "banner";
      version: string;
      provider: ProviderType;
      model: string;
      accountEmail?: string;
      accountTier?: string;
      cwd: string;
      sessionId: string;
      loadedMessages: number;
    }
  | {
      id: string;
      kind: "user";
      text: string;
    }
  | {
      id: string;
      kind: "assistant";
      provider: ProviderType;
      model?: string;
      text: string;
      tools: ToolRunItem[];
      thoughtPreview?: string;
    }
  | {
      id: string;
      kind: "notice";
      tone: "info" | "success" | "warn" | "error";
      text: string;
    }
  | {
      id: string;
      kind: "diff";
      title: string;
      diff: DiffSummary;
    }
  | {
      id: string;
      kind: "usage";
      report?: AcpUsageReport;
      openaiUsage?: {
        model: string;
        usedTokens: number;
        maxTokens: number;
      };
    };
