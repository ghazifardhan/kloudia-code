import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";

const SPARKLE_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

const THINKING_PHRASES = [
  "Thinking…",
  "Mapping the codebase…",
  "Connecting the dots…",
  "Untangling logic…",
  "Checking edge cases…",
  "Brewing a clean solution…",
  "Synthesizing context…",
  "Tracing dependencies…",
  "Reviewing the blueprint…",
  "Reading between the lines…",
  "Tuning the gears…",
  "Polishing details…",
  "Weaving thoughts together…",
  "Crunching syntax…",
];

const TOOL_PHRASES = [
  "Working through tools…",
  "Inspecting workspace…",
  "Gathering signals…",
  "Verifying changes…",
];

export interface ThinkingShimmerProps {
  text?: string;
  color?: string;
  hasRunningTools?: boolean;
  maxWidth?: number;
}

export function ThinkingShimmer({
  text,
  color = "cyan",
  hasRunningTools = false,
  maxWidth = 64,
}: ThinkingShimmerProps) {
  const [tick, setTick] = useState(0);
  const [phraseIndex, setPhraseIndex] = useState(() =>
    Math.floor(Math.random() * THINKING_PHRASES.length)
  );

  useEffect(() => {
    const animTimer = setInterval(() => {
      setTick((t) => t + 1);
    }, 85);
    return () => clearInterval(animTimer);
  }, []);

  useEffect(() => {
    if (text) return;
    const phraseTimer = setInterval(() => {
      setPhraseIndex((idx) => idx + 1);
    }, 2800);
    return () => clearInterval(phraseTimer);
  }, [text]);

  const pool = hasRunningTools ? TOOL_PHRASES : THINKING_PHRASES;
  const rawLabel = (text && text.trim()) || pool[phraseIndex % pool.length] || "Thinking…";
  const label =
    rawLabel.length > maxWidth ? `${rawLabel.slice(0, Math.max(8, maxWidth - 1))}…` : rawLabel;

  const glyph = SPARKLE_FRAMES[tick % SPARKLE_FRAMES.length];

  // Sweep shimmer highlight smoothly from -4 to label.length + 4
  const span = label.length + 10;
  const pos = (tick % span) - 4;

  const leftStart = Math.max(0, pos - 2);
  const peakStart = Math.max(0, pos);
  const peakEnd = Math.min(label.length, Math.max(peakStart, pos + 2));
  const rightEnd = Math.min(label.length, Math.max(peakEnd, pos + 4));

  const before = label.slice(0, Math.min(leftStart, label.length));
  const leftShoulder = label.slice(Math.min(leftStart, label.length), Math.min(peakStart, label.length));
  const peak = label.slice(Math.min(peakStart, label.length), peakEnd);
  const rightShoulder = label.slice(peakEnd, rightEnd);
  const after = label.slice(rightEnd);

  return (
    <Box gap={1}>
      <Text bold color={color}>
        {glyph}
      </Text>
      <Text>
        {before && <Text dimColor>{before}</Text>}
        {leftShoulder && <Text color={color}>{leftShoulder}</Text>}
        {peak && (
          <Text bold color="white">
            {peak}
          </Text>
        )}
        {rightShoulder && <Text color={color}>{rightShoulder}</Text>}
        {after && <Text dimColor>{after}</Text>}
      </Text>
    </Box>
  );
}
