# Task Overview
Implemented a Context Compressor module for `kloudia-cli` to handle long multi-turn sessions and prevent context token overflow ("content too long" / context limit error) when interacting with LLMs.

# Changes Made
- Created `src/compressor.ts`:
  - `estimateMessageTokens` / `estimateTokenCount`: Fast character-and-overhead-based token estimation.
  - `truncateHistoricalToolOutputs`: Automatically trims large tool outputs (e.g. `read_file`, `bash`) in older conversation turns to max 1,000 chars without breaking history flow.
  - `compressContext`: Uses LLM summarization on older turns while retaining recent messages intact, maintaining valid OpenAI message pair structures (`user` start boundary).
- Updated `src/settings.ts`:
  - Added `maxContextTokens` (default 20,000) and `autoCompress` (default `true`) settings.
- Updated `src/agent.ts`:
  - Integrated historical tool output truncation before sending prompt messages.
  - Added auto-compression check before streaming completion request when token budget is exceeded.
- Updated `index.ts`:
  - Added `/compact` and `/compress` slash commands for manual context compression.
  - Enhanced `/context` slash command to display session history message count, estimated token budget, tagged files, and compression advice.
- Generated updated binary `dist/index.js` and `bin/kloudia`.

# Technical Decisions
- **Tool Truncation vs Summarization**: Large tool outputs (e.g. file dumps) are the single largest source of token bloat. Truncating historical tool results outside the active window provides immediate 90%+ token savings with zero extra API latency.
- **Safe Split Boundaries**: `compressContext` ensures history is split at a `user` message boundary so that no assistant tool calls or matching tool responses are separated or orphaned, maintaining strict OpenAI schema compliance.

# Verification
- Executed unit tests in `scratch/test-compressor.ts` verifying token reduction from 13,280 to 415 tokens on heavy tool output history.
- Built and bundled production CLI (`bun run build`) without errors.
