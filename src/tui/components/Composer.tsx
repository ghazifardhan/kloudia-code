import React, { useMemo, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import fuzzy from "fuzzy";

export interface SlashCommandItem {
  value: string;
  description: string;
}

export interface ComposerProps {
  commands: SlashCommandItem[];
  projectFiles: string[];
  history: string[];
  disabled?: boolean;
  isStreaming?: boolean;
  placeholder?: string;
  onSubmit: (value: string) => void;
  onExit: () => void;
  onToggleMode?: () => void;
  onOpenPalette?: () => void;
  onToggleDetails?: () => void;
  onEscape?: () => void;
  onCancelStream?: () => void;
}

interface AutocompleteItem {
  value: string;
  label: string;
  description?: string;
  kind: "command" | "file";
}

export function Composer({
  commands,
  projectFiles,
  history,
  disabled = false,
  isStreaming = false,
  placeholder,
  onSubmit,
  onExit,
  onToggleMode,
  onOpenPalette,
  onToggleDetails,
  onEscape,
  onCancelStream,
}: ComposerProps) {
  const [lines, setLines] = useState<string[]>([""]);
  const [cursorLine, setCursorLine] = useState(0);
  const [cursorCol, setCursorCol] = useState(0);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [suggestionIdx, setSuggestionIdx] = useState(0);
  const lastCtrlCAtRef = useRef<number>(0);

  const currentLine = lines[cursorLine] ?? "";

  const suggestions = useMemo<AutocompleteItem[]>(() => {
    if (disabled) return [];

    // Slash command completion on first line
    if (lines.length === 1 && currentLine.startsWith("/") && !currentLine.includes(" ")) {
      const query = currentLine;
      const matches =
        query === "/"
          ? commands
          : fuzzy.filter(query, commands, { extract: (c) => c.value }).map((r) => r.original);
      return matches.slice(0, 6).map((c) => ({
        value: c.value,
        label: c.value,
        description: c.description,
        kind: "command" as const,
      }));
    }

    // @file completion anywhere on current line before cursor
    const textBeforeCursor = currentLine.slice(0, cursorCol);
    const atMatch = textBeforeCursor.match(/@([^\s@]*)$/);
    if (atMatch) {
      const query = atMatch[1] ?? "";
      const matches = query
        ? fuzzy.filter(query, projectFiles).map((r) => r.string)
        : projectFiles;
      return matches.slice(0, 6).map((f) => ({
        value: f,
        label: `@${f}`,
        kind: "file" as const,
      }));
    }

    return [];
  }, [disabled, lines.length, currentLine, cursorCol, commands, projectFiles]);

  const safeSuggestionIdx = Math.min(suggestionIdx, Math.max(0, suggestions.length - 1));

  const applySuggestion = (item: AutocompleteItem, submitIfCommand: boolean) => {
    if (item.kind === "command") {
      if (submitIfCommand) {
        setLines([""]);
        setCursorLine(0);
        setCursorCol(0);
        setHistoryIdx(-1);
        setSuggestionIdx(0);
        onSubmit(item.value);
      } else {
        setLines([item.value + " "]);
        setCursorLine(0);
        setCursorCol(item.value.length + 1);
        setSuggestionIdx(0);
      }
      return;
    }

    const before = currentLine.slice(0, cursorCol);
    const after = currentLine.slice(cursorCol);
    const replacedBefore = before.replace(/@([^\s@]*)$/, `@${item.value} `);
    const nextLines = [...lines];
    nextLines[cursorLine] = replacedBefore + after;
    setLines(nextLines);
    setCursorCol(replacedBefore.length);
    setSuggestionIdx(0);
  };

  useInput(
    (input, key) => {
      if (disabled) return;

      if (key.ctrl && input === "c") {
        const hasText = lines.some((l) => l.length > 0);
        if (hasText) {
          setLines([""]);
          setCursorLine(0);
          setCursorCol(0);
          setHistoryIdx(-1);
          setSuggestionIdx(0);
        } else if (isStreaming && onCancelStream) {
          const now = Date.now();
          if (now - lastCtrlCAtRef.current < 1500) {
            onExit();
          } else {
            lastCtrlCAtRef.current = now;
            onCancelStream();
          }
        } else {
          onExit();
        }
        return;
      }

      // Global TUI shortcuts
      if (key.tab && key.shift) {
        onToggleMode?.();
        return;
      }
      if (key.ctrl && input === "p") {
        onOpenPalette?.();
        return;
      }
      if (key.ctrl && input === "o") {
        onToggleDetails?.();
        return;
      }
      if (key.escape) {
        onEscape?.();
        return;
      }

      // Ctrl+J / Shift+Enter inserts newline
      if ((key.ctrl && input === "j") || (key.return && key.shift) || input === "\n") {
        const curr = lines[cursorLine] ?? "";
        const nextLines = [...lines];
        nextLines[cursorLine] = curr.slice(0, cursorCol);
        nextLines.splice(cursorLine + 1, 0, curr.slice(cursorCol));
        setLines(nextLines);
        setCursorLine(cursorLine + 1);
        setCursorCol(0);
        return;
      }

      // Autocomplete navigation
      if (suggestions.length > 0) {
        if (key.upArrow) {
          setSuggestionIdx((prev) => (prev - 1 + suggestions.length) % suggestions.length);
          return;
        }
        if (key.downArrow) {
          setSuggestionIdx((prev) => (prev + 1) % suggestions.length);
          return;
        }
        if (key.tab) {
          const picked = suggestions[safeSuggestionIdx];
          if (picked) applySuggestion(picked, false);
          return;
        }
        if (key.return) {
          const picked = suggestions[safeSuggestionIdx];
          if (picked) {
            if (picked.kind === "command" && currentLine !== picked.value) {
              applySuggestion(picked, true);
              return;
            }
            if (picked.kind === "file") {
              applySuggestion(picked, false);
              return;
            }
          }
        }
      }

      if (key.return) {
        const text = lines.join("\n").trim();
        if (!text) return;
        setLines([""]);
        setCursorLine(0);
        setCursorCol(0);
        setHistoryIdx(-1);
        setSuggestionIdx(0);
        onSubmit(text);
        return;
      }

      if (key.upArrow) {
        if (cursorLine > 0) {
          const prevLine = lines[cursorLine - 1] ?? "";
          setCursorLine(cursorLine - 1);
          setCursorCol(Math.min(cursorCol, prevLine.length));
        } else if (history.length > 0) {
          const nextIdx = Math.min(historyIdx + 1, history.length - 1);
          const entry = history[history.length - 1 - nextIdx];
          if (entry !== undefined) {
            const split = entry.split("\n");
            setLines(split);
            setCursorLine(split.length - 1);
            setCursorCol((split[split.length - 1] ?? "").length);
            setHistoryIdx(nextIdx);
          }
        }
        return;
      }

      if (key.downArrow) {
        if (cursorLine < lines.length - 1) {
          const nextLine = lines[cursorLine + 1] ?? "";
          setCursorLine(cursorLine + 1);
          setCursorCol(Math.min(cursorCol, nextLine.length));
        } else if (historyIdx >= 0) {
          const nextIdx = historyIdx - 1;
          if (nextIdx < 0) {
            setLines([""]);
            setCursorLine(0);
            setCursorCol(0);
            setHistoryIdx(-1);
          } else {
            const entry = history[history.length - 1 - nextIdx];
            if (entry !== undefined) {
              const split = entry.split("\n");
              setLines(split);
              setCursorLine(split.length - 1);
              setCursorCol((split[split.length - 1] ?? "").length);
              setHistoryIdx(nextIdx);
            }
          }
        }
        return;
      }

      if (key.leftArrow) {
        if (cursorCol > 0) {
          setCursorCol(cursorCol - 1);
        } else if (cursorLine > 0) {
          const prevLine = lines[cursorLine - 1] ?? "";
          setCursorLine(cursorLine - 1);
          setCursorCol(prevLine.length);
        }
        return;
      }

      if (key.rightArrow) {
        if (cursorCol < currentLine.length) {
          setCursorCol(cursorCol + 1);
        } else if (cursorLine < lines.length - 1) {
          setCursorLine(cursorLine + 1);
          setCursorCol(0);
        }
        return;
      }

      if (key.ctrl && input === "a") {
        setCursorCol(0);
        return;
      }
      if (key.ctrl && input === "e") {
        setCursorCol(currentLine.length);
        return;
      }
      if (key.ctrl && input === "u") {
        const nextLines = [...lines];
        nextLines[cursorLine] = currentLine.slice(cursorCol);
        setLines(nextLines);
        setCursorCol(0);
        return;
      }
      if (key.ctrl && input === "k") {
        const hasText = lines.some((l) => l.length > 0);
        if (!hasText && onOpenPalette) {
          onOpenPalette();
          return;
        }
        const nextLines = [...lines];
        nextLines[cursorLine] = currentLine.slice(0, cursorCol);
        setLines(nextLines);
        return;
      }
      if (key.ctrl && input === "w") {
        const before = currentLine.slice(0, cursorCol);
        const trimmedBefore = before.replace(/\S+\s*$/, "");
        const nextLines = [...lines];
        nextLines[cursorLine] = trimmedBefore + currentLine.slice(cursorCol);
        setLines(nextLines);
        setCursorCol(trimmedBefore.length);
        return;
      }

      if (key.backspace || key.delete) {
        if (cursorCol > 0) {
          const nextLines = [...lines];
          nextLines[cursorLine] =
            currentLine.slice(0, cursorCol - 1) + currentLine.slice(cursorCol);
          setLines(nextLines);
          setCursorCol(cursorCol - 1);
          setSuggestionIdx(0);
        } else if (cursorLine > 0) {
          const prevLine = lines[cursorLine - 1] ?? "";
          const nextLines = [...lines];
          nextLines[cursorLine - 1] = prevLine + currentLine;
          nextLines.splice(cursorLine, 1);
          setLines(nextLines);
          setCursorLine(cursorLine - 1);
          setCursorCol(prevLine.length);
          setSuggestionIdx(0);
        }
        return;
      }

      // Printable text (including fast-typed text+Enter coalescing and multi-line paste)
      if (!key.ctrl && !key.meta && input) {
        if (
          !input.includes("\n") &&
          input.endsWith("\r") &&
          input.indexOf("\r") === input.length - 1
        ) {
          const typed = input.slice(0, -1);
          const nextLines = [...lines];
          nextLines[cursorLine] =
            currentLine.slice(0, cursorCol) + typed + currentLine.slice(cursorCol);
          const fullText = nextLines.join("\n").trim();
          if (fullText) {
            setLines([""]);
            setCursorLine(0);
            setCursorCol(0);
            setHistoryIdx(-1);
            setSuggestionIdx(0);
            onSubmit(fullText);
          }
          return;
        }

        const sanitized = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        if (sanitized.includes("\n")) {
          const parts = sanitized.split("\n");
          const before = currentLine.slice(0, cursorCol);
          const after = currentLine.slice(cursorCol);
          const nextLines = [...lines];
          const inserted = [
            before + (parts[0] ?? ""),
            ...parts.slice(1, -1),
            (parts[parts.length - 1] ?? "") + after,
          ];
          nextLines.splice(cursorLine, 1, ...inserted);
          setLines(nextLines);
          setCursorLine(cursorLine + inserted.length - 1);
          setCursorCol((parts[parts.length - 1] ?? "").length);
        } else {
          const nextLines = [...lines];
          nextLines[cursorLine] =
            currentLine.slice(0, cursorCol) + sanitized + currentLine.slice(cursorCol);
          setLines(nextLines);
          setCursorCol(cursorCol + sanitized.length);
        }
        setSuggestionIdx(0);
      }
    },
    { isActive: !disabled }
  );

  const isEmpty = lines.length === 1 && lines[0] === "";
  const effectivePlaceholder =
    placeholder ||
    (isStreaming
      ? "Type a follow-up prompt to queue while working..."
      : "Ask anything, / for commands, @ to tag files...");
  const borderColor = disabled ? "gray" : isStreaming ? "cyan" : "magenta";

  return (
    <Box flexDirection="column">
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={borderColor}
        paddingX={1}
      >
        {isEmpty ? (
          <Box>
            <Text bold color={borderColor}>
              ❯{" "}
            </Text>
            {!disabled && <Text inverse> </Text>}
            <Text dimColor>{disabled ? "Working..." : effectivePlaceholder}</Text>
          </Box>
        ) : (
          lines.map((line, idx) => {
            const prefix = idx === 0 ? "❯ " : "  ";
            if (idx !== cursorLine || disabled) {
              return (
                <Box key={idx}>
                  <Text bold color={disabled ? "gray" : "magenta"}>
                    {prefix}
                  </Text>
                  <Text>{line}</Text>
                </Box>
              );
            }

            const before = line.slice(0, cursorCol);
            const atCursor = line[cursorCol] ?? " ";
            const after = line.slice(cursorCol + 1);

            return (
              <Box key={idx}>
                <Text bold color="magenta">
                  {prefix}
                </Text>
                <Text>{before}</Text>
                <Text inverse>{atCursor}</Text>
                <Text>{after}</Text>
              </Box>
            );
          })
        )}
      </Box>

      {suggestions.length > 0 && (
        <Box flexDirection="column" paddingX={2} marginBottom={0}>
          {suggestions.map((item, idx) => {
            const active = idx === safeSuggestionIdx;
            return (
              <Box key={`${item.kind}-${item.value}`} gap={2}>
                <Text color={active ? "cyan" : "gray"} bold={active}>
                  {active ? "▸" : " "} {item.label.padEnd(20)}
                </Text>
                {item.description && <Text dimColor>{item.description}</Text>}
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}
