import OpenAI from "openai";
import { sanitizeSessionMessages } from "./session";

const IMAGE_ESTIMATED_TOKENS = 765;

export function extractTextFromContent(content: any): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text" && part.text) return part.text;
        if (part?.type === "image_url") return "[Image Attachment]";
        return "";
      })
      .join("\n");
  }
  return String(content);
}

export function estimateMessageTokens(msg: any): number {
  if (!msg || typeof msg !== "object") return 0;
  let charCount = 0;
  let extraTokens = 4;

  if (typeof msg.role === "string") charCount += msg.role.length;

  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (typeof part === "string") {
        charCount += part.length;
      } else if (part?.type === "text" && typeof part.text === "string") {
        charCount += part.text.length;
      } else if (part?.type === "image_url") {
        extraTokens += IMAGE_ESTIMATED_TOKENS;
      }
    }
  } else {
    charCount += extractTextFromContent(msg.content).length;
  }

  if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
    for (const call of msg.tool_calls) {
      charCount += (call?.function?.name || "").length;
      charCount += (call?.function?.arguments || "").length;
    }
  }

  // Approx 3.8 characters per token for typical code/English + per-message overhead
  return Math.ceil(charCount / 3.8) + extraTokens;
}

export function estimateTokenCount(messages: any[]): number {
  if (!Array.isArray(messages)) return 0;
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
}

/**
 * Truncates large tool execution outputs in historical messages older than `preserveCount` turns.
 * Helps prevent token bloat without destroying conversation context flow.
 */
export function truncateHistoricalToolOutputs(
  history: any[],
  preserveCount: number = 6,
  maxOutputChars: number = 1000
): any[] {
  if (!Array.isArray(history)) return [];
  const cutoffIndex = Math.max(0, history.length - preserveCount);
  const keepHalf = Math.max(150, Math.floor(maxOutputChars / 2));

  return history.map((msg, idx) => {
    if (idx >= cutoffIndex || !msg || typeof msg !== "object") return msg;

    if (msg.role === "tool" && typeof msg.content === "string" && msg.content.length > maxOutputChars) {
      const originalLen = msg.content.length;
      const hidden = originalLen - keepHalf * 2;
      const truncated =
        msg.content.slice(0, keepHalf) +
        `\n\n... [Output truncated by Kloudia Context Compressor (${hidden} characters hidden for history optimization)] ...\n\n` +
        msg.content.slice(-keepHalf);

      return {
        ...msg,
        content: truncated,
      };
    }
    return msg;
  });
}

/**
 * Deterministic extractive summary used as a zero-data-loss fallback when
 * LLM summarization is unavailable or fails.
 */
export function buildExtractiveSummary(oldHistory: any[], maxChars: number = 6000): string {
  const userGoals: string[] = [];
  const toolActions: string[] = [];
  const assistantNotes: string[] = [];

  for (const msg of oldHistory) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "user") {
      const text = extractTextFromContent(msg.content).trim().replace(/\s+/g, " ");
      if (text) userGoals.push(text.slice(0, 260));
    } else if (msg.role === "assistant") {
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          const name = call?.function?.name || "tool";
          const args = String(call?.function?.arguments || "").replace(/\s+/g, " ").slice(0, 100);
          toolActions.push(`${name}(${args})`);
        }
      }
      const text = extractTextFromContent(msg.content).trim().replace(/\s+/g, " ");
      if (text) assistantNotes.push(text.slice(0, 260));
    }
  }

  const sections: string[] = [
    `Extractive summary of ${oldHistory.length} earlier messages:`,
  ];
  if (userGoals.length > 0) {
    sections.push(`User requests:\n- ${userGoals.slice(-8).join("\n- ")}`);
  }
  if (toolActions.length > 0) {
    sections.push(`Tools invoked:\n- ${toolActions.slice(-15).join("\n- ")}`);
  }
  if (assistantNotes.length > 0) {
    sections.push(`Assistant outcomes:\n- ${assistantNotes.slice(-6).join("\n- ")}`);
  }

  const combined = sections.join("\n\n");
  return combined.length > maxChars ? `${combined.slice(0, maxChars)}\n... [Summary truncated]` : combined;
}

export interface CompressResult {
  compressedHistory: any[];
  isCompressed: boolean;
  tokenBefore: number;
  tokenAfter: number;
  usedFallback?: boolean;
  fallbackReason?: string;
}

/**
 * Compresses conversation history by summarizing older messages using the LLM while retaining recent turns intact.
 * Falls back to deterministic extractive summarization on API error so context is never silently wiped,
 * and ensures strict OpenAI message structure integrity.
 */
