import { spawnSync } from "child_process";

export interface ExtractedCodeBlock {
  lang: string;
  code: string;
  preview: string;
}

export function extractCodeBlocks(markdown: string): ExtractedCodeBlock[] {
  const blocks: ExtractedCodeBlock[] = [];
  const regex = /```([^\n`]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(markdown)) !== null) {
    const lang = (match[1] || "text").trim();
    const code = (match[2] || "").replace(/\n$/, "");
    if (!code.trim()) continue;
    const firstLine =
      code
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean) || "";
    blocks.push({
      lang,
      code,
      preview: firstLine.length > 52 ? `${firstLine.slice(0, 51)}…` : firstLine,
    });
  }
  return blocks;
}

export function copyToClipboard(text: string): boolean {
  const candidates: Array<[string, string[]]> =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : process.platform === "win32"
        ? [["clip", []]]
        : [
            ["wl-copy", []],
            ["xclip", ["-selection", "clipboard"]],
            ["xsel", ["--clipboard", "--input"]],
          ];

  for (const [cmd, args] of candidates) {
    try {
      // Ignore stdout/stderr so background clipboard helpers (e.g. xclip) don't hold pipes open and hang
      const res = spawnSync(cmd, args, {
        input: text,
        encoding: "utf-8",
        stdio: ["pipe", "ignore", "ignore"],
        timeout: 3000,
      });
      if (!res.error && res.status === 0) return true;
    } catch {}
  }
  return false;
}

export function getGitModifiedFiles(cwd: string = process.cwd()): string[] {
  try {
    const res = spawnSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf-8",
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (res.error || res.status !== 0) return [];
    const files: string[] = [];
    for (const line of (res.stdout || "").split("\n")) {
      if (line.length < 4) continue;
      let filePath = line.slice(3).trim();
      if (filePath.includes(" -> ")) {
        filePath = filePath.split(" -> ").pop()?.trim() || filePath;
      }
      if (filePath) files.push(filePath);
    }
    return files;
  } catch {
    return [];
  }
}

export function getGitDiffOutput(
  cwd: string = process.cwd(),
  stagedOnly: boolean = false
): { raw: string; source: string } {
  try {
    const opts = { cwd, encoding: "utf-8" as const, timeout: 5000, maxBuffer: 2 * 1024 * 1024 };
    if (stagedOnly) {
      const staged = spawnSync("git", ["diff", "--cached"], opts);
      return { raw: staged.stdout || "", source: "Staged Git Diff" };
    }
    const unstaged = spawnSync("git", ["diff"], opts);
    if ((unstaged.stdout || "").trim()) {
      return { raw: unstaged.stdout || "", source: "Working Tree Git Diff" };
    }
    const staged = spawnSync("git", ["diff", "--cached"], opts);
    if ((staged.stdout || "").trim()) {
      return { raw: staged.stdout || "", source: "Staged Git Diff" };
    }
    return { raw: "", source: "Git Diff" };
  } catch {
    return { raw: "", source: "Git Diff" };
  }
}
