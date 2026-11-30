# Antigravity Account, Tier, and Model Selection

## 1. Task Overview
Menampilkan informasi akun Google & tier Antigravity serta model aktif saat login/startup, serta menambahkan fitur pemilihan model (`/model` dan `--model`) yang tersimpan ke settings.

## 2. Changes Made
- [src/settings.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/settings.ts): Menambahkan `model?: string` pada `AntigravitySettings`.
- [src/acp-client.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/acp-client.ts):
  - Membaca akun aktif dari `~/.gemini/google_accounts.json` dan tier dari `_meta.antigravity.tier.name`.
  - Menyimpan daftar `availableModels` & `currentModelId` dari `session/new`.
  - Menambahkan `getAccountInfo()`, `getAvailableModels()`, `getCurrentModel()`, dan `setModel(modelId, persist)` via `session/set_model`.
  - Menampilkan detail akun, tier, dan model setelah `login()`.
- [index.ts](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/index.ts):
  - Menambahkan flag `--model` / `-m` dan slash command `/model`.
  - Menampilkan `Antigravity Account` dan `Antigravity Model` di banner startup dan saat `/provider antigravity`.
  - Mengganti referensi `modelName` yang tersisa di `/compact` agar konsisten.

## 3. Technical Decisions
- Menggunakan `session/set_model` sesuai response `session/new` dari `agy acp` yang mengembalikan `models.availableModels` dan `models.currentModelId`.
- Menyimpan model pilihan user ke `settings.antigravity.model` agar otomatis diterapkan saat membuat sesi baru.

## 4. Verification
- Smoke test `AntigravityAcpClient` (`ensureSession`, `getAccountInfo`, `getCurrentModel`, `getAvailableModels`, `setModel`):
  - `Account`: `ghazideveloper@gmail.com` · `Google AI Pro` (`oauth-personal`)
  - `AvailableCount`: `27` models
  - `AfterSetModel`: `gemini-4-hydrogen-medium` (`Gemini 4 Hydrogen (Medium)`)
- `bun run build` sukses (`dist/index.js` 2.49 MB & `bin/kloudia`).
