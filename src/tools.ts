import { confirm, select } from "@clack/prompts";
import { readFile, writeFile } from "fs/promises";
import { execSync, spawn, spawnSync } from "child_process";
import { createInterface } from "node:readline";
import { startToolProgress, stopToolProgress } from "./ui";
import { loadSkillContent } from "./skills";
import { buildSimpleDiff, type DiffSummary } from "./tui/diff";
import type { PermissionRequestPayload } from "./tui/types";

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
  extra?: { diff?: DiffSummary; command?: string }
): Promise<boolean> {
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

export async function confirmTestRun(command: string): Promise<boolean> {
  if (!customPermissionHandler && !process.stdin.isTTY) return false;
  const allowed = await askPermission(`test ${command}`);
  if (!customPermissionHandler) stopToolProgress();
  return allowed;
}

async function searchCode(query: string, glob?: string): Promise<string> {
  if (typeof query !== "string" || !query.trim()) return "Error: provide a search pattern.";
  const flags = ["--no-config", "--line-number", "--with-filename", "--color=never",
    "--max-columns=240", "--max-columns-preview"];
  if (glob) flags.push("--glob", glob);
  const child = spawn("rg", [...flags, "--", query, "."], { stdio: ["ignore", "pipe", "pipe"] });
  const matches: string[] = [];
  let errorText = "";
  let truncated = false;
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
    child.on("error", error => resolve(`Error starting ripgrep (rg): ${error.message}`));
    child.on("close", code => {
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

export async function executeTool(name: string, args: Record<string, any>, runSubAgent?: (prompt: string, role?: string) => Promise<string>): Promise<string> {
  try {
    switch (name) {
      case "search_code": return searchCode(args.query, args.glob);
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
        if (!(await askPermission(`write_file ${args.path}`, { diff }))) return "Permission denied by user.";
        await writeFile(args.path, args.content, "utf-8");
        return `Successfully wrote to ${args.path}`;
      }
      case "edit_file": {
        const diff = buildSimpleDiff(String(args.oldString ?? ""), String(args.newString ?? ""), args.path);
        if (!(await askPermission(`edit_file ${args.path}`, { diff }))) return "Permission denied by user.";
        const text = await readFile(args.path, "utf-8");
        if (!text.includes(args.oldString)) return "Error: oldString not found";
        const updated = text.replace(args.oldString, args.newString);
        await writeFile(args.path, updated, "utf-8");
        return `Successfully edited ${args.path}`;
      }
      case "ls": {
        const target = args.path || ".";
        const res = execSync(`ls -la "${target}"`, { encoding: "utf-8" });
        return res;
      }
      case "cd": {
        process.chdir(args.path);
        return `Changed directory to ${process.cwd()}`;
      }
      case "bash": {
        if (!(await askPermission(`bash: ${args.command}`, { command: String(args.command ?? "") }))) {
          return "Permission denied by user.";
        }
        const proc = spawnSync("sh", ["-c", args.command], {
          encoding: "utf-8",
          timeout: 60000,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, PAGER: "cat", GIT_PAGER: "cat", TERM: "dumb" },
        });
        if (proc.error) {
          if ((proc.error as any).code === "ETIMEDOUT") {
            return "Error: Command execution timed out after 60 seconds. Long-running servers or interactive commands cannot be run synchronously.";
          }
          return `Command error: ${proc.error.message}`;
        }
        const stdout = proc.stdout || "";
        const stderr = proc.stderr || "";
        return stderr ? `${stdout}\nSTDERR:\n${stderr}` : stdout;
      }
      case "git": {
        const proc = spawnSync("git", args.args || [], {
          encoding: "utf-8",
          timeout: 60000,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, GIT_PAGER: "cat", PAGER: "cat", TERM: "dumb" },
        });
        if (proc.error) {
          if ((proc.error as any).code === "ETIMEDOUT") {
            return "Error: Git command timed out after 60 seconds.";
          }
          return `Git error: ${proc.error.message}`;
        }
        return proc.stdout || proc.stderr || "";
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
