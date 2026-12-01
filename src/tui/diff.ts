export interface DiffLine {
  kind: "header" | "hunk" | "add" | "remove" | "context";
  text: string;
}

export interface DiffSummary {
  path?: string;
  lines: DiffLine[];
  added: number;
  removed: number;
}

export function buildSimpleDiff(oldText: string, newText: string, filePath?: string): DiffSummary {
  const oldLines = oldText ? oldText.replace(/\r\n/g, "\n").split("\n") : [];
  const newLines = newText ? newText.replace(/\r\n/g, "\n").split("\n") : [];

  // Trim shared prefix/suffix for compact, readable preview
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }

  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--;
    endNew--;
  }

  const lines: DiffLine[] = [];
  if (filePath) {
    lines.push({ kind: "header", text: filePath });
  }

  const contextBeforeStart = Math.max(0, start - 1);
  for (let i = contextBeforeStart; i < start; i++) {
    lines.push({ kind: "context", text: ` ${oldLines[i] ?? ""}` });
  }

  let removed = 0;
  for (let i = start; i <= endOld; i++) {
    lines.push({ kind: "remove", text: `-${oldLines[i] ?? ""}` });
    removed++;
  }

  let added = 0;
  for (let i = start; i <= endNew; i++) {
    lines.push({ kind: "add", text: `+${newLines[i] ?? ""}` });
    added++;
  }

  const contextAfterEnd = Math.min(oldLines.length - 1, endOld + 1);
  for (let i = endOld + 1; i <= contextAfterEnd; i++) {
    lines.push({ kind: "context", text: ` ${oldLines[i] ?? ""}` });
  }

  return { path: filePath, lines, added, removed };
}

export function parseUnifiedDiff(rawDiff: string): DiffSummary {
  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;

  for (const rawLine of rawDiff.replace(/\r\n/g, "\n").split("\n")) {
    if (rawLine.startsWith("diff --git ")) {
      const match = rawLine.match(/b\/(.+)$/);
      lines.push({ kind: "header", text: match ? match[1]! : rawLine });
    } else if (rawLine.startsWith("index ") || rawLine.startsWith("--- ") || rawLine.startsWith("+++ ")) {
      continue;
    } else if (rawLine.startsWith("@@")) {
      lines.push({ kind: "hunk", text: rawLine });
    } else if (rawLine.startsWith("+")) {
      added++;
      lines.push({ kind: "add", text: rawLine });
    } else if (rawLine.startsWith("-")) {
      removed++;
      lines.push({ kind: "remove", text: rawLine });
    } else if (rawLine.length > 0) {
      lines.push({ kind: "context", text: rawLine });
    }
  }

  return { lines, added, removed };
}
