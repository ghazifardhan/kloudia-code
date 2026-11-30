import React from "react";
import { Box, Text } from "ink";
import { renderMarkdown } from "../../ui";
import { Banner } from "./Banner";
import type { ToolRunItem, TranscriptEntry } from "../types";

function formatDuration(startedAt: number, endedAt?: number): string {
  const ms = (endedAt ?? Date.now()) - startedAt;
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function ToolItemRow({ tool }: { tool: ToolRunItem }) {
  const icon =
    tool.status === "completed" ? "✔" : tool.status === "failed" ? "✖" : "●";
  const color =
    tool.status === "completed" ? "green" : tool.status === "failed" ? "red" : "cyan";

  return (
    <Box flexDirection="column" marginLeft={1}>
      <Box gap={1}>
        <Text color="magenta">●</Text>
        <Text bold>{tool.title}</Text>
        {tool.detail && <Text dimColor>{tool.detail.slice(0, 80)}</Text>}
      </Box>
      <Box marginLeft={2} gap={1}>
        <Text dimColor>└─</Text>
        <Text color={color}>{icon}</Text>
        <Text dimColor>
          {tool.status === "completed" ? "Done" : tool.status === "failed" ? "Failed" : "Running"} (
          {formatDuration(tool.startedAt, tool.endedAt)})
        </Text>
      </Box>
    </Box>
  );
}

export function MessageView({ entry }: { entry: TranscriptEntry }) {
  if (entry.kind === "banner") {
    return (
      <Banner
        version={entry.version}
        provider={entry.provider}
        model={entry.model}
        accountEmail={entry.accountEmail}
        accountTier={entry.accountTier}
        cwd={entry.cwd}
        sessionId={entry.sessionId}
        loadedMessages={entry.loadedMessages}
      />
    );
  }

  if (entry.kind === "user") {
    const lines = entry.text.split("\n");
    return (
      <Box flexDirection="column" marginBottom={1}>
        {lines.map((line, i) => (
          <Box key={i}>
            <Text bold color="magenta">
              {i === 0 ? "❯ " : "  "}
            </Text>
            <Text bold color="white">
              {line}
            </Text>
          </Box>
        ))}
      </Box>
    );
  }

  if (entry.kind === "notice") {
    const colorMap = {
      info: "cyan",
      success: "green",
      warn: "yellow",
      error: "red",
    } as const;
    const iconMap = {
      info: "ℹ",
      success: "✔",
      warn: "⚠",
      error: "✖",
    } as const;

    return (
      <Box marginBottom={1} gap={1}>
        <Text color={colorMap[entry.tone]}>{iconMap[entry.tone]}</Text>
        <Text color={entry.tone === "info" ? undefined : colorMap[entry.tone]}>
          {entry.text}
        </Text>
      </Box>
    );
  }

  const label =
    entry.provider === "antigravity"
      ? "✦ Antigravity"
      : entry.provider === "codex"
        ? "✦ Codex"
        : "✦ Kloudia";
  const labelColor =
    entry.provider === "antigravity" ? "cyan" : entry.provider === "codex" ? "green" : "magenta";
  const rendered = entry.text.trim() ? renderMarkdown(entry.text) : "";

  return (
    <Box flexDirection="column" marginBottom={1}>
      {entry.tools.length > 0 && (
        <Box flexDirection="column" marginBottom={rendered ? 1 : 0}>
          {entry.tools.map((tool) => (
            <ToolItemRow key={tool.id} tool={tool} />
          ))}
        </Box>
      )}
      {rendered && (
        <Box flexDirection="column">
          <Box gap={1}>
            <Text bold color={labelColor}>
              {label}
            </Text>
            {entry.model && <Text dimColor>({entry.model})</Text>}
          </Box>
          <Box marginTop={0}>
            <Text>{rendered}</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
