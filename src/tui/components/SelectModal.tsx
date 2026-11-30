import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import fuzzy from "fuzzy";

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  isCurrent?: boolean;
}

export interface SelectModalProps {
  title: string;
  subtitle?: string;
  options: SelectOption[];
  searchable?: boolean;
  onSelect: (value: string) => void;
  onCancel: () => void;
}

const MAX_VISIBLE = 10;

export function SelectModal({
  title,
  subtitle,
  options,
  searchable = true,
  onSelect,
  onCancel,
}: SelectModalProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(() => {
    const currIdx = options.findIndex((o) => o.isCurrent);
    return currIdx >= 0 ? currIdx : 0;
  });

  const filtered = useMemo(() => {
    if (!query.trim()) return options;
    return fuzzy
      .filter(query, options, {
        extract: (o) => `${o.label} ${o.value} ${o.description || ""}`,
      })
      .map((r) => r.original);
  }, [query, options]);

  const safeIndex = Math.min(selectedIndex, Math.max(0, filtered.length - 1));

  const windowStart = Math.max(
    0,
    Math.min(safeIndex - Math.floor(MAX_VISIBLE / 2), Math.max(0, filtered.length - MAX_VISIBLE))
  );
  const visible = filtered.slice(windowStart, windowStart + MAX_VISIBLE);

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      onCancel();
      return;
    }
    if (key.upArrow) {
      setSelectedIndex((prev) =>
        filtered.length === 0 ? 0 : (prev - 1 + filtered.length) % filtered.length
      );
      return;
    }
    if (key.downArrow) {
      setSelectedIndex((prev) =>
        filtered.length === 0 ? 0 : (prev + 1) % filtered.length
      );
      return;
    }
    if (key.return) {
      const picked = filtered[safeIndex];
      if (picked) onSelect(picked.value);
      return;
    }
    if (searchable) {
      if (key.backspace || key.delete) {
        setQuery((q) => q.slice(0, -1));
        setSelectedIndex(0);
        return;
      }
      if (!key.ctrl && !key.meta && input && !/[\r\n\t\x00-\x1f\x7f]/.test(input)) {
        setQuery((q) => q + input);
        setSelectedIndex(0);
      }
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
          {title}
        </Text>
        <Text dimColor>
          {filtered.length}/{options.length}
        </Text>
      </Box>
      {subtitle && <Text dimColor>{subtitle}</Text>}

      {searchable && (
        <Box marginTop={1}>
          <Text dimColor>Filter: </Text>
          <Text color="white">{query || ""}</Text>
          <Text color="cyan">█</Text>
        </Box>
      )}

      <Box flexDirection="column" marginTop={1}>
        {visible.length === 0 ? (
          <Text dimColor>No matching options.</Text>
        ) : (
          visible.map((opt, idx) => {
            const actualIndex = windowStart + idx;
            const active = actualIndex === safeIndex;
            return (
              <Box key={opt.value} gap={1}>
                <Text color={active ? "cyan" : undefined} bold={active}>
                  {active ? "▸" : " "}
                </Text>
                <Text color={opt.isCurrent ? "green" : undefined}>
                  {opt.isCurrent ? "●" : " "}
                </Text>
                <Text color={active ? "cyan" : "white"} bold={active}>
                  {opt.label}
                </Text>
                {opt.description && <Text dimColor>— {opt.description}</Text>}
              </Box>
            );
          })
        )}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>
          ↑↓ navigate · Enter select · {searchable ? "type to filter · " : ""}Esc cancel
        </Text>
      </Box>
    </Box>
  );
}
