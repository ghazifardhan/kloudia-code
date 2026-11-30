import OpenAI from "openai";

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
  let charCount = 0;
  if (msg.role) charCount += msg.role.length;

  const text = extractTextFromContent(msg.content);
  charCount += text.length;

  if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
    for (const call of msg.tool_calls) {
      charCount += (call.function?.name || "").length;
      charCount += (call.function?.arguments || "").length;
    }
  }

  // Approx 3.8 characters per token for typical code/English + 4 tokens per message overhead
  return Math.ceil(charCount / 3.8) + 4;
}

export function estimateTokenCount(messages: any[]): number {
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
}

/**
 * Truncates large tool execution outputs in historical messages older than `preserveCount` turns.
 * Helps prevent token bloat without destroying conversation context flow.
 */
export function truncateHistoricalToolOutputs(history: any[], preserveCount: number = 6): any[] {
  const cutoffIndex = Math.max(0, history.length - preserveCount);
  const maxOutputChars = 1000;

  return history.map((msg, idx) => {
    if (idx >= cutoffIndex) return msg;

    if (msg.role === "tool" && typeof msg.content === "string" && msg.content.length > maxOutputChars) {
      const originalLen = msg.content.length;
      const truncated =
        msg.content.slice(0, 500) +
        `\n\n... [Output truncated by Kloudia Context Compressor (${originalLen - 1000} characters hidden for history optimization)] ...\n\n` +
        msg.content.slice(-500);

      return {
        ...msg,
        content: truncated,
      };
    }
    return msg;
  });
}

export interface CompressResult {
  compressedHistory: any[];
  isCompressed: boolean;
  tokenBefore: number;
  tokenAfter: number;
}

/**
 * Compresses conversation history by summarizing older messages using the LLM while retaining recent turns intact.
 * Ensures strict OpenAI message structure integrity (starts at a user turn, no orphan tool calls).
 */
export async function compressContext(
  history: any[],
  client: OpenAI,
  model: string,
  options: { minRecent?: number; force?: boolean } = {}
): Promise<CompressResult> {
  const minRecent = options.minRecent ?? 6;
  const tokenBefore = estimateTokenCount(history);

  if (history.length <= minRecent + 2) {
    return { compressedHistory: history, isCompressed: false, tokenBefore, tokenAfter: tokenBefore };
  }

  // Find a safe split index (must be a 'user' message to avoid breaking tool_calls <-> tool response pairs)
  let splitIdx = -1;
  const maxCutoff = history.length - minRecent;

  for (let i = maxCutoff; i >= 2; i--) {
    if (history[i].role === "user") {
      splitIdx = i;
      break;
    }
  }

  if (splitIdx <= 0) {
    return { compressedHistory: history, isCompressed: false, tokenBefore, tokenAfter: tokenBefore };
  }

  const oldHistory = history.slice(0, splitIdx);
  const recentHistory = history.slice(splitIdx);

  const historyTextToSummarize = oldHistory
    .map((msg) => {
      const role = msg.role.toUpperCase();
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

  try {
    const summaryResponse = await client.chat.completions.create({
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
    });

    summaryText = summaryResponse.choices[0]?.message?.content || "";
  } catch (err: any) {
    summaryText = `Summary of previous ${oldHistory.length} messages (auto-compacted to save context budget).`;
  }

  const compressedHistory: any[] = [
    {
      role: "user",
      content: `[Context Summary of Earlier Turns]\n${summaryText}`,
    },
    {
      role: "assistant",
      content: "Understood. I have absorbed the summarized context of our previous turns and am ready to continue.",
    },
    ...recentHistory,
  ];

  const tokenAfter = estimateTokenCount(compressedHistory);

  return {
    compressedHistory,
    isCompressed: true,
    tokenBefore,
    tokenAfter,
  };
}
