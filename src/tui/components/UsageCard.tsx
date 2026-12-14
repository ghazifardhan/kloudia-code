import React from "react";
import { Box, Text } from "ink";
import {
  formatResetCountdown,
  getAcpProviderDisplayName,
  renderGraphicBar,
  type AcpUsageReport,
} from "../../acp-client";

export interface UsageCardProps {
  report?: AcpUsageReport;
  openaiUsage?: {
    model: string;
    usedTokens: number;
    maxTokens: number;
  };
}

function quotaColor(pctRemaining: number): "green" | "yellow" | "red" {
  if (pctRemaining >= 50) return "green";
  if (pctRemaining >= 20) return "yellow";
  return "red";
}

function usageColor(pctUsed: number): "green" | "yellow" | "red" {
  if (pctUsed >= 85) return "red";
  if (pctUsed >= 60) return "yellow";
  return "green";
}

function cleanBucketLabel(name: string): string {
  return name.replace(/\s+Remaining$/i, "").trim();
}

export function UsageCard({ report, openaiUsage }: UsageCardProps) {
  if (!report && openaiUsage) {
    const ratio = openaiUsage.maxTokens > 0 ? openaiUsage.usedTokens / openaiUsage.maxTokens : 0;
    const { bar, pct } = renderGraphicBar(ratio, 24);
    const color = usageColor(pct);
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
          <Text bold color="magenta">
            ✦ OpenAI Session Usage
          </Text>
          <Text dimColor>{openaiUsage.model}</Text>
        </Box>

        <Box marginTop={1} gap={1}>
          <Text dimColor>{"Context Window".padEnd(16)}</Text>
          <Text color={color}>{bar}</Text>
          <Text bold color={color}>
            {String(pct).padStart(3)}%
          </Text>
          <Text dimColor>
            ({openaiUsage.usedTokens.toLocaleString()} / {openaiUsage.maxTokens.toLocaleString()} tokens)
          </Text>
        </Box>

        <Box marginTop={1}>
          <Text dimColor>
            Tip: Run /usage antigravity, /usage codex, or /usage devin to inspect ACP quota.
          </Text>
        </Box>
      </Box>
    );
  }

  if (!report) return null;

  const borderColor =
    report.provider === "codex"
      ? "green"
      : report.provider === "devin"
        ? "blue"
        : "cyan";
  const providerLabel = getAcpProviderDisplayName(report.provider);
  const accountSummary = [report.account.email, report.account.tier].filter(Boolean).join(" · ");

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={borderColor}
      paddingX={2}
      paddingY={0}
      marginBottom={1}
    >
      <Box justifyContent="space-between" gap={2}>
        <Text bold color={borderColor}>
          ✦ {providerLabel} ACP Usage
        </Text>
        {report.model && (
          <Text color="white" bold wrap="truncate-end">
            {report.model}
          </Text>
        )}
      </Box>

      {accountSummary && (
        <Box gap={1}>
          <Text dimColor>Account</Text>
          <Text color="white">{accountSummary}</Text>
        </Box>
      )}

      {report.quotaGroups && report.quotaGroups.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {report.quotaGroups.map((group, gIdx) => (
            <Box key={group.name + gIdx} flexDirection="column" marginBottom={gIdx < report.quotaGroups!.length - 1 ? 1 : 0}>
              <Box gap={1}>
                <Text bold color="white">
                  {group.name}
                </Text>
                {group.description && (
                  <Text dimColor wrap="truncate-end">
                    · {group.description}
                  </Text>
                )}
              </Box>
              {group.buckets.map((bucket) => {
                const { bar, pct } = renderGraphicBar(bucket.remainingFraction, 24);
                const barColor = quotaColor(pct);
                const label = cleanBucketLabel(bucket.name).padEnd(16);
                const reset = formatResetCountdown(bucket.resetTime, bucket.description);
                return (
                  <Box key={bucket.id} gap={1} marginLeft={1}>
                    <Text color="white">{label}</Text>
                    <Text color={barColor}>{bar}</Text>
                    <Text bold color={barColor}>
                      {String(pct).padStart(3)}%
                    </Text>
                    <Text dimColor>left</Text>
                    {reset && <Text dimColor>· ↻ {reset}</Text>}
                  </Box>
                );
              })}
            </Box>
          ))}
        </Box>
      )}

      {!report.quotaGroups?.length && report.quotaText && (
        <Box marginTop={1}>
          <Text>{report.quotaText}</Text>
        </Box>
      )}

      {!report.quotaGroups?.length && !report.quotaText && report.quotaError && (
        <Box marginTop={1} gap={1}>
          <Text color="yellow">⚠</Text>
          <Text color="yellow">{report.quotaError}</Text>
        </Box>
      )}

      {report.contextUsage && (
        <Box marginTop={1} gap={1}>
          {(() => {
            const { used, size, cost } = report.contextUsage;
            const ratio = size > 0 ? used / size : 0;
            const { bar, pct } = renderGraphicBar(ratio, 20);
            const color = usageColor(pct);
            const costStr =
              cost && typeof cost.amount === "number"
                ? ` · $${cost.amount.toFixed(4)}`
                : "";
            return (
              <>
                <Text dimColor>{"Session Context".padEnd(16)}</Text>
                <Text color={color}>{bar}</Text>
                <Text bold color={color}>
                  {String(pct).padStart(3)}%
                </Text>
                <Text dimColor>
                  ({used.toLocaleString()} / {size.toLocaleString()} tokens{costStr})
                </Text>
              </>
            );
          })()}
        </Box>
      )}

      {(report.lastTurnUsage || report.totalTurnTokens > 0) && (
        <Box marginTop={0} gap={1}>
          <Text dimColor>Tokens</Text>
          <Text dimColor>
            {[
              typeof report.lastTurnUsage?.inputTokens === "number"
                ? `in ${report.lastTurnUsage.inputTokens.toLocaleString()}`
                : null,
              typeof report.lastTurnUsage?.outputTokens === "number"
                ? `out ${report.lastTurnUsage.outputTokens.toLocaleString()}`
                : null,
              typeof report.lastTurnUsage?.cachedReadTokens === "number"
                ? `cached ${report.lastTurnUsage.cachedReadTokens.toLocaleString()}`
                : null,
              typeof report.lastTurnUsage?.thoughtTokens === "number"
                ? `thought ${report.lastTurnUsage.thoughtTokens.toLocaleString()}`
                : null,
              report.totalTurnTokens > 0
                ? `session total ${report.totalTurnTokens.toLocaleString()}`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </Box>
      )}
    </Box>
  );
}
