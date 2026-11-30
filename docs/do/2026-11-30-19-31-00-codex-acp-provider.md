# Add Codex ACP Provider Support

## 1. Task Overview
Menambahkan dukungan **Codex** melalui **Agent Client Protocol (ACP)** (`@agentclientprotocol/codex-acp`) ke Kloudia CLI & Ink TUI, lengkap dengan deteksi akun ChatGPT/tier, pemilihan model (`/model`), autentikasi (`/login codex` / `kloudia login codex`), dan switching provider (`/provider codex`).

## 2. Changes Made
- [src/settings.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/settings.ts): Memperluas `ProviderType` menjadi `"openai" | "antigravity" | "codex"` dan menambahkan konfigurasi `codex` (`command`, `args`, `authMethodId`, `model`).
- [src/acp-client.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/acp-client.ts): Menggeneralisasi client menjadi `AcpAgentClient(provider: "antigravity" | "codex")` (tetap mengekspor `AntigravityAcpClient` untuk backward compatibility):
  - Auto-resolve spawn command untuk Codex: `settings.codex.command` → `codex-acp` (jika ada di PATH) → `bunx @agentclientprotocol/codex-acp` → `npx -y @agentclientprotocol/codex-acp`.
  - Membaca metadata akun Codex dari `~/.codex/auth.json` (`email` & `chatgpt_plan_type` dari payload `id_token` JWT).
  - Fallback interactive login ke `codex login` untuk metode `chat-gpt`.
  - Mendukung `session/set_model`, `session/set_mode` (`plan` / `read-only`), dan persistensi model per-provider.
- [src/tui/types.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/types.ts), [src/tui/components/Banner.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/components/Banner.tsx), [src/tui/components/MessageView.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/components/MessageView.tsx), [src/tui/components/StatusBar.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/components/StatusBar.tsx), [src/tui/App.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/App.tsx): Menambahkan dukungan penuh provider `codex` (accent warna hijau, header `✦ Codex`, picker `/provider`, `/login codex`, `/model`).
- [index.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/index.ts): Menambahkan dukungan `kloudia login codex`, `--provider codex`, dan one-shot prompt via `AcpAgentClient("codex")`.

## 3. Technical Decisions
- Menggunakan adapter resmi terbaru `@agentclientprotocol/codex-acp` (pengganti `@zed-industries/codex-acp` yang deprecated).
- Menyatukan Antigravity dan Codex di bawah satu class `AcpAgentClient` berbasis `@agentclientprotocol/sdk` agar seluruh lifecycle (handshake, streaming, tool call tree, permission prompt, cancel) konsisten tanpa duplikasi kode.

## 4. Verification
- `bunx tsc --noEmit`: 0 error di `index.ts`, `src/tui/**`, dan `src/settings.ts`.
- `bun run build`: Sukses menghasilkan `dist/index.js` dan `bin/kloudia`.
- Smoke test `AcpAgentClient("codex")` terhadap `@agentclientprotocol/codex-acp@2.12.1`:
  - `Account`: `techwithghazi@gmail.com` · `ChatGPT Plus` (`chat-gpt`)
  - `CurrentModel`: `5.6 Terra (medium)` (`gpt-5.6-terra[medium]`)
  - `AvailableCount`: `58` models
  - `setModel("gpt-6.2-sol[low]")`: sukses berganti ke `6.2 Sol (low)`
- PTY test `node dist/index.js --provider codex --new`:
  - `READY: True`, `MODEL_MODAL: True` (`Select Codex Model 58/58`), StatusBar tampil `[BUILD] Codex · 5.6 Terra (medium) · ChatGPT Plus`, `EXIT: 0`.
