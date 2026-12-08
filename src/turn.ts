import { snapshotChanges, verifyChanges } from "./verification";
import { runAgentLoop } from "./agent";
import type { AcpAgentClient } from "./acp-client";
import { getTaggedFiles } from "./context";
import { getSessionWorkspace, loadWorkSummary, saveSession } from "./session";
import type { AgentUiCallbacks } from "./tui/types";

interface TurnOptions {
  prompt: string;
  history: any[];
  sessionId: string;
  client?: AcpAgentClient;
  mode: "build" | "plan";
  signal?: AbortSignal;
  callbacks?: AgentUiCallbacks;
}

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return text.slice(0, half) + "\n…\n" + text.slice(-half);
}

export async function runCliTurn({ prompt, history, sessionId, client, mode, signal, callbacks }: TurnOptions) {
  const workspace = getSessionWorkspace();
  const before = mode === "build" ? await snapshotChanges(workspace) : undefined;
  const previous = history.length ? await loadWorkSummary(sessionId, workspace) : [];
  let response: string;
  let updatedHistory: any[];
  if (client) {
    const resumeContext = previous.length ? previous.join("\n\n") : history.slice(-6)
      .filter(message => ["user", "assistant"].includes(message.role) && typeof message.content === "string")
      .map(message => `${message.role}: ${excerpt(message.content, 400)}`).join("\n");
    ({ response } = await client.sendPrompt(prompt, { mode, signal, callbacks, resumeContext }));
    updatedHistory = [...history, { role: "user", content: prompt }, { role: "assistant", content: response }];
  } else {
    ({ response, updatedHistory } = await runAgentLoop(prompt, history, false, signal, mode, sessionId, callbacks));
  }

  const after = before ? await snapshotChanges(workspace) : undefined;
  const changed = before && after ? [...new Set([...before.keys(), ...after.keys()])]
    .filter(path => before.get(path) !== after.get(path)) : [];
  let verification = "";
  let failed = false;
  if (changed.length) {
    callbacks?.onStatus?.("Checking related tests...");
    const result = await verifyChanges(workspace, changed, signal);
    verification = result.report;
    failed = result.failed;
    if (!callbacks) console.log(verification);
    response = [response, verification].filter(Boolean).join("\n\n");
    const last = updatedHistory.at(-1);
    if (last?.role === "assistant") last.content = response;
  }

  const decisions = response.split("\n").filter(line =>
    /\b(decided|decision|chose|next step|todo|keputusan|memilih|langkah berikut|selanjutnya)\b/i.test(line)
  );
  const entry = [
    `Task: ${excerpt(prompt, 400)}`,
    `Outcome and follow-up: ${excerpt(response, 1000)}`,
    decisions.length && `Decisions and next steps: ${excerpt(decisions.join("\n"), 500)}`,
    changed.length && `Changed files: ${excerpt(changed.join(", "), 500)}`,
    verification && `Tests: ${excerpt(verification, 500)}`,
  ].filter(Boolean).join("\n");
  await saveSession(
    sessionId,
    updatedHistory,
    [...previous.slice(-2), entry],
    workspace,
    {
      mode,
      taggedFiles: getTaggedFiles(),
      acpSessionIds: client?.currentSessionId
        ? { [client.provider]: client.currentSessionId }
        : undefined,
    }
  );
  return { response, updatedHistory, failed };
}
