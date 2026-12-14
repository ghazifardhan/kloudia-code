# Kloudia Code (`kloudia`)

An AI Coding Agent CLI Harness featuring an interactive Ink TUI, **Agent Client Protocol (ACP)** support for **Devin**, **Codex**, and **Antigravity**, an **OpenAI-compatible HTTP API server** with a built-in background daemon, multi-agent orchestration, skills discovery, session persistence, and project memory injection.

---

## ⚡ Quick Start

### Installation via NPM

```bash
npm i -g kloudia-code
```

Launch the interactive TUI from any project directory:

```bash
kloudia
```

Or launch directly with a specific provider:

```bash
kloudia --provider devin
kloudia --provider codex
kloudia --provider antigravity
kloudia --provider openai
```

---

## 🚀 Features

- **Interactive Ink TUI**: Real-time token streaming, collapsible thinking traces & tool call trees (`Ctrl+O`), command palette (`Ctrl+P`), mid-turn prompt queueing, `@` file tagging, `/` slash command autocomplete, and interactive permission modals (`[Yes / Always Allow / No]`).
- **ACP Client Providers (`devin`, `codex`, `antigravity`)**:
  - **Devin CLI** (`devin acp`) with account/tier detection (`devin auth status`), browser login fallback (`devin auth login`), and `configOptions`-based model & reasoning effort switching.
  - **Codex** (`codex-acp` / `@agentclientprotocol/codex-acp`) with ChatGPT account/plan detection and model/effort switching.
  - **Antigravity** (`agy acp --stdio`) with OAuth login, model/effort/config options, and quota reporting (`/usage`).
- **OpenAI-Compatible HTTP API Server (`kloudia serve`)**:
  - Exposes `/v1/chat/completions` (both non-streaming JSON and SSE streaming with `reasoning_content` & usage), `/v1/models`, `/v1/models/:id`, and `/health`.
  - Dynamic provider & model routing via `<provider>/<model-id>` (`devin/...`, `codex/...`, `antigravity/...`).
  - **Built-in Background Daemon**: `kloudia serve start|status|stop|restart|logs` (or `-d` / `--daemon`) without needing `nohup` or `systemd`/`launchd`.
  - **Tailscale Support**: `--host tailscale` auto-detects your active Tailscale IPv4 (`100.64.0.0/10`) for private tailnet access.
- **OpenAI-Compatible Upstream Endpoints**: Works directly with OpenAI, Ollama, LocalAI, vLLM, or any custom `OPENAI_BASE_URL`.
- **PLAN & BUILD Modes (`Shift+Tab`)**: Toggle between read-only architectural planning (`PLAN`) and full tool execution (`BUILD`).
- **Multi-Agent Orchestration**: Built-in orchestrator delegates sub-tasks via `task` tool calls.
- **Code Search & Related-Test Verification**: Uses ripgrep (`rg`) for fast symbol/regex search and compares Git working tree changes before/after build turns to run or suggest matching JS/TS, pytest, or Go tests.
- **Skills Engine & Project Memory**: Auto-discovers `SKILL.md` files (`~/.agents/skills`, `~/.config/kloudia/skills`, `.kloudia/skills`) and injects `.kloudia/MEMORY.md`, `CLAUDE.md`, or `AGENTS.md` into context.
- **Session Persistence & Context Compression**: Workspace-scoped session auto-save/resume, rolling work summaries on resumed ACP sessions, interactive `/context` manager, and `/compact`.
- **Core Native Toolset**: `read_file`, `write_file`, `edit_file`, `bash`, `ls`, `cd`, `git`, `task`, and `skill`.

---

## 🔌 ACP Providers

Authenticate or check account/quota status for any ACP provider:

```bash
# Authenticate via ACP
kloudia login devin
kloudia login codex
kloudia login antigravity

# Inspect quota & usage
kloudia usage devin
kloudia usage codex
kloudia usage antigravity
```

You can also switch providers, models, and reasoning effort live inside the TUI with `/provider`, `/model`, `/effort`, `/config`, `/login`, and `/usage`.

---

## 🌐 OpenAI-Compatible API Server (`kloudia serve`)

Expose Kloudia's ACP providers (`devin`, `codex`, `antigravity`) as a standard OpenAI-compatible HTTP endpoint for SDKs, IDE extensions, or routers.

### Foreground Mode

```bash
kloudia serve --port 8787 --provider devin --api-key "your-secret-token"
```

### Built-in Background Daemon & Tailscale

```bash
# Start in background (auto-binds to your Tailscale IPv4 if connected)
kloudia serve start --host tailscale --port 8787 --provider devin --api-key "your-secret-token"
# or using -d / --daemon:
kloudia serve -d --host tailscale --port 8787 --provider devin --api-key "your-secret-token"

# Manage the background server
kloudia serve status
kloudia serve logs -n 50      # add -f to follow live logs
kloudia serve restart
kloudia serve stop
```

