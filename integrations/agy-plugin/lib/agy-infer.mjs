import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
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

function parseJsonObjectString(raw) {
  let text = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  if (fenced) text = fenced[1].trim();
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // Not a JSON object string.
  }
  return null;
}

function extractStructuredPayload(envelope) {
  if (!envelope || typeof envelope !== "object") return null;
  if (envelope.structured_output && typeof envelope.structured_output === "object") {
    return envelope.structured_output;
  }
  for (const field of ["response", "result"]) {
    if (typeof envelope[field] === "string") {
      const parsed = parseJsonObjectString(envelope[field]);
      if (parsed) return parsed;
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
 * Isolate HOME for gateway/API-key wrappers whose auth does not live in ~/.gemini,
 * avoiding user plugin hooks, MCP startups, prompt bloat, and brain/ leaks.
 */
export function shouldIsolateHome(command, env = process.env) {
  const base = basename(String(command || "").trim());
  if (base.startsWith("aigw-openweights-")) return true;
  if (env?.AGY_LLM_GATEWAY_URL?.trim()) return true;
  if (env?.GEMINI_API_KEY?.trim() || env?.GOOGLE_API_KEY?.trim()) return true;
  return false;
}

function isEffortUnsupportedError(out) {
  const combined = `${out?.stderr || ""}\n${out?.stdout || ""}`;
  return /effort/i.test(combined);
}

function buildIsolatedPath(realHome, env = process.env) {
  const localBin = join(realHome, ".local", "bin");
  if (!existsSync(localBin)) return undefined;
  const current = env?.PATH || "";
  const entries = current.split(delimiter).filter(Boolean);
  if (entries.includes(localBin)) return undefined;
  return current ? `${current}${delimiter}${localBin}` : localBin;
}

/**
 * Default agy inference backend: runs `<command> --input-format stream-json --output-format stream-json --json-schema ...`
 * inside an isolated empty working directory (and throwaway HOME when auth is gateway/API-key based)
 * with STREAMS_AGY_WORKER=1 and `--effort low` (auto-falling back if unsupported).
 */
export function createAgyCliGenerator({
  command = "agy",
  model = null,
  effort = "low",
  parentConversationId = null,
  runner,
  lsClient = null,
  env = process.env,
  timeoutMs = 120_000,
  log = undefined,
}) {
  let effortSupported = Boolean(effort && typeof effort === "string" && effort.trim());
  const isolateHome = shouldIsolateHome(command, env);

  return async (request, signal) => {
    const { schema, prompt } = buildInferenceTask(request);
    const buildArgs = (includeEffort) => {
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
      if (includeEffort) {
        args.push("--effort", effort.trim());
      }
      return args;
    };

    const stdin = `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
    const scratchRoot = mkdtempSync(join(tmpdir(), "streams-agy-infer-"));
    const scratchCwd = join(scratchRoot, "work");
    mkdirSync(scratchCwd, { recursive: true });

    const runEnv = { STREAMS_AGY_WORKER: "1" };
    if (isolateHome) {
      const scratchHome = join(scratchRoot, "home");
      mkdirSync(scratchHome, { recursive: true });
      runEnv.HOME = scratchHome;
      const realHome = env?.HOME?.trim() || homedir();
      const extraPath = buildIsolatedPath(realHome, env);
      if (extraPath) runEnv.PATH = extraPath;
    }

    let ephemeralId = null;
    try {
      const attemptEffort = effortSupported;
      log?.({
        type: "infer_start",
        task: request.type,
        command,
        model: model ?? null,
        effort: attemptEffort ? effort.trim() : null,
        isolatedHome: isolateHome,
      });

      let out = await runner(command, buildArgs(attemptEffort), {
        cwd: scratchCwd,
        stdin,
        timeout: timeoutMs,
        signal,
        env: runEnv,
      });

      if (out.code !== 0 && attemptEffort && isEffortUnsupportedError(out)) {
        effortSupported = false;
        log?.({ type: "infer_retry_without_effort", task: request.type });
        out = await runner(command, buildArgs(false), {
          cwd: scratchCwd,
          stdin,
          timeout: timeoutMs,
          signal,
          env: runEnv,
        });
      }

      const parsed = parseResultEnvelope(out.stdout);
      const envelope = parsed.envelope;
      ephemeralId = parsed.ephemeralId;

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
      if (!isolateHome && ephemeralId && ephemeralId !== parentConversationId) {
        let cleaned = false;
        if (lsClient?.available) {
          try {
            await lsClient.deleteConversation(ephemeralId);
            cleaned = true;
          } catch (error) {
            log?.({
              type: "cleanup_error",
              ephemeralId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (!cleaned) {
          try {
            await runner(command, ["conversations", "clean", "--yes", ephemeralId], {
              cwd: scratchCwd,
              timeout: 10_000,
              env: { STREAMS_AGY_WORKER: "1" },
            });
          } catch {
            // Best-effort disk cleanup fallback.
          }
        }
      }
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  };
}
