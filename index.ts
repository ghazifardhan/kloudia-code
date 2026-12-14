#!/usr/bin/env node
import pc from "picocolors";
import { runCliTurn } from "./src/turn";
import { createSessionId, getSessionWorkspace, listSessions, loadSessionRecord } from "./src/session";
import { setTaggedFiles } from "./src/context";
import { loadSettings, type ProviderType } from "./src/settings";
import { runCodeReview } from "./src/review";
import { startAcpServer } from "./src/acp";
import { AcpAgentClient, formatAcpUsageReport, type AcpProviderId } from "./src/acp-client";
import { startOpenAiServer, type ServerPermissionMode } from "./src/openai-server";
import {
  clearServeStateIfOwned,
  followServeLogs,
  getServeDaemonStatus,
  getServeLogPath,
  readTailLines,
  startServeDaemon,
  stopServeDaemon,
  writeServeState,
} from "./src/serve-daemon";
import { setupZedIntegration } from "./src/zed";
import { startInkTui, restoreTerminalState } from "./src/tui/start";
import pkg from "./package.json";

async function main() {
  const args = process.argv.slice(2);

  if (args[0] === "acp" || args[0] === "--acp") {
    await startAcpServer();
    return;
  }

  if (args[0] === "serve" || args[0] === "api") {
    const rest = args.slice(1);
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : undefined;
    const optionArgs = sub ? rest.slice(1) : rest;

    if (rest.includes("--help") || rest.includes("-h")) {
      console.log(`
${pc.bold("Usage:")}
  kloudia serve [options]                  Run OpenAI-compatible ACP server in foreground
  kloudia serve start [options]            Start server in background (built-in daemon)
  kloudia serve -d | --daemon [options]    Alias for 'kloudia serve start'
  kloudia serve status                     Show background server status & URL
  kloudia serve stop                       Stop background server
  kloudia serve restart [options]          Restart background server
  kloudia serve logs [-n 50] [-f]          View background server logs

${pc.bold("Options:")}
  --port, -P <port>                Port to listen on (default: 8787 or KLOUDIA_PORT)
  --host, -H <host>                Host to bind (IP, 0.0.0.0, or 'tailscale')
  --provider, -p <provider>        Default ACP provider: devin | codex | antigravity
  --model, -m <model>              Default model ID for the default provider
  --mode <build|plan>              Default ACP session mode (default: build)
  --permission-mode <auto|reject>  ACP tool permission handling (default: auto)
  --api-key <key>                  Optional Bearer token (or KLOUDIA_API_KEY env)
  --daemon, -d                     Run in background
  --help, -h                       Show this help
`);
      process.exit(0);
    }

    if (sub === "status") {
      const status = await getServeDaemonStatus();
      if (!status.running || !status.state) {
        console.log(pc.yellow("\n● Kloudia OpenAI ACP server is not running."));
        console.log(`  ${pc.gray("Logs:")} ${status.logPath}\n`);
        process.exit(0);
      }
      const s = status.state;
      console.log(pc.bold(pc.green("\n● Kloudia OpenAI ACP server is running")));
      console.log(`  ${pc.gray("PID:")}         ${s.pid}`);
      console.log(`  ${pc.gray("Health:")}      ${status.healthy ? pc.green("healthy") : pc.yellow("starting / unreachable")}`);
      console.log(`  ${pc.gray("Base URL:")}    ${pc.cyan(`${s.url}/v1`)}`);
      console.log(`  ${pc.gray("Default ACP:")} ${s.defaultProvider}${s.defaultModel ? ` (${s.defaultModel})` : ""}`);
      console.log(`  ${pc.gray("Permissions:")} ${s.permissionMode}`);
      console.log(`  ${pc.gray("Auth:")}        ${s.hasApiKey ? "Bearer token enabled" : "no auth"}`);
      console.log(`  ${pc.gray("Started:")}     ${s.startedAt}`);
      console.log(`  ${pc.gray("Logs:")}        ${s.logPath}\n`);
      process.exit(0);
    }

    if (sub === "stop") {
      const res = await stopServeDaemon();
      if (res.stopped) {
        console.log(pc.green(`✔ Stopped Kloudia OpenAI ACP server (PID ${res.pid})`));
      } else {
        console.log(pc.yellow("Kloudia OpenAI ACP server is not running."));
      }
      process.exit(0);
    }

    if (sub === "logs") {
      const logPath = getServeLogPath();
      const linesIdx = optionArgs.findIndex((a) => a === "--lines" || a === "-n");
      const linesCount =
        linesIdx !== -1 && optionArgs[linesIdx + 1] ? Number(optionArgs[linesIdx + 1]) || 50 : 50;
      const follow = optionArgs.includes("--follow") || optionArgs.includes("-f");

      if (!follow) {
        const lines = await readTailLines(logPath, linesCount);
        if (lines.length === 0) {
          console.log(pc.gray(`No logs yet at ${logPath}`));
        } else {
          console.log(lines.join("\n"));
        }
        process.exit(0);
      }

      const controller = new AbortController();
      process.once("SIGINT", () => controller.abort());
      process.once("SIGTERM", () => controller.abort());
      await followServeLogs(logPath, linesCount, controller.signal);
      process.exit(0);
    }

    const readFlag = (names: string[]): string | undefined => {
      for (const name of names) {
        const idx = optionArgs.indexOf(name);
        if (idx !== -1 && optionArgs[idx + 1]) {
          return optionArgs[idx + 1];
        }
      }
      return undefined;
    };

    const portStr = readFlag(["--port", "-P"]);
    const port = portStr ? Number(portStr) : undefined;
    if (portStr && (!Number.isInteger(port) || (port as number) < 0 || (port as number) > 65535)) {
      console.error(pc.red(`Invalid port: ${portStr}`));
      process.exit(1);
    }

    const host = readFlag(["--host", "-H"]);
    const providerFlag = readFlag(["--provider", "-p"]);
    let defaultProvider: AcpProviderId | undefined;
    if (providerFlag) {
      if (providerFlag === "devin" || providerFlag === "codex" || providerFlag === "antigravity") {
        defaultProvider = providerFlag;
      } else {
        console.error(pc.red(`Invalid ACP provider '${providerFlag}'. Use: devin | codex | antigravity`));
        process.exit(1);
      }
    }

    const defaultModel = readFlag(["--model", "-m"]);
    const modeFlag = readFlag(["--mode"]);
    const defaultMode: "build" | "plan" = modeFlag === "plan" ? "plan" : "build";
    const permFlag = readFlag(["--permission-mode"]);
    const permissionMode: ServerPermissionMode = permFlag === "reject" ? "reject" : "auto";
    const apiKey = readFlag(["--api-key"]);
    const hasDaemonFlag = optionArgs.includes("--daemon") || optionArgs.includes("-d");
    const forwardedArgs = optionArgs.filter((a) => a !== "--daemon" && a !== "-d");

    if (sub === "start" || sub === "restart" || hasDaemonFlag) {
      let effectiveArgs = forwardedArgs;
      let effectiveHost = host;
      let effectivePort = port;
      let effectiveProvider = defaultProvider;
      let effectiveModel = defaultModel;
      let effectiveMode: "build" | "plan" = defaultMode;
      let effectivePermissionMode = permissionMode;

      if (sub === "restart") {
        const prev = await getServeDaemonStatus();
        if (prev.running && prev.state && effectiveArgs.length === 0) {
          const s = prev.state;
          effectiveHost = s.host;
          effectivePort = s.port;
          effectiveProvider = s.defaultProvider;
          effectiveModel = s.defaultModel;
          effectiveMode = s.defaultMode;
          effectivePermissionMode = s.permissionMode;
          effectiveArgs = [
            "--host",
            s.host,
            "--port",
            String(s.port),
            "--provider",
            s.defaultProvider,
            ...(s.defaultModel ? ["--model", s.defaultModel] : []),
            "--mode",
            s.defaultMode,
            "--permission-mode",
            s.permissionMode,
          ];
        }
        await stopServeDaemon();
      }

      const { alreadyRunning, state } = await startServeDaemon({
        host: effectiveHost,
        port: effectivePort,
        defaultProvider: effectiveProvider,
        defaultModel: effectiveModel,
        defaultMode: effectiveMode,
        permissionMode: effectivePermissionMode,
        apiKey,
        forwardedArgs: effectiveArgs,
      });

      if (alreadyRunning) {
        console.log(pc.yellow(`\n● Kloudia OpenAI ACP server is already running (PID ${state.pid})`));
        console.log(`  ${pc.gray("Base URL:")} ${pc.cyan(`${state.url}/v1`)}`);
        console.log(`  ${pc.gray("Tip:")}      Use 'kloudia serve restart' or 'kloudia serve stop'\n`);
        process.exit(0);
      }

      console.log(pc.bold(pc.green("\n✔ Kloudia OpenAI ACP server started in background")));
      console.log(`  ${pc.gray("PID:")}         ${state.pid}`);
      console.log(`  ${pc.gray("Base URL:")}    ${pc.cyan(`${state.url}/v1`)}`);
      console.log(`  ${pc.gray("Default ACP:")} ${state.defaultProvider}${state.defaultModel ? ` (${state.defaultModel})` : ""}`);
      console.log(`  ${pc.gray("Permissions:")} ${state.permissionMode}`);
      console.log(`  ${pc.gray("Auth:")}        ${state.hasApiKey ? "Bearer token enabled" : "no auth"}`);
      console.log(`  ${pc.gray("Logs:")}        ${state.logPath}`);
      console.log(`  ${pc.gray("Manage:")}      kloudia serve status · kloudia serve logs · kloudia serve stop\n`);
      process.exit(0);
    }

    if (sub && sub !== "__daemon") {
      console.error(pc.red(`Unknown serve command '${sub}'. Run 'kloudia serve --help' for usage.`));
      process.exit(1);
    }

    const handle = await startOpenAiServer({
      host,
      port,
      defaultProvider,
      defaultModel,
      defaultMode,
      permissionMode,
      apiKey,
    });

    if (sub === "__daemon") {
      await writeServeState({
        pid: process.pid,
        host: handle.host,
        port: handle.port,
        url: handle.url,
        defaultProvider: handle.defaultProvider,
        defaultModel,
        defaultMode: handle.defaultMode,
        permissionMode: handle.permissionMode,
        hasApiKey: handle.hasApiKey,
        startedAt: new Date().toISOString(),
        logPath: getServeLogPath(),
      });
    }

    await new Promise<void>((resolve) => {
      const shutdown = async () => {
        await handle.close();
        if (sub === "__daemon") {
          await clearServeStateIfOwned(process.pid);
        }
        resolve();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    process.exit(0);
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
    if (args[1] === "codex" || args[1] === "antigravity" || args[1] === "devin") {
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
      argProvider === "codex" || argProvider === "antigravity" || argProvider === "devin"
        ? argProvider
        : settings.provider === "codex" || settings.provider === "devin"
          ? settings.provider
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
    if (val === "openai" || val === "antigravity" || val === "codex" || val === "devin") {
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
    version: pkg.version || "1.18.0",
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
