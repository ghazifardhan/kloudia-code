import React from "react";
import { Box, Text } from "ink";
import { renderMarkdown } from "../../ui";
import { Banner } from "./Banner";
import { DiffBlock } from "./DiffBlock";
import { Spinner } from "./Spinner";
import { UsageCard } from "./UsageCard";
import type { ToolRunItem, TranscriptEntry } from "../types";

function formatDuration(startedAt: number, endedAt?: number): string {
  const ms = Math.max(0, (endedAt ?? Date.now()) - startedAt);
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function getPreviewLines(text: string, maxLines: number, maxCols = 110): { lines: string[]; hiddenCount: number } {
  const raw = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l, idx, arr) => l.length > 0 || (idx > 0 && idx < arr.length - 1));
  const sliced = raw.slice(0, maxLines).map((l) => (l.length > maxCols ? `${l.slice(0, maxCols - 1)}…` : l));
  return {
    lines: sliced,
    hiddenCount: Math.max(0, raw.length - sliced.length),
  };
}

export function ToolItemRow({ tool, expanded = false }: { tool: ToolRunItem; expanded?: boolean }) {
  const isRunning = tool.status === "running";
  const icon = tool.status === "completed" ? "✔" : tool.status === "failed" ? "✖" : "●";
  const color = tool.status === "completed" ? "green" : tool.status === "failed" ? "red" : "cyan";

  const outputPreview = tool.output
    ? getPreviewLines(tool.output, expanded ? 20 : 2)
    : null;

  return (
    <Box flexDirection="column" marginLeft={1}>
      <Box gap={1}>
        {isRunning ? <Spinner color="magenta" /> : <Text color="magenta">●</Text>}
        <Text bold>{tool.title}</Text>
        {tool.detail && (
          <Text dimColor wrap="truncate-end">
            {tool.detail.slice(0, 80)}
          </Text>
        )}
      </Box>
      <Box marginLeft={2} gap={1}>
        <Text dimColor>└─</Text>
        <Text color={color}>{icon}</Text>
        <Text dimColor>
          {tool.status === "completed" ? "Done" : tool.status === "failed" ? "Failed" : "Running"} (
          {formatDuration(tool.startedAt, tool.endedAt)})
        </Text>
      </Box>
      {outputPreview && outputPreview.lines.length > 0 && (
        <Box flexDirection="column" marginLeft={4}>
          {outputPreview.lines.map((line, i) => (
            <Box key={i} gap={1}>
              <Text dimColor>│</Text>
              <Text dimColor wrap="truncate-end">
                {line}
              </Text>
            </Box>
          ))}
          {outputPreview.hiddenCount > 0 && (
            <Box gap={1}>
              <Text dimColor>│</Text>
              <Text dimColor italic>
                … +{outputPreview.hiddenCount} more {outputPreview.hiddenCount === 1 ? "line" : "lines"} (Ctrl+O to {expanded ? "collapse" : "expand"})
              </Text>
            </Box>
          )}
        </Box>
      )}
    </Box>
  );
}

export function MessageView({
  entry,
  expandedDetails = false,
}: {
  entry: TranscriptEntry;
  expandedDetails?: boolean;
}) {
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

  if (entry.kind === "diff") {
    return (
      <Box flexDirection="column" marginBottom={1}>
        <Text bold color="cyan">
          ✦ {entry.title}
        </Text>
        <DiffBlock diff={entry.diff} maxLines={expandedDetails ? 120 : 30} />
      </Box>
    );
  }

  if (entry.kind === "usage") {
    return <UsageCard report={entry.report} openaiUsage={entry.openaiUsage} />;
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
        : entry.provider === "devin"
          ? "✦ Devin"
          : "✦ Kloudia";
  const labelColor =
    entry.provider === "antigravity"
      ? "cyan"
      : entry.provider === "codex"
        ? "green"
        : entry.provider === "devin"
          ? "blue"
          : "magenta";
  const rendered = entry.text.trim() ? renderMarkdown(entry.text) : "";
  const thoughtLines = entry.thoughtPreview?.trim()
    ? getPreviewLines(entry.thoughtPreview, 12)
    : null;

  return (
    <Box flexDirection="column" marginBottom={1}>
      {thoughtLines && thoughtLines.lines.length > 0 && (
        <Box flexDirection="column" marginBottom={1} marginLeft={1}>
          {expandedDetails ? (
            <>
              <Text dimColor italic>
                ▾ Thinking (Ctrl+O to collapse)
              </Text>
              {thoughtLines.lines.map((line, idx) => (
                <Box key={idx} marginLeft={2} gap={1}>
                  <Text dimColor>│</Text>
                  <Text dimColor italic wrap="truncate-end">
                    {line}
                  </Text>
                </Box>
              ))}
              {thoughtLines.hiddenCount > 0 && (
                <Box marginLeft={2} gap={1}>
                  <Text dimColor>│</Text>
                  <Text dimColor italic>
                    … +{thoughtLines.hiddenCount} more lines
                  </Text>
                </Box>
              )}
            </>
          ) : (
            <Text dimColor italic>
              ▸ Thinking trace ({thoughtLines.lines.length + thoughtLines.hiddenCount} lines · Ctrl+O to expand)
            </Text>
          )}
        </Box>
      )}
      {entry.tools.length > 0 && (
        <Box flexDirection="column" marginBottom={rendered ? 1 : 0}>
          {entry.tools.map((tool) => (
            <ToolItemRow key={tool.id} tool={tool} expanded={expandedDetails} />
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
