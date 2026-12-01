import React from "react";
import { Box, Text } from "ink";

export interface StatusBarProps {
  mode: "build" | "plan";
  provider: "openai" | "antigravity" | "codex";
  model: string;
  effort?: string;
  accountEmail?: string;
  accountTier?: string;
  taggedCount: number;
  isStreaming: boolean;
  queuedCount?: number;
  expandedDetails?: boolean;
}

export function StatusBar({
  mode,
  provider,
  model,
  effort,
  accountTier,
  taggedCount,
  isStreaming,
  queuedCount = 0,
  expandedDetails = false,
}: StatusBarProps) {
  const providerLabel =
    provider === "antigravity" ? "Antigravity" : provider === "codex" ? "Codex" : "OpenAI";
  const providerColor =
    provider === "antigravity" ? "cyan" : provider === "codex" ? "green" : "magenta";

  return (
    <Box justifyContent="space-between" paddingX={1} gap={2}>
      <Box gap={1} flexShrink={1}>
        <Box flexShrink={0}>
          <Text bold color={mode === "plan" ? "yellow" : "green"}>
            [{mode.toUpperCase()}]
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text color={providerColor}>{providerLabel}</Text>
        </Box>
        <Text dimColor>·</Text>
        <Text color="white" wrap="truncate-end">
          {model}
        </Text>
        {effort && (
          <Box flexShrink={0} gap={1}>
            <Text dimColor>·</Text>
            <Text color="blue">{effort}</Text>
          </Box>
        )}
        {!effort && (provider === "antigravity" || provider === "codex") && accountTier && (
          <Box flexShrink={0} gap={1}>
            <Text dimColor>·</Text>
            <Text dimColor>{accountTier}</Text>
          </Box>
        )}
        {taggedCount > 0 && (
          <Box flexShrink={0} gap={1}>
            <Text dimColor>·</Text>
            <Text color="yellow">@{taggedCount}</Text>
          </Box>
        )}
      </Box>

      <Box flexShrink={0}>
        <Text dimColor>
          {isStreaming
            ? `Queue · Esc ${queuedCount > 0 ? "clear" : "cancel"} · ^O ${expandedDetails ? "less" : "more"}`
            : `⇧Tab mode · ^P palette · ^O ${expandedDetails ? "less" : "more"}`}
        </Text>
      </Box>
    </Box>
  );
}
