import { execFile } from "child_process";
import { promisify } from "util";
import { readFile, stat } from "fs/promises";
import { existsSync } from "fs";
import pc from "picocolors";
import { runSubAgent } from "./agent";
import { startToolProgress, stopToolProgress, renderMarkdown } from "./ui";

const execFileAsync = promisify(execFile);

async function runGitDiff(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["diff", ...args], {
      encoding: "utf-8",
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout.trim();
  } catch {
    return "";
  }
}

export async function fetchCodeDiffOrContent(target?: string): Promise<{ title: string; content: string }> {
  if (!target || target.trim() === "") {
    let diff = await runGitDiff(["HEAD"]);
    if (!diff) {
      diff = await runGitDiff(["HEAD~1"]);
    }
    if (diff) {
      return { title: "Git Diff (Uncommitted / Recent)", content: diff };
    }
  } else if (existsSync(target)) {
    try {
      const stats = await stat(target);
      if (stats.isFile()) {
        const text = await readFile(target, "utf-8");
        return { title: `File: ${target}`, content: text };
      }
    } catch {}
  } else {
    const diff = await runGitDiff([target]);
    if (diff) {
      return { title: `Git Diff (${target})`, content: diff };
    }
  }

  return { title: "Target", content: "No code diff or content found to review." };
}

export async function runCodeReview(
  target?: string,
  options: { signal?: AbortSignal; silentConsole?: boolean } = {}
): Promise<string> {
  const { signal, silentConsole = false } = options;
  const { title, content } = await fetchCodeDiffOrContent(target);

  if (content === "No code diff or content found to review.") {
    return pc.yellow("No changes or file content found to review.");
  }

  if (!silentConsole) {
    console.log(`\n${pc.bold(pc.magenta("✦ Kloudia Code Review"))} ${pc.gray(`[${title}]`)}\n`);
    startToolProgress("Standards Auditor", "Checking bugs, security & type-safety");
  }
  const standardsTask = runSubAgent(
    `Perform a rigorous Standards Code Review on the following code/diff. Focus on:
1. Potential bugs, edge cases, and runtime exceptions.
2. Security vulnerabilities and data exposure risks.
3. Type safety, resource leaks, and performance bottlenecks.

Code/Diff:
\`\`\`
${content.slice(0, 15000)}
\`\`\`
Keep the report concise, structured with Markdown headings and bullet points.`,
    "Standards Auditor",
    signal
  );

  if (!silentConsole) {
    startToolProgress("Architecture Auditor", "Checking conventions & modularity");
  }
  const architectureTask = runSubAgent(
    `Perform a rigorous Architecture & Conventions Review on the following code/diff. Focus on:
1. Adherence to project conventions, naming styles, and cleanliness.
2. Code modularity, abstraction quality, and maintainability.
3. Recommendations for refactoring or simplification.

Code/Diff:
\`\`\`
${content.slice(0, 15000)}
\`\`\`
Keep the report concise, structured with Markdown headings and bullet points.`,
    "Architecture Auditor",
    signal
  );

  let standardsReport: string;
  let architectureReport: string;
  try {
    [standardsReport, architectureReport] = await Promise.all([standardsTask, architectureTask]);
    if (!silentConsole) {
      stopToolProgress("Code Review", "", true);
    }
  } catch (err) {
    if (!silentConsole) {
      stopToolProgress("Code Review", "", false);
    }
    throw err;
  }

  const fullReport = `
## 🛡️ Standards & Quality Audit
${standardsReport}

---

## 📐 Architecture & Conventions Audit
${architectureReport}
`;

  return renderMarkdown(fullReport);
}
