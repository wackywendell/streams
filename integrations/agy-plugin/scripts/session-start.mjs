#!/usr/bin/env node
import { AgyConversationClient } from "../lib/agy-ls.mjs";
import { AgyStreamsCli } from "../lib/streams-cli.mjs";
import { runSessionStart } from "../lib/workflow.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  if (process.env.STREAMS_AGY_WORKER === "1") {
    process.stdout.write("{}\n");
    return;
  }

  let input = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  const conversationId =
    (typeof input.conversationId === "string" && input.conversationId.trim()) ||
    process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ||
    "";
  const cwd =
    (typeof input.cwd === "string" && input.cwd.trim()) ||
    (Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string"
      ? input.workspacePaths[0]
      : process.cwd());

  if (conversationId) {
    const cli = new AgyStreamsCli(cwd, undefined, process.env, "agy");
    const lsClient = new AgyConversationClient(process.env);
    try {
      await runSessionStart({ conversationId, cli, lsClient });
    } catch {
      // Never block agy session startup if Streams is uninitialized or unavailable.
    }
  }

  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
