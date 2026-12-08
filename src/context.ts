import { open, readdir, stat } from "fs/promises";
import path from "path";

export const MAX_TAGGED_FILE_BYTES = 128 * 1024; // 128 KB per text file
export const MAX_TOTAL_TAGGED_CHARS = 240_000; // ~60K tokens total budget
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per image
const BINARY_SAMPLE_BYTES = 8192;

const taggedFiles: Set<string> = new Set();

export function addTaggedFile(filePath: string): string {
  const resolved = path.resolve(process.cwd(), filePath);
  taggedFiles.add(resolved);
  return resolved;
}

export function setTaggedFiles(filePaths: string[]): void {
  taggedFiles.clear();
  for (const p of filePaths) {
    if (typeof p === "string" && p.trim()) {
      taggedFiles.add(path.resolve(process.cwd(), p));
    }
  }
}

export function removeTaggedFile(filePath: string): boolean {
  const resolved = path.resolve(process.cwd(), filePath);
  return taggedFiles.delete(resolved);
}

export function getTaggedFiles(): string[] {
  return Array.from(taggedFiles);
}

export function clearTaggedFiles(): void {
  taggedFiles.clear();
}

const imageExtensions = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

export function isImageFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return imageExtensions.has(ext);
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, BINARY_SAMPLE_BYTES);
  if (len === 0) return false;
  let controlCount = 0;
  for (let i = 0; i < len; i++) {
    const byte = buf[i]!;
    if (byte === 0) return true;
    if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13 && byte !== 12 && byte !== 8) {
      controlCount++;
    }
  }
  return controlCount / len > 0.3;
}

async function readBoundedBytes(filePath: string, maxBytes: number): Promise<{ buffer: Buffer; totalSize: number }> {
  const info = await stat(filePath);
  if (!info.isFile()) {
    throw new Error("Path is not a regular file.");
  }
  const toRead = Math.min(info.size, maxBytes);
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buffer, offset, toRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return {
      buffer: offset === toRead ? buffer : buffer.subarray(0, offset),
      totalSize: info.size,
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface TaggedFileReadResult {
  kind: "text" | "image";
  content: string;
  mimeType?: string;
  truncated?: boolean;
  totalBytes?: number;
}

export async function readSafeTaggedFile(
  filePath: string,
  maxBytes: number = MAX_TAGGED_FILE_BYTES
): Promise<TaggedFileReadResult> {
  const resolved = path.resolve(process.cwd(), filePath);
  if (isImageFile(resolved)) {
    const info = await stat(resolved);
    if (!info.isFile()) {
      throw new Error("Path is not a regular file.");
    }
    if (info.size > MAX_IMAGE_BYTES) {
      throw new Error(`Image exceeds ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB limit.`);
    }
    const { buffer } = await readBoundedBytes(resolved, MAX_IMAGE_BYTES);
    const ext = path.extname(resolved).toLowerCase().replace(".", "");
    const mimeType = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
    return {
      kind: "image",
      mimeType,
      content: buffer.toString("base64"),
      totalBytes: info.size,
    };
  }

  const { buffer, totalSize } = await readBoundedBytes(resolved, maxBytes);
  if (isBinaryBuffer(buffer)) {
    throw new Error("Binary file cannot be attached as text context.");
  }

  const text = buffer.toString("utf-8");
  const truncated = totalSize > maxBytes;
  return {
    kind: "text",
    content: truncated
      ? `${text}\n\n... [Truncated by Kloudia Context Guard: showing ${buffer.length.toLocaleString()} of ${totalSize.toLocaleString()} bytes] ...`
      : text,
    truncated,
    totalBytes: totalSize,
  };
}

export async function tryAddTaggedFile(
  filePath: string
): Promise<{ ok: boolean; path?: string; reason?: string }> {
  const trimmed = filePath.trim();
  if (!trimmed) return { ok: false, reason: "Empty file path." };
  const resolved = path.resolve(process.cwd(), trimmed);
  try {
    const info = await stat(resolved);
    if (!info.isFile()) {
      return { ok: false, reason: "Not a regular file." };
    }
    if (isImageFile(resolved)) {
      if (info.size > MAX_IMAGE_BYTES) {
        return { ok: false, reason: `Image exceeds ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB limit.` };
      }
    } else {
      const { buffer } = await readBoundedBytes(resolved, BINARY_SAMPLE_BYTES);
      if (isBinaryBuffer(buffer)) {
        return { ok: false, reason: "Binary file cannot be tagged as text context." };
      }
    }
    taggedFiles.add(resolved);
    return { ok: true, path: resolved };
  } catch (err: any) {
    return { ok: false, reason: err?.message || "File not accessible." };
  }
}

export async function fileToDataUri(filePath: string): Promise<string> {
  const result = await readSafeTaggedFile(filePath);
  if (result.kind !== "image" || !result.mimeType) {
    throw new Error(`Not an image file: ${filePath}`);
  }
  return `data:${result.mimeType};base64,${result.content}`;
}

export async function buildTaggedFilesContext(): Promise<string> {
  if (taggedFiles.size === 0) return "";

  let context = "\n# Tagged Context Files\n";
  context += "The user has explicitly tagged the following files to be attached to your context:\n\n";
  let usedChars = 0;

  for (const filePath of taggedFiles) {
    if (isImageFile(filePath)) continue;
    const relativePath = path.relative(process.cwd(), filePath);
    if (usedChars >= MAX_TOTAL_TAGGED_CHARS) {
      context += `[Skipped ${relativePath}: tagged context character budget (${MAX_TOTAL_TAGGED_CHARS.toLocaleString()} chars) reached]\n\n`;
      continue;
    }
    try {
      const res = await readSafeTaggedFile(filePath, MAX_TAGGED_FILE_BYTES);
      const remaining = MAX_TOTAL_TAGGED_CHARS - usedChars;
      const snippet =
        res.content.length > remaining
          ? `${res.content.slice(0, Math.max(0, remaining))}\n... [Truncated due to total tagged context budget] ...`
          : res.content;
      usedChars += snippet.length;
      context += `\`\`\`${relativePath}\n${snippet}\n\`\`\`\n\n`;
    } catch (err: any) {
      context += `[Error reading tagged file ${relativePath}: ${err.message}]\n\n`;
    }
  }

  return context;
}

const ignoredDirs = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".kloudia",
  ".gemini",
  "bin",
  "coverage",
  ".cache",
  "target",
  "venv",
  ".venv",
  "__pycache__",
  "vendor",
]);

const MAX_PROJECT_FILES = 5000;

export async function listProjectFiles(
  dir: string = process.cwd(),
  depth: number = 0,
  results: string[] = []
): Promise<string[]> {
  if (depth > 4 || results.length >= MAX_PROJECT_FILES) return results;
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= MAX_PROJECT_FILES) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") && entry.name !== ".env") continue;
      if (entry.isDirectory()) {
        if (ignoredDirs.has(entry.name)) continue;
        await listProjectFiles(path.join(dir, entry.name), depth + 1, results);
      } else if (entry.isFile()) {
        const rel = path.relative(process.cwd(), path.join(dir, entry.name));
        results.push(rel);
      }
    }
  } catch {}
  return results;
}
