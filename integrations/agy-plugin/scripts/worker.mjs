#!/usr/bin/env node
import { createAgyCliGenerator } from "../lib/agy-infer.mjs";
import { AgyConversationClient } from "../lib/agy-ls.mjs";
import { ConversationStateStore, resolveStateDir } from "../lib/lock.mjs";
import { AgyStreamsCli, createProcessRunner } from "../lib/streams-cli.mjs";
import { readTranscript } from "../lib/transcript.mjs";
import { runAgyReport } from "../lib/workflow.mjs";

async function main() {
  if (process.env.STREAMS_AGY_WORKER === "1") return;

  const raw = process.env.STREAMS_AGY_HOOK_INPUT || process.argv[2] || "";
  if (!raw.trim()) return;

  let initial;
  try {
    initial = JSON.parse(raw);
  } catch {
    return;
  }

  const conversationId = typeof initial?.conversationId === "string" ? initial.conversationId.trim() : "";
  if (!conversationId) return;

  const store = new ConversationStateStore(resolveStateDir(process.env));
  const rawRelease = store.tryAcquire(conversationId, initial);
  if (!rawRelease) return;

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    rawRelease();
  };
  const onSignal = (sig) => {
    release();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGTERM", () => onSignal("SIGTERM"));
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGHUP", () => onSignal("SIGHUP"));

  try {
    let current = initial;
    while (current) {
      const cwd = typeof current.cwd === "string" && current.cwd.trim() ? current.cwd.trim() : process.cwd();
      const transcriptPath =
        typeof current.transcriptPath === "string" ? current.transcriptPath.trim() : "";
      const runner = createProcessRunner(process.env);
      const cli = new AgyStreamsCli(cwd, runner, process.env, "agy");
      const lsClient = new AgyConversationClient(process.env);

      try {
        await runAgyReport({
          conversationId,
          cwd,
          transcriptPath,
          cli,
          lsClient,
          readTranscript,
          createGenerator: (opts) => createAgyCliGenerator({ ...opts, runner }),
          stateStore: store,
          force: Boolean(current.force),
          instructions: typeof current.instructions === "string" ? current.instructions : "",
        });
      } catch (error) {
        try {
          const cfg = await cli.getConfig();
          if (cfg?.agy?.reporting?.session_logging || process.env.STREAMS_AGY_DEBUG === "1") {
            store.appendLog(conversationId, {
              type: "worker_error",
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } catch {
          // Ignore secondary errors while recording worker failure.
        }
      }

      current = store.consumePending(conversationId);
    }
  } finally {
    release();
  }
}

main().catch(() => {
  // Detached background worker fails silently.
});
