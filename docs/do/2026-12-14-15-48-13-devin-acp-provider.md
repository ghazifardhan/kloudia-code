# Add Devin CLI ACP Provider Support

## 1. Task Overview
Menambahkan dukungan **Devin CLI** (`devin acp`) sebagai provider ACP di Kloudia CLI & Ink TUI, mencakup konfigurasi provider, deteksi akun (`devin auth status`), pemilihan model dan effort melalui ACP `configOptions`, login interaktif (`devin auth login`), switching provider (`/provider devin`), serta pengecekan usage (`/usage devin`).

## 2. Changes Made
- [src/settings.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/settings.ts): Memperluas `ProviderType` menjadi `"openai" | "antigravity" | "codex" | "devin"` serta menambahkan `DevinSettings` (`command`, `args`, `authMethodId`, `model`, `cloud`, `processModel`) pada `loadSettings()` dan `saveSettings()`.
- [src/acp-client.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/acp-client.ts):
  - Memperluas `AcpProviderId` menjadi `"antigravity" | "codex" | "devin"` dengan helper `getAcpProviderDisplayName` dan warna CLI provider (`pc.blue` untuk Devin).
  - Menambahkan spawn spec untuk `devin acp` (termasuk dukungan flag opsional `--cloud` dan `--process-model` dari settings).
  - Menambahkan `readActiveDevinAccount()` yang membaca `Email` dan `Tier`/`Plan` dari output `devin auth status`, serta fallback login interaktif ke `devin auth login` untuk metode `devin-browser`.
  - Mendukung resolusi daftar model, switching model (`setModel`), dan sinkronisasi `config_option_update` melalui ACP `configOptions` (`category === "model"` / `id === "model"`), karena `devin acp` menggunakan `session/set_config_option` alih-alih `session/set_model`.
- [index.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/index.ts): Menambahkan dukungan `devin` pada `kloudia login devin`, `kloudia usage devin`, dan flag `--provider devin`.
- [src/tui/types.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/types.ts), [src/tui/components/Banner.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/components/Banner.tsx), [src/tui/components/MessageView.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/components/MessageView.tsx), [src/tui/components/StatusBar.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/components/StatusBar.tsx), [src/tui/components/UsageCard.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/components/UsageCard.tsx), [src/tui/App.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/App.tsx): Menambahkan dukungan UI dan command TUI untuk provider `devin` (warna aksen `blue`, header `✦ Devin`, `/provider devin`, `/login devin`, `/usage devin`, `/model`, `/effort`, `/config`).
- [src/devin-acp.test.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/devin-acp.test.ts): Menambahkan unit test untuk alur ACP Devin (`configOptions` model, fallback `setModel` ke `session/set_config_option`, `config_option_update`, `devin auth status`, dan formatting usage report).

## 3. Technical Decisions
- Hasil probe langsung terhadap `devin acp` menunjukkan bahwa `session/new` tidak mengisi field `models` melainkan `configOptions` (`id: "model"`, `category: "model"`), dan `session/set_model` mengembalikan `Method not found`. Oleh karena itu `AcpAgentClient` kini menyinkronkan model dari `configOptions` dan menggunakan `session/set_config_option` bila server tidak menyediakan `models` atau menolak `session/set_model`.
- Informasi akun Devin diambil dari `devin auth status` via `runProcessAsync` agar tidak perlu membaca file kredensial sensitif secara langsung.

## 4. Verification
- `bun test`: 11 passed, 0 failed across 4 test files (`src/verification.test.ts`, `src/session-context.test.ts`, `src/devin-acp.test.ts`, `src/hang-prevention.test.ts`).
- `bunx tsc --noEmit`: 0 errors on all modified files (`index.ts`, `src/settings.ts`, `src/devin-acp.test.ts`, `src/tui/**`), with only pre-existing repo errors (`inquirer` missing declaration in `src/acp-client.ts` and unrelated files `scrape_churches.ts`, `src/agent.ts`, `src/multiline-prompt.ts`, `src/prompts.ts`, `src/skills.ts`, `src/ui.ts`).
- Live smoke test `AcpAgentClient("devin")` terhadap `devin acp`:
  - `Account`: `techwithghazi@gmail.com` · `Devin Max` (`devin-browser`)
  - `ModelsCount`: `185`, `CurrentModel`: `Claude Opus 5.5` (`claude-opus-5-5-medium`)
  - `EffortConfig`: `thought_level` (`high`)
  - `setModel("swe-2-flash-medium", false)`: sukses beralih ke `SWE-2 Flash Medium`
  - `sendPrompt("Reply with only: DEVIN_OK")`: mengembalikan `DEVIN_OK` (`totalTurnTokens: 124977`)
- `bun run build`: sukses membangun `dist/index.js` dan mengkompilasi `bin/kloudia`.
- `node dist/index.js usage devin` & PTY smoke test `node dist/index.js --provider devin --new`: banner `Devin (ACP)` dan tier `Devin Max` tampil dengan `EXIT_CODE: 0`.
