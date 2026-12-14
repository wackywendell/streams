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
      const forced = Boolean(current.force);
      const prevMeta = store.readMeta(conversationId);
      const startedAt = Date.now();

      try {
        const result = await runAgyReport({
          conversationId,
          cwd,
          transcriptPath,
          cli,
          lsClient,
          readTranscript,
          createGenerator: (opts) => createAgyCliGenerator({ ...opts, runner }),
          stateStore: store,
          force: forced,
          instructions: typeof current.instructions === "string" ? current.instructions : "",
        });
        const durationMs = Date.now() - startedAt;
        if (result?.reported) {
          store.recordRun(conversationId, {
            status: "ok",
            at: Date.now(),
            durationMs,
            forced,
          });
          if (prevMeta.lastRun?.status === "error") {
            try {
              await cli.writeReportErrorLabel(null);
            } catch {
              // Best-effort outside Herdr.
            }
          }
        } else if (forced || (!prevMeta.lastRun && result?.reason !== "no_new_steps")) {
          store.recordRun(conversationId, {
            status: "skipped",
            at: Date.now(),
            durationMs,
            forced,
            reason: result?.reason || "skipped",
          });
        }
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const message = error instanceof Error ? error.message : String(error);
        try {
          store.recordRun(conversationId, {
            status: "error",
            at: Date.now(),
            durationMs,
            forced,
            error: message,
          });
        } catch {
          // Ignore secondary errors while recording worker failure.
        }
        try {
          store.appendLog(conversationId, {
            type: "worker_error",
            error: message,
            durationMs,
            forced,
          });
        } catch {
          // Ignore secondary errors while logging worker failure.
        }
        try {
          await cli.writeReportErrorLabel(message);
        } catch {
          // Best-effort outside Herdr.
        }
      }

      current = store.consumePending(conversationId);
      if (current) {
        store.updateActiveRun(conversationId, { forced: Boolean(current.force) });
      }
    }
  } finally {
    release();
  }
}

main().catch(() => {
  // Detached background worker fails silently.
});
