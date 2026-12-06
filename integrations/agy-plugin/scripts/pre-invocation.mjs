#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgyConversationClient } from "../lib/agy-ls.mjs";
import { handlePreInvocation, parseStreamsSlashCommand } from "../lib/commands.mjs";
import { ConversationStateStore, resolveStateDir } from "../lib/lock.mjs";
import { AgyStreamsCli, createProcessRunner } from "../lib/streams-cli.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function spawnDetachedWorker(payload) {
  const here = dirname(fileURLToPath(import.meta.url));
  const workerScript = join(here, "worker.mjs");
  const child = spawn(process.execPath, [workerScript], {
    cwd: payload.cwd || process.cwd(),
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      STREAMS_AGY_HOOK_INPUT: JSON.stringify(payload),
    },
  });
  child.unref();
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

  // Fast path: do no work on non-matching turns or mid-turn tool loops.
  if (typeof input.invocationNum === "number" && input.invocationNum !== 0) {
    process.stdout.write("{}\n");
    return;
  }
  if (!parseStreamsSlashCommand(input.lastUserInput)) {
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

  const runner = createProcessRunner(process.env);
  const cli = new AgyStreamsCli(cwd, runner, process.env, "agy");
  const lsClient = new AgyConversationClient(process.env);
  const stateStore = new ConversationStateStore(resolveStateDir(process.env));

  const response = await handlePreInvocation({
    input: { ...input, conversationId, cwd },
    cli,
    lsClient,
    stateStore,
    spawnWorker: spawnDetachedWorker,
  });

  process.stdout.write(`${JSON.stringify(response)}\n`);
}

main().catch(() => {
  process.stdout.write("{}\n");
});
