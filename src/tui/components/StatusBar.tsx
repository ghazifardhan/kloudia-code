import React from "react";
import { Box, Text } from "ink";

export interface StatusBarProps {
  mode: "build" | "plan";
  provider: "openai" | "antigravity" | "codex";
  model: string;
  accountEmail?: string;
  accountTier?: string;
  taggedCount: number;
  isStreaming: boolean;
}

export function StatusBar({
  mode,
  provider,
  model,
  accountEmail,
  accountTier,
  taggedCount,
  isStreaming,
}: StatusBarProps) {
  const providerLabel =
    provider === "antigravity" ? "Antigravity" : provider === "codex" ? "Codex" : "OpenAI";
  const providerColor =
    provider === "antigravity" ? "cyan" : provider === "codex" ? "green" : "magenta";

  return (
    <Box justifyContent="space-between" paddingX={1} gap={2}>
      <Box gap={1} flexShrink={1}>
        <Text bold color={mode === "plan" ? "yellow" : "green"} wrap="truncate-end">
          [{mode.toUpperCase()}]
        </Text>
        <Text color={providerColor} wrap="truncate-end">
          {providerLabel}
        </Text>
        <Text dimColor>·</Text>
        <Text color="white" wrap="truncate-end">
          {model}
        </Text>
        {(provider === "antigravity" || provider === "codex") && (accountTier || accountEmail) && (
          <>
            <Text dimColor>·</Text>
            <Text dimColor wrap="truncate-end">
              {accountTier || accountEmail}
            </Text>
          </>
        )}
        {taggedCount > 0 && (
          <>
            <Text dimColor>·</Text>
            <Text color="yellow" wrap="truncate-end">
              @{taggedCount} {taggedCount === 1 ? "file" : "files"}
            </Text>
          </>
        )}
      </Box>

      <Box flexShrink={0}>
        <Text dimColor wrap="truncate-end">
          {isStreaming ? "Esc / Ctrl+C cancel" : "/model · /provider · Ctrl+C exit"}
        </Text>
      </Box>
    </Box>
  );
}
