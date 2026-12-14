# Expose Kloudia CLI as OpenAI-Compatible API Server over ACP

## 1. Task Overview
Menambahkan server HTTP **OpenAI-compatible API** di `kloudia-cli` (`kloudia serve` / `kloudia api`) yang menjembatani request standar OpenAI (`/v1/models`, `/v1/models/:id`, `/v1/chat/completions`, plus `/health`) ke provider ACP (**Devin**, **Codex**, dan **Antigravity**).

## 2. Changes Made
- [src/openai-server.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/openai-server.ts):
  - Mengimplementasikan `startOpenAiServer()` berbasis `node:http` (kompatibel baik dengan Node.js `dist/index.js` maupun Bun `bin/kloudia`).
  - Mendukung routing provider & model lewat field `model`: `<provider>/<modelId>` (mis. `devin/claude-opus-5-5-medium`, `codex/gpt-5.6-terra[medium]`, `antigravity/gemini-4-hydrogen`), shorthand `<provider>`, atau fallback ke `defaultProvider`.
  - Mendukung `GET /v1/models` (agregasi paralel model dari provider ACP yang tersedia + caching), `GET /v1/models/:id`, `GET /health`, dan `POST /v1/chat/completions` baik mode **non-streaming** maupun **SSE streaming** (`stream: true`, `stream_options.include_usage`, `reasoning_content` dari `agent_thought_chunk`, `content` dari `agent_message_chunk`).
  - Mengonversi array `messages` OpenAI (`system`/`developer`, `user`, `assistant`, `tool`, serta multimodal `image_url` base64 data URI) menjadi payload prompt ACP.
  - Menyertakan per-provider async lock, pembatalan ACP (`AbortController` → `session/cancel`) saat klien HTTP disconnect, opsional Bearer auth (`--api-key` / `KLOUDIA_API_KEY`), serta handler permission headless (`auto` / `reject`).
- [src/acp-client.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/acp-client.ts): Menambahkan opsi `extraBlocks?: ContentBlock[]` pada `sendPrompt()` untuk meneruskan blok gambar multimodal dari request OpenAI ke ACP.
- [src/settings.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/settings.ts): Menambahkan dukungan override `KLOUDIA_SETTINGS_PATH` agar pengujian terisolasi dari konfigurasi global user.
- [index.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/index.ts): Menambahkan subcommand `kloudia serve` (dan alias `kloudia api`) dengan flag `--port`/`-P`, `--host`/`-H`, `--provider`/`-p`, `--model`/`-m`, `--mode`, `--permission-mode`, `--api-key`, `--help`, serta graceful shutdown (`SIGINT`/`SIGTERM`).
- [src/openai-server.test.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/openai-server.test.ts): Menambahkan unit & integration tests (termasuk verifikasi langsung memakai SDK `openai`) untuk routing model, konversi pesan multimodal, auth 401, `/v1/models`, non-streaming, dan SSE streaming.

## 3. Technical Decisions
- Menggunakan `node:http` alih-alih API spesifik Bun agar bundle `dist/index.js` (yang bertarget Node.js) maupun binary kompilasi `bin/kloudia` berjalan identik.
- Koneksi proses ACP dipertahankan tetap hangat per provider dan disinkronkan via per-provider lock; secara default tiap request stateless memanggil `resetSession()` (`session/new` cepat di koneksi yang sama) agar konteks antar request API tidak bocor, kecuali header `X-Kloudia-Session-Id` diberikan.
- Karena `kloudia serve` berjalan headless tanpa TTY, permission handler diset eksplisit (`auto` atau `reject`) agar `AcpAgentClient` tidak pernah memblokir di prompt `inquirer` stdin.

## 4. Verification
- `bun test`: **14 pass, 0 fail** (102 assertions across 5 test files, termasuk [src/openai-server.test.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/openai-server.test.ts) dengan `OpenAI` SDK).
- `bunx tsc --noEmit`: 0 error pada `src/openai-server.ts`, `src/openai-server.test.ts`, `index.ts`, `src/settings.ts`, `src/devin-acp.test.ts`, dan `src/tui/**` (error tersisa hanya pre-existing di file lain).
- `bun run build`: sukses membangun `dist/index.js` dan mengkompilasi `bin/kloudia`.
- Live E2E test `node dist/index.js serve --port 18787 --provider devin`:
  - `GET /health`: `{"status":"ok","service":"kloudia-openai-acp-server","defaultProvider":"devin","providers":["devin","codex","antigravity"]}`
  - `GET /v1/models`: `TOTAL_MODELS: 208`, `DEVIN_MODELS: 185`
  - Non-streaming (`devin/swe-2-flash-medium`): `SERVE_OK` (`TOKENS: 124980`)
  - Streaming SSE (`devin/swe-2-flash-medium`): `STREAM_OK` (`TOKENS: 124968`)