export async function compressContext(
  history: any[],
  client: OpenAI | null,
  model: string,
  options: { minRecent?: number; force?: boolean; signal?: AbortSignal } = {}
): Promise<CompressResult> {
  const sanitized = sanitizeSessionMessages(history);
  const minRecent = options.minRecent ?? 6;
  const tokenBefore = estimateTokenCount(sanitized);

  if (sanitized.length <= minRecent + 2) {
    const trimmedTools = truncateHistoricalToolOutputs(sanitized, 2, 400);
    const trimmedTokens = estimateTokenCount(trimmedTools);
    if (trimmedTokens < tokenBefore) {
      return {
        compressedHistory: trimmedTools,
        isCompressed: true,
        tokenBefore,
        tokenAfter: trimmedTokens,
        usedFallback: true,
      };
    }
    return { compressedHistory: sanitized, isCompressed: false, tokenBefore, tokenAfter: tokenBefore };
  }

  // Find a safe split index (must be a 'user' message to avoid breaking tool_calls <-> tool response pairs)
  let splitIdx = -1;
  const maxCutoff = sanitized.length - minRecent;

  for (let i = maxCutoff; i >= 2; i--) {
    if (sanitized[i]?.role === "user") {
      splitIdx = i;
      break;
    }
  }

  if (splitIdx <= 0) {
    const trimmedTools = truncateHistoricalToolOutputs(sanitized, 2, 400);
    const trimmedTokens = estimateTokenCount(trimmedTools);
    if (trimmedTokens < tokenBefore) {
      return {
        compressedHistory: trimmedTools,
        isCompressed: true,
        tokenBefore,
        tokenAfter: trimmedTokens,
        usedFallback: true,
      };
    }
    return { compressedHistory: sanitized, isCompressed: false, tokenBefore, tokenAfter: tokenBefore };
  }

  const oldHistory = sanitized.slice(0, splitIdx);
  const recentHistory = sanitized.slice(splitIdx);

  const historyTextToSummarize = oldHistory
    .map((msg) => {
      const role = String(msg.role || "unknown").toUpperCase();
      const content = extractTextFromContent(msg.content);
      if (msg.role === "tool") {
        return `[TOOL RESULT (${msg.tool_call_id || "id"})]: ${content.slice(0, 300)}`;
      }
      if (msg.tool_calls) {
        const calls = msg.tool_calls
          .map((c: any) => `${c.function?.name || "tool"}(${(c.function?.arguments || "").slice(0, 100)})`)
          .join(", ");
        return `[ASSISTANT CALLS TOOLS]: ${calls}\n${content}`;
      }
      return `[${role}]: ${content}`;
    })
    .join("\n\n");

  let summaryText = "";
  let usedFallback = false;
  let fallbackReason: string | undefined;

  if (client) {
    try {
      const summaryResponse = await client.chat.completions.create(
        {
          model,
          messages: [
            {
              role: "system",
              content:
                "You are an expert context summarizer for an AI software engineering assistant. " +
                "Summarize the provided chat history into a concise, high-density reference document. " +
                "Include: 1) Main goals & requests, 2) Key technical decisions & progress made, 3) Files created/modified/read, 4) Current state & pending issues. " +
                "Be compact, direct, and retain all critical technical details (paths, function names, error fixes).",
            },
            {
              role: "user",
              content: `Please summarize this earlier conversation history:\n\n${historyTextToSummarize.slice(0, 30000)}`,
            },
          ],
          max_tokens: 1000,
        },
        { signal: options.signal }
      );

      summaryText = (summaryResponse.choices[0]?.message?.content || "").trim();
    } catch (err: any) {
      if (options.signal?.aborted) {
        throw err;
      }
      usedFallback = true;
      fallbackReason = err?.message || "LLM summary request failed";
    }
  } else {
    usedFallback = true;
    fallbackReason = "No OpenAI client configured";
  }

  if (!summaryText) {
    usedFallback = true;
    summaryText = buildExtractiveSummary(oldHistory);
  }

  const compressedHistory = sanitizeSessionMessages([
    {
      role: "user",
      content: `[Context Summary of Earlier Turns]\n${summaryText}`,
    },
    {
      role: "assistant",
      content: "Understood. I have absorbed the summarized context of our previous turns and am ready to continue.",
    },
    ...recentHistory,
  ]);

  const tokenAfter = estimateTokenCount(compressedHistory);
  if (tokenAfter >= tokenBefore) {
    return {
      compressedHistory: sanitized,
      isCompressed: false,
      tokenBefore,
      tokenAfter: tokenBefore,
      usedFallback,
      fallbackReason,
    };
  }

  return {
    compressedHistory,
    isCompressed: true,
    tokenBefore,
    tokenAfter,
    usedFallback,
    fallbackReason,
  };
}
