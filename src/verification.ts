import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import { promisify } from "node:util";
import { confirmTestRun } from "./tools";

const run = promisify(execFile);

async function gitPaths(root: string, args: string[]): Promise<string[]> {
  const { stdout } = await run("git", args, { cwd: root, maxBuffer: 16 * 1024 * 1024, timeout: 10000 });
  return stdout.split("\0").filter(Boolean);
}

export async function snapshotChanges(root: string): Promise<Map<string, string> | undefined> {
  try {
    const rows = await gitPaths(root, ["status", "--porcelain=v1", "--no-renames", "-z", "-uall"]);
    const snapshot = new Map<string, string>();
    // Bound concurrent filesystem operations in large, dirty worktrees.
    for (let offset = 0; offset < rows.length; offset += 32) {
      await Promise.all(rows.slice(offset, offset + 32).map(async row => {
        const file = row.slice(3);
        const stat = await lstat(join(root, file), { bigint: true }).catch(() => undefined);
        snapshot.set(file, `${row.slice(0, 2)}:${stat?.ctimeNs}:${stat?.size}`);
      }));
    }
    return snapshot;
  } catch {
    return undefined;
  }
}

interface TestCommand {
  cwd: string;
  program: string;
  args: string[];
}

const jsTest = /\.(?:spec|test)\.[cm]?[jt]sx?$/;
const sourceExtension = /\.[cm]?[jt]sx?$/;

async function relatedTests(root: string, changed: string[]): Promise<TestCommand[]> {
  const files = new Set(await gitPaths(root, ["ls-files", "-co", "--exclude-standard", "-z"]));
  const tests = [...files].filter(file => jsTest.test(file) && existsSync(join(root, file)));
  const python = [...files].filter(file => /^(test_.*|.*_test)\.py$/.test(basename(file)) && existsSync(join(root, file)));
  const goPackages = new Set([...files].filter(file => file.endsWith("_test.go") && existsSync(join(root, file))).map(file => dirname(file)));
  const packageDir = (file: string) => {
    let dir = dirname(file);
    while (dir !== "." && !files.has(join(dir, "package.json"))) dir = dirname(dir);
    return dir;
  };
  const groups = new Map<string, Set<string>>();
  const goDirs = new Set<string>();
  const pythonTests = new Set<string>();
  for (const source of changed) {
    if (source.endsWith(".go") && goPackages.has(dirname(source))) {
      goDirs.add(dirname(source));
    }
    if (source.endsWith(".py")) {
      const stem = basename(source, ".py");
      for (const file of python) {
        if (file === source ||
            basename(file) === `test_${stem}.py` || basename(file) === `${stem}_test.py`) pythonTests.add(file);
      }
    }
    if (!sourceExtension.test(source)) continue;
    const dir = packageDir(source);
    const stem = basename(source, extname(source));
    for (const test of tests) {
      if (test !== source && basename(test).replace(jsTest, "") !== stem) continue;
      if (packageDir(test) !== dir) continue;
      if (!groups.has(dir)) groups.set(dir, new Set());
      groups.get(dir)!.add("./" + relative(dir, test));
    }
  }
  const commands: TestCommand[] = [];
  for (const [dir, matches] of groups) {
    const cwd = join(root, dir);
    const manifest = JSON.parse(await readFile(join(cwd, "package.json"), "utf8").catch(() => "{}"));
    const script = manifest.scripts?.test || "";
    const args = [...matches].sort();
    if (/^vitest(?:\s+run)?$/.test(script)) commands.push({ cwd, program: "npm", args: ["test", "--", ...(script === "vitest" ? ["--run"] : []), ...args] });
    else if (/^jest$/.test(script)) commands.push({ cwd, program: "npm", args: ["test", "--", "--runInBand", "--runTestsByPath", ...args] });
    else if (script === "bun test" || (!script && (files.has("bun.lock") || files.has("bun.lockb")))) {
      commands.push({ cwd, program: "bun", args: ["test", ...args] });
    } else if (script === "node --test" || (!script && args.every(f => /\.[cm]?js$/.test(f)))) {
      commands.push({ cwd, program: "node", args: ["--test", ...args] });
    }
  }
  for (const dir of goDirs) commands.push({ cwd: join(root, dir), program: "go", args: ["test", "."] });
  if (pythonTests.size) commands.push({ cwd: root, program: "python3", args: ["-m", "pytest", ...[...pythonTests].map(f => "./" + f)] });
  return commands;
}

export async function verifyChanges(root: string, files: string[], signal?: AbortSignal) {
  const reports: string[] = [];
  let failed = false;
  try {
    for (const command of await relatedTests(root, files)) {
      signal?.throwIfAborted();
      const label = [command.program, ...command.args].map(s => /^[\w./-]+$/.test(s) ? s : JSON.stringify(s)).join(" ");
      const display = command.cwd === root ? label : `(${relative(root, command.cwd)}) ${label}`;
      if (!(await confirmTestRun(display, signal))) {
        reports.push(`Skipped ${display} (requires approval).`);
        continue;
      }
      try {
        await run(command.program, command.args, { cwd: command.cwd, signal, timeout: 60000, maxBuffer: 2 * 1024 * 1024 });
        reports.push(`PASS ${display}`);
      } catch (error: any) {
        signal?.throwIfAborted();
        failed = true;
        const detail = [error.stdout, error.stderr].filter(Boolean).join("\n").trim() || error.message;
        reports.push(`FAIL ${display}\n${detail.slice(-1200)}`);
      }
    }
  } catch (error: any) {
    failed = true;
    reports.push(signal?.aborted ? "Test verification cancelled." : `Verification error: ${error.message}`);
  }
  return { report: reports.join("\n") || "No related test command found.", failed };
}
