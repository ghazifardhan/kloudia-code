# Built-in Background Daemon & Tailscale Host Resolution for `kloudia serve`

## 1. Task Overview
Menambahkan fitur built-in background daemon pada `kloudia serve` (`start`, `-d`/`--daemon`, `status`, `stop`, `restart`, `logs`) beserta auto-deteksi host Tailscale (`--host tailscale`) agar user bisa menjalankan OpenAI-compatible ACP server di background langsung dari CLI tanpa `nohup` atau `systemd`/`launchd` manual.

## 2. Changes Made
- [src/serve-daemon.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/serve-daemon.ts):
  - Mengimplementasikan lifecycle daemon detached lintas runtime (Node.js `dist/index.js`, Bun `index.ts`, dan binary terkompilasi `bin/kloudia`) dengan penyimpanan state di `~/.config/kloudia/serve.json` (tanpa menyimpan plaintext API key) dan output log ke `~/.config/kloudia/serve.log`.
  - Menyediakan `startServeDaemon()`, `getServeDaemonStatus()` (termasuk probe `/health`), `stopServeDaemon()` (`SIGTERM` dengan fallback `SIGKILL`), `readTailLines()`, dan `followServeLogs()`.
  - Menambahkan `resolveServeHost()` & `detectTailscaleIpv4()` untuk mendukung `--host tailscale` / `--host ts` (mendeteksi IPv4 `100.64.0.0/10` dari interface jaringan atau fallback `tailscale ip -4`).
- [src/openai-server.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/openai-server.ts): Memakai `resolveServeHost()` dan mengekspor metadata resolver (`defaultProvider`, `defaultMode`, `permissionMode`, `hasApiKey`) di `OpenAiServerHandle`.
- [index.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/index.ts): Menambahkan subcommand `kloudia serve start|stop|restart|status|logs` serta flag `-d`/`--daemon` dan dukungan `--host tailscale`.
- [src/serve-daemon.test.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/serve-daemon.test.ts): Menambahkan unit & integration test untuk `buildDaemonSpawnSpec`, `resolveServeHost`, dan siklus lengkap `startServeDaemon` → `getServeDaemonStatus` → `stopServeDaemon`.

## 3. Technical Decisions
- Detached worker dijalankan dengan `spawn(..., { detached: true, stdio: ["ignore", logFd, logFd] })` + `unref()`, lalu parent melakukan polling singkat hingga `serve.json` ditulis setelah `server.listen()` berhasil—sehingga kegagalan bind port atau argumen invalid langsung terdeteksi dan dilaporkan ke terminal.
- Secret (`--api-key`) tidak ditulis ke file state `serve.json` (hanya `hasApiKey: boolean`).

## 4. Verification
- `bun test`: **17 pass, 0 fail** (124 expect() calls across 6 test files).
- `bunx tsc --noEmit`: 0 error pada `index.ts`, `src/serve-daemon.ts`, `src/openai-server.ts`, dan seluruh file baru/terkait.
- `bun run build` & `npm link`: build `dist/index.js` + `bin/kloudia` sukses dan binary global `kloudia` (`/Users/ghazifadil/.nvm/versions/node/v22.22.2/bin/kloudia`) terhubung ke workspace terbaru.
- End-to-end CLI verification (`kloudia serve start --host tailscale --port 18789 --provider devin` → `kloudia serve status` → `curl http://100.113.223.12:18789/health` → `kloudia serve logs -n 10` → `kloudia serve stop`): seluruhnya exit code 0 dan server berjalan serta berhenti bersih.
