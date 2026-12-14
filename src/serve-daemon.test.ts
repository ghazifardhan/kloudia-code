import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDaemonSpawnSpec,
  detectTailscaleIpv4,
  getServeDaemonStatus,
  isProcessAlive,
  resolveServeHost,
  startServeDaemon,
  stopServeDaemon,
} from "./serve-daemon";

test("buildDaemonSpawnSpec distinguishes script entrypoints from compiled Bun binaries", () => {
  const scriptSpec = buildDaemonSpawnSpec(
    ["--port", "8787"],
    "/usr/local/bin/node",
    join(process.cwd(), "index.ts")
  );
  expect(scriptSpec.command).toBe("/usr/local/bin/node");
  expect(scriptSpec.args).toEqual([
    join(process.cwd(), "index.ts"),
    "serve",
    "__daemon",
    "--port",
    "8787",
  ]);

  const binarySpec = buildDaemonSpawnSpec(
    ["--host", "tailscale"],
    "/usr/local/bin/kloudia",
    "/$bunfs/root/kloudia"
  );
  expect(binarySpec.command).toBe("/usr/local/bin/kloudia");
  expect(binarySpec.args).toEqual(["serve", "__daemon", "--host", "tailscale"]);
});

test("resolveServeHost handles explicit, default, and tailscale hosts", () => {
  expect(resolveServeHost(undefined)).toBe("127.0.0.1");
  expect(resolveServeHost("0.0.0.0")).toBe("0.0.0.0");

  const tsIp = detectTailscaleIpv4();
  if (tsIp) {
    expect(resolveServeHost("tailscale")).toBe(tsIp);
    expect(resolveServeHost("ts")).toBe(tsIp);
  }
});

test("startServeDaemon, getServeDaemonStatus, and stopServeDaemon manage a detached server cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kloudia-daemon-test-"));
  const prevState = process.env.KLOUDIA_SERVE_STATE_PATH;
  const prevLog = process.env.KLOUDIA_SERVE_LOG_PATH;
  const prevEntry = process.argv[1];

  process.env.KLOUDIA_SERVE_STATE_PATH = join(dir, "serve.json");
  process.env.KLOUDIA_SERVE_LOG_PATH = join(dir, "serve.log");
  process.argv[1] = join(process.cwd(), "index.ts");

  try {
    const initial = await getServeDaemonStatus();
    expect(initial.running).toBe(false);

    const started = await startServeDaemon({
      host: "127.0.0.1",
      port: 0,
      defaultProvider: "devin",
      forwardedArgs: ["--host", "127.0.0.1", "--port", "0", "--provider", "devin"],
    });
    expect(started.alreadyRunning).toBe(false);
    expect(started.state.pid).toBeGreaterThan(0);
    expect(started.state.port).toBeGreaterThan(0);
    expect(isProcessAlive(started.state.pid)).toBe(true);

    const status = await getServeDaemonStatus();
    expect(status.running).toBe(true);
    expect(status.healthy).toBe(true);
    expect(status.state?.url).toBe(started.state.url);

    // Calling start again reports alreadyRunning instead of spawning a duplicate
    const second = await startServeDaemon({
      host: "127.0.0.1",
      port: 0,
      defaultProvider: "devin",
      forwardedArgs: ["--host", "127.0.0.1", "--port", "0", "--provider", "devin"],
    });
    expect(second.alreadyRunning).toBe(true);
    expect(second.state.pid).toBe(started.state.pid);

    const stopped = await stopServeDaemon();
    expect(stopped.stopped).toBe(true);
    expect(stopped.pid).toBe(started.state.pid);
    expect(isProcessAlive(started.state.pid)).toBe(false);

    const after = await getServeDaemonStatus();
    expect(after.running).toBe(false);
  } finally {
    await stopServeDaemon().catch(() => {});
    process.argv[1] = prevEntry!;
    if (prevState === undefined) delete process.env.KLOUDIA_SERVE_STATE_PATH;
    else process.env.KLOUDIA_SERVE_STATE_PATH = prevState;
    if (prevLog === undefined) delete process.env.KLOUDIA_SERVE_LOG_PATH;
    else process.env.KLOUDIA_SERVE_LOG_PATH = prevLog;
    await rm(dir, { recursive: true, force: true });
  }
});
