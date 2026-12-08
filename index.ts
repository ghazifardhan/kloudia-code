#!/usr/bin/env node
import pc from "picocolors";
import { runCliTurn } from "./src/turn";
import { createSessionId, getSessionWorkspace, listSessions, loadSessionRecord } from "./src/session";
import { setTaggedFiles } from "./src/context";
import { loadSettings, type ProviderType } from "./src/settings";
import { runCodeReview } from "./src/review";
import { startAcpServer } from "./src/acp";
import { AcpAgentClient, formatAcpUsageReport, type AcpProviderId } from "./src/acp-client";
import { setupZedIntegration } from "./src/zed";
import { startInkTui, restoreTerminalState } from "./src/tui/start";
import pkg from "./package.json";

async function main() {
  const args = process.argv.slice(2);

  if (args[0] === "acp" || args[0] === "--acp") {
    await startAcpServer();
    return;
  }

  if (args[0] === "setup" && (args[1] === "zed" || args[1] === "--editor")) {
    await setupZedIntegration();
    process.exit(0);
  }

  if (args[0] === "review") {
    const target = args[1];
    const report = await runCodeReview(target);
    console.log(report);
    process.exit(0);
  }

  if (args[0] === "login") {
    let targetProvider: AcpProviderId = "antigravity";
    let methodArg: string | undefined;
    if (args[1] === "codex" || args[1] === "antigravity") {
      targetProvider = args[1];
      methodArg = args[2];
    } else {
      methodArg = args[1];
    }
    const acpClient = new AcpAgentClient(targetProvider);
    try {
      await acpClient.login(methodArg);
    } catch (err: any) {
      console.error(pc.red(`Login failed: ${err.message}`));
      process.exit(1);
    } finally {
      await acpClient.close();
    }
    process.exit(0);
  }

  if (args[0] === "usage") {
    const settings = await loadSettings();
    const argProvider = args[1]?.toLowerCase();
    const targetProvider: AcpProviderId =
      argProvider === "codex" || argProvider === "antigravity"
        ? argProvider
        : settings.provider === "codex"
          ? "codex"
          : "antigravity";
    const acpClient = new AcpAgentClient(targetProvider);
    try {
      const report = await acpClient.getUsageReport();
      console.log(`\n${formatAcpUsageReport(report)}\n`);
    } catch (err: any) {
      console.error(pc.red(`Usage check failed: ${err.message}`));
      process.exit(1);
    } finally {
      await acpClient.close();
    }
    process.exit(0);
  }

  if (args[0] === "sessions" || args[0] === "session:list") {
    const sessions = await listSessions();
    console.log(pc.bold(pc.magenta("\nSaved Sessions:")));
    sessions.forEach((s) => console.log(`  ${pc.yellow("•")} ${pc.bold(s.id)} ${pc.gray(`(${s.updatedAt})`)}`));
    console.log();
    process.exit(0);
  }

  let cliProvider: ProviderType | undefined;
  const providerIdx = args.findIndex((a) => a === "--provider" || a === "-p");
  if (providerIdx !== -1 && args[providerIdx + 1]) {
    const val = args[providerIdx + 1];
    if (val === "openai" || val === "antigravity" || val === "codex") {
      cliProvider = val;
    }
    args.splice(providerIdx, 2);
  }

  let cliModel: string | undefined;
  const modelIdx = args.findIndex((a) => a === "--model" || a === "-m");
  if (modelIdx !== -1 && args[modelIdx + 1]) {
    cliModel = args[modelIdx + 1];
    args.splice(modelIdx, 2);
  }

  let sessionId = createSessionId();
  const isNew = args.includes("--new") || args.includes("-n");
  const newIdx = args.findIndex((a) => a === "--new" || a === "-n");
  if (newIdx !== -1) args.splice(newIdx, 1);

  const resumeIdx = args.findIndex((a) => a === "--resume" || a === "-r" || a === "--session" || a === "-s");
  if (resumeIdx !== -1 && args[resumeIdx + 1]) {
    sessionId = args[resumeIdx + 1]!;
    args.splice(resumeIdx, 2);
  } else if (!isNew && args.length === 0) {
    const workspace = getSessionWorkspace();
    const existingSessions = await listSessions();
    sessionId = existingSessions.find((session) => session.workspace === workspace)?.id ?? sessionId;
  }

  const sessionRecord = await loadSessionRecord(sessionId);
  const history = sessionRecord?.messages || [];
  if (sessionRecord?.taggedFiles && sessionRecord.taggedFiles.length > 0) {
    setTaggedFiles(sessionRecord.taggedFiles);
  }
  const settings = await loadSettings();
  const activeProvider: ProviderType = cliProvider || settings.provider || "openai";

  // One-shot non-interactive prompt execution
  if (args.length > 0) {
    const prompt = args.join(" ");
    const client = activeProvider === "openai" ? undefined : new AcpAgentClient(activeProvider);
    try {
      if (client && cliModel) {
        await client.ensureSession("build");
        try { await client.setModel(cliModel, false); } catch {}
      }
      const { failed } = await runCliTurn({ prompt, history, sessionId, client, mode: "build" });
      if (failed) process.exitCode = 1;
    } finally {
      await client?.close();
    }
    process.exit(process.exitCode ?? 0);
  }

  // Interactive Claude Code-style Ink TUI
  await startInkTui({
    version: pkg.version || "1.17.0",
    initialSessionId: sessionId,
    initialHistory: history,
    initialMode: sessionRecord?.mode,
    initialSettings: settings,
    cliProvider,
    cliModel,
  });
  process.exit(0);
}

main().catch((err) => {
  restoreTerminalState();
  console.error(pc.red(`Fatal error: ${err?.message || err}`));
  process.exit(1);
});
