import { confirm, select } from "@clack/prompts";
import { readFile, writeFile } from "fs/promises";
import { spawn } from "child_process";
import { createInterface } from "node:readline";
import { startToolProgress, stopToolProgress } from "./ui";
import { loadSkillContent } from "./skills";
import { buildSimpleDiff, type DiffSummary } from "./tui/diff";
import type { PermissionRequestPayload } from "./tui/types";

interface RunProcessResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  error?: Error;
}

function killProcessTree(child: ReturnType<typeof spawn>, sig: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, sig);
      return;
    }
  } catch {}
  try {
    child.kill(sig);
  } catch {}
}

export async function runProcessAsync(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    timeoutMs?: number;
    maxBytes?: number;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<RunProcessResult> {
  const timeoutMs = options.timeoutMs ?? 60000;
  const maxBytes = options.maxBytes ?? 512 * 1024;

  if (options.signal?.aborted) {
    return {
      stdout: "",
      stderr: "",
      code: null,
      timedOut: false,
      aborted: true,
      truncated: false,
    };
  }

  return await new Promise<RunProcessResult>((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: options.env ?? process.env,
    });

    let stdout = "";
    let stderr = "";
    let totalBytes = 0;
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let settled = false;
    let forceKillTimer: NodeJS.Timeout | undefined;

    const finish = (code: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, code, timedOut, aborted, truncated, error });
    };

    const terminate = () => {
      killProcessTree(child, "SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          killProcessTree(child, "SIGKILL");
        }, 400);
        forceKillTimer.unref?.();
      }
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timeoutTimer.unref?.();

    options.signal?.addEventListener("abort", onAbort, { once: true });

    const appendChunk = (target: "stdout" | "stderr", chunk: Buffer) => {
      if (truncated) return;
      const remaining = maxBytes - totalBytes;
      if (remaining <= 0) {
        truncated = true;
        terminate();
        return;
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      totalBytes += slice.length;
      const text = slice.toString("utf-8");
      if (target === "stdout") stdout += text;
      else stderr += text;
      if (chunk.length > remaining) {
        truncated = true;
        terminate();
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => appendChunk("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => appendChunk("stderr", chunk));
    child.on("error", (err) => finish(null, err));
    child.on("close", (code) => finish(code));
  });
}

let alwaysAllowMap: Set<string> = new Set();
let customPermissionHandler: ((req: PermissionRequestPayload) => Promise<string>) | null = null;

export function setToolPermissionHandler(
  handler: ((req: PermissionRequestPayload) => Promise<string>) | null
): void {
  customPermissionHandler = handler;
}

export function resetPermissions(): void {
  alwaysAllowMap.clear();
}

async function askPermission(
  action: string,
  extra?: { diff?: DiffSummary; command?: string },
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) return false;
  const isAcpMode = process.argv[2] === "acp" || process.argv[2] === "--acp";
  if (isAcpMode) return true; // In ACP mode inside Zed, auto-allow or let ACP client handle permissions

  const baseAction = action.split(" ")[0] || action;
  if (alwaysAllowMap.has(baseAction)) return true;

  if (customPermissionHandler) {
    const decision = await customPermissionHandler({
      title: action,
      diff: extra?.diff,
      command: extra?.command,
      options: [
        { optionId: "yes", name: "Yes, allow once", kind: "allow_once" },
        { optionId: "always", name: "Always allow for this session", kind: "allow_always" },
        { optionId: "no", name: "No, deny", kind: "reject_once" },
      ],
    });
    if (signal?.aborted) return false;
    if (decision === "always") {
      alwaysAllowMap.add(baseAction);
      return true;
    }
    return decision === "yes";
  }

  stopToolProgress();

  const decision = await select({
    message: `[SAFETY] Allow action: ${action}?`,
    options: [
      { value: "yes", label: "Yes, allow once" },
      { value: "always", label: "Always allow for this session" },
      { value: "no", label: "No, deny" },
    ],
  });

  if (decision === "always") {
    alwaysAllowMap.add(baseAction);
    startToolProgress(`Executing ${action}...`);
    return true;
  }

  const allowed = decision === "yes";
  if (allowed) {
    startToolProgress(`Executing ${action}...`);
  }
  return allowed;
}

export async function confirmTestRun(command: string, signal?: AbortSignal): Promise<boolean> {
  if (!customPermissionHandler && !process.stdin.isTTY) return false;
  const allowed = await askPermission(`test ${command}`, undefined, signal);
  if (!customPermissionHandler) stopToolProgress();
  return allowed;
}

async function searchCode(query: string, glob?: string, signal?: AbortSignal): Promise<string> {
  if (typeof query !== "string" || !query.trim()) return "Error: provide a search pattern.";
  if (signal?.aborted) return "Search cancelled by user.";
  const flags = ["--no-config", "--line-number", "--with-filename", "--color=never",
    "--max-columns=240", "--max-columns-preview"];
  if (glob) flags.push("--glob", glob);
  const child = spawn("rg", [...flags, "--", query, "."], { stdio: ["ignore", "pipe", "pipe"] });
  const matches: string[] = [];
  let errorText = "";
  let truncated = false;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    child.kill();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  child.stderr.on("data", chunk => { errorText = (errorText + chunk).slice(0, 1000); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", line => {
    if (matches.length < 50) matches.push(line);
    else if (!truncated) {
      truncated = true;
      child.kill();
    }
  });
  return await new Promise(resolve => {
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      lines.close();
    };
    child.on("error", error => {
      cleanup();
      resolve(`Error starting ripgrep (rg): ${error.message}`);
    });
    child.on("close", code => {
      cleanup();
      if (aborted) return resolve("Search cancelled by user.");
      if (truncated) matches.push("[First 50 matches shown. Narrow your pattern or glob.]");
      else if (code === 1) return resolve("No matches.");
      else if (code !== 0) return resolve(`Error searching code: ${errorText.trim() || code}`);
      resolve(matches.join("\n"));
    });
  });
}

