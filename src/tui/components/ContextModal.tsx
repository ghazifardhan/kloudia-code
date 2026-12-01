import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";

export interface ContextModalProps {
  messageCount: number;
  estimatedTokens: number;
  maxTokens: number;
  taggedFiles: string[];
  gitModifiedFiles: string[];
  onToggleTag: (relPath: string) => void;
  onUntag: (relPath: string) => void;
  onClearTags: () => void;
  onCompact: () => void;
  onClose: () => void;
}

interface ContextRow {
  path: string;
  isTagged: boolean;
  isGitModified: boolean;
}

const MAX_VISIBLE = 10;

function renderTokenBar(used: number, max: number, width = 20): { bar: string; pct: number; color: string } {
  const safeMax = Math.max(1, max);
  const ratio = Math.min(1, used / safeMax);
  const pct = Math.round((used / safeMax) * 100);
  const filled = Math.round(ratio * width);
  const bar = "█".repeat(filled) + "░".repeat(Math.max(0, width - filled));
  const color = pct >= 85 ? "red" : pct >= 60 ? "yellow" : "green";
  return { bar, pct, color };
}

export function ContextModal({
  messageCount,
  estimatedTokens,
  maxTokens,
  taggedFiles,
  gitModifiedFiles,
  onToggleTag,
  onUntag,
  onClearTags,
  onCompact,
  onClose,
}: ContextModalProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);

  const rows = useMemo<ContextRow[]>(() => {
    const taggedSet = new Set(taggedFiles);
    const gitSet = new Set(gitModifiedFiles);
    const all = [...taggedFiles, ...gitModifiedFiles.filter((f) => !taggedSet.has(f))];
    return all.map((p) => ({
      path: p,
      isTagged: taggedSet.has(p),
      isGitModified: gitSet.has(p),
    }));
  }, [taggedFiles, gitModifiedFiles]);

  const safeIndex = Math.min(selectedIndex, Math.max(0, rows.length - 1));
  const windowStart = Math.max(
    0,
    Math.min(safeIndex - Math.floor(MAX_VISIBLE / 2), Math.max(0, rows.length - MAX_VISIBLE))
  );
  const visible = rows.slice(windowStart, windowStart + MAX_VISIBLE);
  const tokenMeter = renderTokenBar(estimatedTokens, maxTokens);

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c") || input === "q") {
      onClose();
      return;
    }
    if (key.upArrow && rows.length > 0) {
      setSelectedIndex((prev) => (prev - 1 + rows.length) % rows.length);
      return;
    }
    if (key.downArrow && rows.length > 0) {
      setSelectedIndex((prev) => (prev + 1) % rows.length);
      return;
    }
    if ((key.return || input === " ") && rows.length > 0) {
      const row = rows[safeIndex];
      if (row) onToggleTag(row.path);
      return;
    }
    if ((key.backspace || key.delete || input === "d") && rows.length > 0) {
      const row = rows[safeIndex];
      if (row && row.isTagged) onUntag(row.path);
      return;
    }
    if (input === "c" || input === "C") {
      onClearTags();
      return;
    }
    if (input === "x" || input === "X") {
      onClose();
      onCompact();
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Box justifyContent="space-between">
        <Text bold color="cyan">
          Context Manager
        </Text>
        <Text dimColor>
          {messageCount} {messageCount === 1 ? "message" : "messages"} · {taggedFiles.length} tagged
        </Text>
      </Box>

      <Box marginTop={1} gap={1}>
        <Text dimColor>Tokens:</Text>
        <Text color={tokenMeter.color}>{tokenMeter.bar}</Text>
        <Text bold color={tokenMeter.color}>
          {tokenMeter.pct}%
        </Text>
        <Text dimColor>
          ({estimatedTokens.toLocaleString()} / {maxTokens.toLocaleString()})
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {visible.length === 0 ? (
          <Text dimColor>No tagged or modified files. Use @file or /tag &lt;path&gt; to attach files.</Text>
        ) : (
          visible.map((row, idx) => {
            const actualIndex = windowStart + idx;
            const active = actualIndex === safeIndex;
            return (
              <Box key={row.path} gap={1}>
                <Text color={active ? "cyan" : undefined} bold={active}>
                  {active ? "▸" : " "}
                </Text>
                <Text color={row.isTagged ? "green" : "gray"}>
                  {row.isTagged ? "[✔]" : "[ ]"}
                </Text>
                <Text color={active ? "cyan" : "white"} bold={active} wrap="truncate-end">
                  {row.path}
                </Text>
                {row.isGitModified && <Text color="yellow">(git modified)</Text>}
              </Box>
            );
          })
        )}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>
          ↑↓ navigate · Enter/Space toggle tag · d untag · c clear all · x compact · Esc close
        </Text>
      </Box>
    </Box>
  );
}
