#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_REASONS = new Set([
  "ERROR",
  "USER_CANCELED",
  "USER_CANCELLED",
  "TERMINAL_CUSTOM_HOOK",
]);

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

  const reason = typeof input.terminationReason === "string" ? input.terminationReason : "";
  if (SKIP_REASONS.has(reason)) {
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
  const transcriptPath = typeof input.transcriptPath === "string" ? input.transcriptPath.trim() : "";

  if (conversationId && transcriptPath) {
    const here = dirname(fileURLToPath(import.meta.url));
    const workerScript = join(here, "worker.mjs");
    const payload = { conversationId, cwd, transcriptPath };
    try {
      const child = spawn(process.execPath, [workerScript], {
        cwd,
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          STREAMS_AGY_HOOK_INPUT: JSON.stringify(payload),
        },
      });
      child.unref();
    } catch {
      // Never block agy Stop on spawn failure.
    }
  }

  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