### Server Options

- `--port, -P <port>`: Port to listen on (default: `8787` or `KLOUDIA_PORT`)
- `--host, -H <host>`: Host to bind (`127.0.0.1`, `0.0.0.0`, explicit IP, or `tailscale`)
- `--provider, -p <provider>`: Default ACP provider (`devin` | `codex` | `antigravity`)
- `--model, -m <model>`: Default model ID for the default provider
- `--mode <build|plan>`: Default ACP session mode (`build` by default)
- `--permission-mode <auto|reject>`: Headless ACP tool permission handling (`auto` by default)
- `--api-key <key>`: Optional Bearer token (or `KLOUDIA_API_KEY` env var)
- `--daemon, -d`: Run in background

### Endpoints & Model Routing

- `GET /health` — Server status & active providers
- `GET /v1/models` — Lists provider aliases (`devin`, `codex`, `antigravity`) and discovered `<provider>/<model-id>` entries
- `GET /v1/models/:id` — Retrieve a single model entry
- `POST /v1/chat/completions` — Chat completions (streaming & non-streaming, multimodal base64 `image_url`, optional `reasoning_effort`, and `X-Kloudia-Mode` / `X-Kloudia-Session-Id` headers)

Example `curl` request:

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-secret-token" \
  -d '{
    "model": "devin/claude-opus-5-5-medium",
    "stream": true,
    "messages": [
      {"role": "user", "content": "Explain ACP in two sentences."}
    ]
  }'
```

---

## ⚙️ Configuration

Global settings are stored at `~/.config/kloudia/settings.json`:

```json
{
  "provider": "devin",
  "apiKey": "your-openai-api-key",
  "baseUrl": "https://api.openai.com/v1",
  "model": "gpt-4o",
  "devin": {
    "command": "devin",
    "args": ["acp"],
    "cloud": false
  },
  "codex": {
    "model": "gpt-5.6-terra[medium]"
  },
  "antigravity": {
    "command": "agy",
    "args": ["acp", "--stdio"]
  }
}
```

### Environment Variables

- `KLOUDIA_PROVIDER`: Default provider (`openai`, `antigravity`, `codex`, `devin`)
- `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`: Override OpenAI-compatible upstream config
- `KLOUDIA_HOST`, `KLOUDIA_PORT`, `KLOUDIA_API_KEY`: Defaults for `kloudia serve`
- `KLOUDIA_SESSIONS_DIR`, `KLOUDIA_SETTINGS_PATH`, `KLOUDIA_SERVE_STATE_PATH`, `KLOUDIA_SERVE_LOG_PATH`: Custom storage paths

---

## 💻 CLI Usage & Commands

### Interactive TUI

Kloudia resumes the most recently updated session for the current Git worktree (or working directory outside Git). Pass `--new` (`-n`) to start fresh:

```bash
kloudia
kloudia --new
kloudia --provider devin --model swe-2-flash-medium
```

### One-Shot Non-Interactive Execution

```bash
kloudia "Inspect index.ts and fix failing tests"
kloudia --provider codex "Summarize recent git changes"
```

### Other CLI Commands

```bash
kloudia --resume <session_id>   # Resume a saved session (-r)
kloudia sessions                # List saved sessions
kloudia review [target]         # Run AI code review on git diff
kloudia acp                     # Run Kloudia itself as an ACP stdio server
kloudia setup zed               # Configure Zed editor ACP integration
```

### TUI Keyboard Shortcuts & Slash Commands

- `Shift+Tab`: Toggle `BUILD` / `PLAN` mode
- `Ctrl+P`: Open command palette
- `Ctrl+O`: Expand/collapse thinking trace & tool outputs
- `Ctrl+J`: Insert newline
- `Esc`: Cancel active stream or clear queued prompts

Slash commands inside the TUI:
- `/model`, `/effort`, `/config`: Select model, thinking effort, and ACP session config
- `/provider`: Switch between `antigravity`, `codex`, `devin`, and `openai`
- `/login`, `/usage`: Authenticate with ACP providers or view quota & token usage
- `/plan`, `/build`: Switch between read-only planning and full build mode
- `/context`, `/tag <path>`, `/untag <path>`, `/compact`: Manage tagged files and compress history
- `/copy`, `/diff`, `/review`: Copy responses/code blocks, view git diff, or run AI code review
- `/new`, `/sessions`, `/reset-permissions`, `/clear`, `/help`, `/quit`
- `/<skill_name>`: Run any discovered `SKILL.md` skill

---

## 🛠️ Built With

- **Runtime**: [Bun](https://bun.sh) & Node.js
- **UI**: `ink`, `react`, `inquirer`, `picocolors`
- **Protocol & AI**: `@agentclientprotocol/sdk`, `openai` SDK
- **Markdown**: `marked`, `marked-terminal`

---

## 📄 License

MIT
