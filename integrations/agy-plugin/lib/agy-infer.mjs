import { buildInferenceTask, normalizeInferenceOutput } from "./prompts.mjs";

function parseResultEnvelope(text) {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return { envelope: null, ephemeralId: null };

  let single = null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      single = parsed;
    }
  } catch {
    // Expected for NDJSON stream-json output or wrappers with preamble lines.
  }

  if (single) {
    const unwrapped =
      single.event === "result" && single.result && typeof single.result === "object"
        ? single.result
        : single;
    return {
      envelope: unwrapped,
      ephemeralId: extractEphemeralConversationId(unwrapped) ?? extractEphemeralConversationId(single),
    };
  }

  let envelope = null;
  let fallbackObject = null;
  let ephemeralId = null;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;

    const candidate =
      parsed.event === "result" && parsed.result && typeof parsed.result === "object"
        ? parsed.result
        : parsed;

    const foundId =
      extractEphemeralConversationId(candidate) ?? extractEphemeralConversationId(parsed);
    if (foundId) ephemeralId = foundId;

    if (parsed.event === "result") {
      envelope = candidate;
    } else if (
      candidate.structured_output ||
      typeof candidate.response === "string" ||
      typeof candidate.result === "string"
    ) {
      fallbackObject = candidate;
    }
  }

  return { envelope: envelope ?? fallbackObject, ephemeralId };
}

function extractStructuredPayload(envelope) {
  if (!envelope || typeof envelope !== "object") return null;
  if (envelope.structured_output && typeof envelope.structured_output === "object") {
    return envelope.structured_output;
  }
  for (const field of ["response", "result"]) {
    if (typeof envelope[field] === "string") {
      try {
        const parsed = JSON.parse(envelope[field].trim());
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch {
        // Not a JSON object string.
      }
    }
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
 * Default agy inference backend: runs `<command> --input-format stream-json --output-format stream-json --json-schema ...`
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
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--json-schema",
      JSON.stringify(schema),
      "--disable-slash-commands",
      "--sandbox",
    ];
    if (model && typeof model === "string" && model.trim()) {
      args.push("--model", model.trim());
    }

    const stdin = `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;

    log?.({ type: "infer_start", task: request.type, command, model: model ?? null });
    const out = await runner(command, args, {
      cwd,
      stdin,
      timeout: timeoutMs,
      signal,
      env: { STREAMS_AGY_WORKER: "1" },
    });

    const { envelope, ephemeralId } = parseResultEnvelope(out.stdout);

    try {
      if (out.code !== 0) {
        const detail = (out.stderr || out.stdout || "").trim().slice(0, 400);
        throw new Error(`${command} failed (exit ${out.code})${detail ? `: ${detail}` : ""}`);
      }
      if (envelope && typeof envelope.error === "string" && envelope.error.trim()) {
        throw new Error(`${command} returned error: ${envelope.error.trim()}`);
      }
      const structured = extractStructuredPayload(envelope);
      if (!structured) {
        throw new Error(`${command} returned no structured_output JSON`);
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