export const toolsDefinition = [
  {
    type: "function" as const,
    function: {
      name: "search_code",
      description: "Find a regex in project files with ripgrep. Returns matching paths, line numbers and excerpts.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" }, glob: { type: "string", description: "Optional file glob" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_file",
      description: "Read contents of a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "write_file",
      description: "Write content to a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "edit_file",
      description: "Replace target string with new string in a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" } },
        required: ["path", "oldString", "newString"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "bash",
      description: "Execute bash command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "ls",
      description: "List directory contents",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "cd",
      description: "Change working directory",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "git",
      description: "Run git subcommand",
      parameters: {
        type: "object",
        properties: { args: { type: "array", items: { type: "string" } } },
        required: ["args"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "task",
      description: "Delegate sub-task to isolated sub-agent",
      parameters: {
        type: "object",
        properties: { prompt: { type: "string" }, role: { type: "string" } },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "skill",
      description: "Load instructions of a specific skill",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },
  },
];

export async function executeTool(
  name: string,
  args: Record<string, any>,
  runSubAgent?: (prompt: string, role?: string) => Promise<string>,
  signal?: AbortSignal
): Promise<string> {
  try {
    if (signal?.aborted) {
      return "Command cancelled by user.";
    }
    switch (name) {
      case "search_code": return await searchCode(args.query, args.glob, signal);
      case "read_file": {
        const filePath = args.path || args.file || args.filename || args.filePath || args.target;
        if (!filePath) return "Error: path argument is required for read_file";
        try {
          return await readFile(filePath, "utf-8");
        } catch (e: any) {
          return `Error reading file ${filePath}: ${e.message}`;
        }
      }
      case "write_file": {
        let existing = "";
        try {
          existing = await readFile(args.path, "utf-8");
        } catch {}
        const diff = buildSimpleDiff(existing, String(args.content ?? ""), args.path);
        if (!(await askPermission(`write_file ${args.path}`, { diff }, signal))) return "Permission denied by user.";
        await writeFile(args.path, args.content, "utf-8");
        return `Successfully wrote to ${args.path}`;
      }
      case "edit_file": {
        const diff = buildSimpleDiff(String(args.oldString ?? ""), String(args.newString ?? ""), args.path);
        if (!(await askPermission(`edit_file ${args.path}`, { diff }, signal))) return "Permission denied by user.";
        const text = await readFile(args.path, "utf-8");
        if (!text.includes(args.oldString)) return "Error: oldString not found";
        const updated = text.replace(args.oldString, args.newString);
        await writeFile(args.path, updated, "utf-8");
        return `Successfully edited ${args.path}`;
      }
      case "ls": {
        const target = args.path || ".";
        const proc = await runProcessAsync("ls", ["-la", String(target)], {
          timeoutMs: 15000,
          signal,
        });
        if (proc.aborted) return "Command cancelled by user.";
        if (proc.timedOut) return "Error: Directory listing timed out after 15 seconds.";
        if (proc.error) return `Error listing directory: ${proc.error.message}`;
        return proc.stdout || proc.stderr || "";
      }
      case "cd": {
        process.chdir(args.path);
        return `Changed directory to ${process.cwd()}`;
      }
      case "bash": {
        if (!(await askPermission(`bash: ${args.command}`, { command: String(args.command ?? "") }, signal))) {
          return "Permission denied by user.";
        }
        const proc = await runProcessAsync("sh", ["-c", String(args.command ?? "")], {
          timeoutMs: 60000,
          signal,
          env: { ...process.env, PAGER: "cat", GIT_PAGER: "cat", TERM: "dumb" },
        });
        if (proc.aborted) {
          return "Command cancelled by user.";
        }
        if (proc.timedOut) {
          return "Error: Command execution timed out after 60 seconds. Long-running servers or interactive commands cannot be run synchronously.";
        }
        if (proc.error) {
          return `Command error: ${proc.error.message}`;
        }
        const suffix = proc.truncated ? "\n[Output truncated at 512 KB]" : "";
        return (proc.stderr ? `${proc.stdout}\nSTDERR:\n${proc.stderr}` : proc.stdout) + suffix;
      }
      case "git": {
        const proc = await runProcessAsync("git", Array.isArray(args.args) ? args.args.map(String) : [], {
          timeoutMs: 60000,
          signal,
          env: { ...process.env, GIT_PAGER: "cat", PAGER: "cat", TERM: "dumb" },
        });
        if (proc.aborted) {
          return "Git command cancelled by user.";
        }
        if (proc.timedOut) {
          return "Error: Git command timed out after 60 seconds.";
        }
        if (proc.error) {
          return `Git error: ${proc.error.message}`;
        }
        const suffix = proc.truncated ? "\n[Output truncated at 512 KB]" : "";
        return (proc.stdout || proc.stderr || "") + suffix;
      }
      case "task": {
        if (!runSubAgent) return "Task delegation handler unavailable";
        return await runSubAgent(args.prompt, args.role);
      }
      case "skill": {
        const content = await loadSkillContent(args.name);
        if (!content) return `Skill '${args.name}' not found.`;
        return `Skill content for '${args.name}':\n${content}`;
      }
      default:
        return `Unknown tool: ${name}`;
    }
  } catch (err: any) {
    return `Tool error (${name}): ${err.message}`;
  }
}
