import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { PermissionRequestPayload } from "../types";
import { DiffBlock } from "./DiffBlock";

export interface PermissionPromptProps {
  request: PermissionRequestPayload;
  onResolve: (optionId: string) => void;
}

export function PermissionPrompt({ request, onResolve }: PermissionPromptProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const options = request.options;

  useInput((input, key) => {
    if (key.upArrow) {
      setSelectedIndex((prev) => (prev - 1 + options.length) % options.length);
      return;
    }
    if (key.downArrow) {
      setSelectedIndex((prev) => (prev + 1) % options.length);
      return;
    }
    if (key.return) {
      const opt = options[selectedIndex];
      if (opt) onResolve(opt.optionId);
      return;
    }
    if (key.escape || (key.ctrl && input === "c") || input === "n" || input === "N") {
      const reject =
        options.find((o) => o.kind === "reject_once" || o.kind === "reject_always") ||
        options[options.length - 1];
      if (reject) onResolve(reject.optionId);
      return;
    }
    if (input === "y" || input === "Y") {
      const allowOnce =
        options.find((o) => o.kind === "allow_once") || options[0];
      if (allowOnce) onResolve(allowOnce.optionId);
      return;
    }
    if (input === "a" || input === "A") {
      const allowAlways = options.find((o) => o.kind === "allow_always");
      if (allowAlways) onResolve(allowAlways.optionId);
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={2}
      paddingY={1}
      marginY={0}
    >
      <Text bold color="yellow">
        ⚠ Permission Required
      </Text>
      <Box marginTop={0} gap={1}>
        <Text dimColor>Action:</Text>
        <Text bold color="white">
          {request.title}
        </Text>
      </Box>
      {request.detail && <Text dimColor>Kind: {request.detail}</Text>}

      {request.command && (
        <Box marginTop={1} paddingX={1} borderStyle="single" borderColor="gray">
          <Text color="cyan">$ {request.command}</Text>
        </Box>
      )}

      {request.diff && request.diff.lines.length > 0 && (
        <Box marginTop={1} flexDirection="column">
          <DiffBlock diff={request.diff} maxLines={14} />
        </Box>
      )}

      <Box flexDirection="column" marginTop={1}>
        {options.map((opt, idx) => {
          const active = idx === selectedIndex;
          return (
            <Box key={opt.optionId} gap={1}>
              <Text color={active ? "cyan" : undefined} bold={active}>
                {active ? "▸" : " "} {opt.name}
              </Text>
            </Box>
          );
        })}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>
          ↑↓ select · Enter confirm · y allow once · a always · n/Esc deny
        </Text>
      </Box>
    </Box>
  );
}
