import { join } from "path";
import { open, stat } from "fs/promises";
import { realpathSync } from "fs";

const MAX_MEMORY_FILE_BYTES = 32 * 1024;
const MAX_TOTAL_MEMORY_CHARS = 48_000;

async function readBoundedMemoryFile(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    const toRead = Math.min(info.size, MAX_MEMORY_FILE_BYTES);
    const handle = await open(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(toRead);
      let offset = 0;
      while (offset < toRead) {
        const { bytesRead } = await handle.read(buf, offset, toRead - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const text = (offset === toRead ? buf : buf.subarray(0, offset)).toString("utf-8").trim();
      if (!text) return null;
      if (info.size > MAX_MEMORY_FILE_BYTES) {
        return `${text}\n\n... [Memory truncated at ${MAX_MEMORY_FILE_BYTES.toLocaleString()} bytes]`;
      }
      return text;
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

export async function loadProjectMemory(): Promise<string> {
  const cwd = process.cwd();
  const memoryCandidates = [
    join(cwd, ".kloudia", "MEMORY.md"),
    join(cwd, "CLAUDE.md"),
    join(cwd, "AGENTS.md"),
  ];

  const seenRealPaths = new Set<string>();
  const sections: string[] = [];
  let usedChars = 0;

  for (const candidate of memoryCandidates) {
    if (usedChars >= MAX_TOTAL_MEMORY_CHARS) break;
    try {
      const real = realpathSync(candidate);
      if (seenRealPaths.has(real)) continue;
      seenRealPaths.add(real);
    } catch {
      continue;
    }

    const text = await readBoundedMemoryFile(candidate);
    if (!text) continue;
    const remaining = MAX_TOTAL_MEMORY_CHARS - usedChars;
    const bounded = text.length > remaining ? `${text.slice(0, remaining)}\n... [Memory budget reached]` : text;
    usedChars += bounded.length;
    sections.push(`\nProject Memory (${candidate}):\n${bounded}`);
  }

  return sections.join("\n");
}
