# Antigravity ACP Client Integration

## 1. Task Overview
Menambahkan dukungan koneksi dan autentikasi **Antigravity** melalui **Agent Client Protocol (ACP)** pada Kloudia CLI (`kloudia-code`), sehingga user dapat login dengan Antigravity (`agy acp`) dan menggunakannya sebagai provider backend langsung dari CLI maupun REPL.

## 2. Changes Made
- [package.json](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/package.json): Menambahkan dependency resmi `@agentclientprotocol/sdk` (`2.12.0`).
- [src/settings.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/settings.ts): Menambahkan `provider` (`"openai" | "antigravity"`), konfigurasi `antigravity` (`command`, `args`, `sandbox`, `dangerouslySkipPermissions`, `authMethodId`, `agent`), serta helper `saveSettings()`.
- [src/acp-client.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/acp-client.ts): Membuat `AntigravityAcpClient` berbasis `ClientApp` dan `ndJsonStream` dari `@agentclientprotocol/sdk` untuk spawn `agy acp --stdio`, handshake `initialize`, autentikasi (`authenticate` + fallback `agy acp --login`), `session/new`, `session/prompt`, `session/cancel`, streaming `session/update` (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`), dan prompt interaktif `session/request_permission`.
- [index.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/index.ts): Menambahkan subcommand `kloudia login`, flag `--provider <openai|antigravity>`, slash commands `/login` dan `/provider`, serta `dispatchPrompt()` untuk routing eksekusi ke `AntigravityAcpClient` atau `runAgentLoop`.

## 3. Technical Decisions
- **Official `@agentclientprotocol/sdk`**: Menggunakan `ClientApp`, `ndJsonStream`, dan `PROTOCOL_VERSION` agar komunikasi JSON-RPC 2.0 type-safe tanpa mengimplementasikan ulang framing/router ACP.
- **Agent-side Tool Execution + Client-side Permission Gate**: `agy acp` mengeksekusi tools-nya sendiri, sementara Kloudia CLI menangani `session/request_permission` secara interaktif dan merender progress/markdown di terminal.
- **Auth Fallback**: Mencoba RPC `authenticate` terlebih dahulu sesuai `authMethods` dari `initialize`, dan fallback ke `agy acp --login` (interactive terminal auth) jika dibutuhkan oleh OAuth flow.

## 4. Verification
- Smoke test `AntigravityAcpClient.connect()` ke `agy acp --stdio` berhasil:
  - `AgentInfo`: `{ name: "Antigravity ACP Server", version: "1.5.20" }`
  - `AuthMethods`: `["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]`
- `bun run build` berhasil menghasilkan `dist/index.js` (2.48 MB) dan `bin/kloudia`.
