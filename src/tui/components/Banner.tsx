import React from "react";
import { Box, Text } from "ink";
import os from "os";
import type { ProviderType } from "../../settings";

export interface BannerProps {
  version: string;
  provider: ProviderType;
  model: string;
  accountEmail?: string;
  accountTier?: string;
  cwd: string;
  sessionId: string;
  loadedMessages: number;
}

export function Banner({
  version,
  provider,
  model,
  accountEmail,
  accountTier,
  cwd,
  sessionId,
  loadedMessages,
}: BannerProps) {
  const shortCwd = cwd.replace(os.homedir(), "~");
  const providerLabel =
    provider === "antigravity"
      ? "Antigravity (ACP)"
      : provider === "codex"
        ? "Codex (ACP)"
        : provider === "devin"
          ? "Devin (ACP)"
          : "OpenAI API";
  const providerColor =
    provider === "antigravity"
      ? "cyan"
      : provider === "codex"
        ? "green"
        : provider === "devin"
          ? "blue"
          : "magenta";

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="magenta"
      paddingX={2}
      paddingY={0}
      marginBottom={1}
    >
      <Box justifyContent="space-between" gap={2}>
        <Box gap={1} flexShrink={0}>
          <Text bold color="magenta">
            ✦ Kloudia Code
          </Text>
          <Text dimColor>v{version}</Text>
        </Box>
        <Text dimColor wrap="truncate-middle">
          {shortCwd}
        </Text>
      </Box>

      <Box marginTop={0} flexDirection="column">
        <Box gap={1}>
          <Text dimColor>Provider </Text>
          <Text color={providerColor} bold wrap="truncate-end">
            {providerLabel}
          </Text>
          {accountEmail && (
            <>
              <Text dimColor>·</Text>
              <Text color="white" wrap="truncate-end">
                {accountEmail}
              </Text>
            </>
          )}
          {accountTier && (
            <>
              <Text dimColor>·</Text>
              <Text color="green" wrap="truncate-end">
                {accountTier}
              </Text>
            </>
          )}
        </Box>

        <Box gap={1}>
          <Text dimColor>Model    </Text>
          <Text bold color="white" wrap="truncate-end">
            {model}
          </Text>
          <Text dimColor>·</Text>
          <Text dimColor wrap="truncate-end">
            Session {sessionId}
            {loadedMessages > 0 ? ` (${loadedMessages} msgs)` : ""}
          </Text>
        </Box>
      </Box>

      <Box marginTop={0}>
        <Text dimColor wrap="truncate-end">
          / commands · @ files · Shift+Tab mode · Ctrl+P palette · Ctrl+O details · Ctrl+J newline
        </Text>
      </Box>
    </Box>
  );
}
