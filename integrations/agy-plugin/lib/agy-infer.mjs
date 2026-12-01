import { buildInferenceTask, normalizeInferenceOutput } from "./prompts.mjs";

function parseJsonLoose(text) {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some wrappers may print a preamble before the final JSON line.
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        return JSON.parse(candidate);
      } catch {
        // Keep scanning.
      }
    }
    return null;
  }
}

function extractStructuredPayload(envelope) {
  if (!envelope || typeof envelope !== "object") return null;
  if (envelope.structured_output && typeof envelope.structured_output === "object") {
    return envelope.structured_output;
  }
  if (typeof envelope.response === "string") {
    const parsed = parseJsonLoose(envelope.response);
    if (parsed && typeof parsed === "object") return parsed;
  }
  if (typeof envelope.result === "string") {
    const parsed = parseJsonLoose(envelope.result);
    if (parsed && typeof parsed === "object") return parsed;
  }
  return null;
}

function extractEphemeralConversationId(envelope) {
  if (!envelope || typeof envelope !== "object") return null;
  for (const field of ["conversation_id", "conversationId", "session_id", "sessionId"]) {
    const val = envelope[field];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

/**
 * Default agy inference backend: runs `<command> -p --output-format json --json-schema ...`
 * with STREAMS_AGY_WORKER=1 so plugin hooks never recurse, then cleans up the ephemeral
 * conversation via ConversationService.DeleteConversation.
 */
export function createAgyCliGenerator({
  command = "agy",
  model = null,
  cwd,
  parentConversationId = null,
  runner,
  lsClient = null,
  timeoutMs = 120_000,
  log = undefined,
}) {
  return async (request, signal) => {
    const { schema, prompt } = buildInferenceTask(request);
    const args = [
      "-p",
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(schema),
      "--disable-slash-commands",
      "--sandbox",
    ];
    if (model && typeof model === "string" && model.trim()) {
      args.push("--model", model.trim());
    }

    log?.({ type: "infer_start", task: request.type, command, model: model ?? null });
    const out = await runner(command, args, {
      cwd,
      stdin: prompt,
      timeout: timeoutMs,
      signal,
      env: { STREAMS_AGY_WORKER: "1" },
    });

    const envelope = parseJsonLoose(out.stdout);
    const ephemeralId = extractEphemeralConversationId(envelope);

    try {
      if (out.code !== 0) {
        const detail = (out.stderr || out.stdout || "").trim().slice(0, 400);
        throw new Error(`${command} -p failed (exit ${out.code})${detail ? `: ${detail}` : ""}`);
      }
      const structured = extractStructuredPayload(envelope);
      if (!structured) {
        throw new Error(`${command} -p returned no structured_output JSON`);
      }
      const normalized = normalizeInferenceOutput(request, structured);
      log?.({ type: "infer_ok", task: request.type, result: normalized });
      return normalized;
    } finally {
      if (
        lsClient?.available &&
        ephemeralId &&
        ephemeralId !== parentConversationId
      ) {
        try {
          await lsClient.deleteConversation(ephemeralId);
        } catch (error) {
          log?.({
            type: "cleanup_error",
            ephemeralId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  };
}
