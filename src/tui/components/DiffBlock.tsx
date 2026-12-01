import React from "react";
import { Box, Text } from "ink";
import type { DiffSummary } from "../diff";

export function DiffBlock({
  diff,
  maxLines = 14,
}: {
  diff: DiffSummary;
  maxLines?: number;
}) {
  const shown = diff.lines.slice(0, maxLines);
  const remaining = Math.max(0, diff.lines.length - shown.length);

  return (
    <Box flexDirection="column" marginTop={0}>
      <Box gap={1}>
        {diff.path && (
          <Text bold color="cyan" wrap="truncate-end">
            {diff.path}
          </Text>
        )}
        <Text color="green">+{diff.added}</Text>
        <Text color="red">-{diff.removed}</Text>
      </Box>
      <Box flexDirection="column" marginLeft={1}>
        {shown.map((line, idx) => {
          if (line.kind === "header") {
            return (
              <Text key={idx} bold color="cyan" wrap="truncate-end">
                ─ {line.text}
              </Text>
            );
          }
          if (line.kind === "hunk") {
            return (
              <Text key={idx} color="blue" dimColor wrap="truncate-end">
                {line.text}
              </Text>
            );
          }
          if (line.kind === "add") {
            return (
              <Text key={idx} color="green" wrap="truncate-end">
                {line.text}
              </Text>
            );
          }
          if (line.kind === "remove") {
            return (
              <Text key={idx} color="red" wrap="truncate-end">
                {line.text}
              </Text>
            );
          }
          return (
            <Text key={idx} dimColor wrap="truncate-end">
              {line.text}
            </Text>
          );
        })}
        {remaining > 0 && (
          <Text dimColor italic>
            … +{remaining} more diff {remaining === 1 ? "line" : "lines"}
          </Text>
        )}
      </Box>
    </Box>
  );
}
