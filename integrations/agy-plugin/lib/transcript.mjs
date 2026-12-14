import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const FILE_TOOLS = new Map([
  ["read_file", "read"],
  ["view_file", "read"],
  ["write_file", "write"],
  ["edit_file", "edit"],
  ["replace_file_content", "edit"],
  ["multi_replace_file_content", "edit"],
]);

const UNSAFE_CHAR_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const STREAMS_SLASH_TURN_RE = /^\/streams:(?:status|name|report)(?:\s|$)/;
const USER_REQUEST_ENVELOPE_RE =
  /^<USER_REQUEST>\r?\n?([\s\S]*)\r?\n?<\/USER_REQUEST>(?:\s*<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*)?$/;
const METADATA_BLOCK_RE =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/g;

/**
 * Unwrap Antigravity's `<USER_REQUEST>` / `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>`
 * envelope around a `USER_INPUT` row so reporting sees only what the user actually wrote.
 */
export function extractUserInputText(rawContent) {
  if (typeof rawContent !== "string") return "";
  const trimmed = rawContent.trim();
  if (!trimmed) return "";
  const envelope = USER_REQUEST_ENVELOPE_RE.exec(trimmed);
  if (envelope) {
    return envelope[1].trim();
  }
  return trimmed.replace(METADATA_BLOCK_RE, "").trim();
}

function isCleanPath(value) {
  return typeof value === "string" && value.trim().length > 0 && !UNSAFE_CHAR_RE.test(value);
}

function extractFileActivity(toolCalls) {
  if (!Array.isArray(toolCalls)) return [];
  const activity = [];
  for (const call of toolCalls) {
    const operation = FILE_TOOLS.get(call?.name);
    if (!operation) continue;
    const args = call?.args;
    const path = args?.Path ?? args?.path ?? args?.TargetFile ?? args?.AbsolutePath;
    if (isCleanPath(path)) {
      activity.push({ operation, path: path.trim() });
    }
  }
  return activity;
}

/**
 * Prefer the compact `transcript.jsonl` sibling when `transcriptPath` points to
 * `transcript_full.jsonl` (which agy sends in hook stdin).
 */
export function resolveCompactTranscriptPath(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  if (basename(transcriptPath) === "transcript_full.jsonl") {
    const compact = join(dirname(transcriptPath), "transcript.jsonl");
    if (existsSync(compact)) return compact;
  }
  return existsSync(transcriptPath) ? transcriptPath : null;
}

/**
 * Parse compact/full Antigravity JSONL transcript rows into projected reporting
 * messages, user-turn counts, and latest step index.
 */
export function parseTranscriptText(text, mode = "trimmed") {
  const messages = [];
  let userTurns = 0;
  let lastStepIndex = -1;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object") continue;
    if (typeof row.step_index === "number" && row.step_index > lastStepIndex) {
      lastStepIndex = row.step_index;
    }

    if (row.type === "USER_INPUT") {
      const content = extractUserInputText(row.content);
      if (!content || STREAMS_SLASH_TURN_RE.test(content)) continue;
      userTurns += 1;
      messages.push({ role: "user", text: content });
      continue;
    }

    if (row.type === "PLANNER_RESPONSE") {
      const status = typeof row.status === "string" ? row.status.toUpperCase() : "DONE";
      if (status === "ERROR" || status === "CANCELLED" || status === "CANCELED") continue;
      const parts = [];
      const content = typeof row.content === "string" ? row.content.trim() : "";
      if (content) parts.push(content);

      if (mode === "full" && Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
        const renderedCalls = row.tool_calls.map((call) => ({
          name: call?.name ?? "unknown",
          ...(call?.args !== undefined ? { args: call.args } : {}),
        }));
        parts.push(`Tool calls: ${JSON.stringify(renderedCalls)}`);
      } else {
        const activity = extractFileActivity(row.tool_calls);
        if (activity.length > 0) {
          parts.push(
            `Attempted file activity (paths only; not proof of success): ${JSON.stringify(activity)}`
          );
        }
      }

      if (parts.length > 0) {
        messages.push({ role: "assistant", text: parts.join("\n\n") });
      }
      continue;
    }

    if (mode === "full" && row.type && typeof row.content === "string" && row.content.trim()) {
      const lower = String(row.type).toLowerCase();
      if (lower.includes("tool") || lower.includes("command")) {
        const snippet = row.content.trim().slice(0, 2000);
        messages.push({ role: "tool", text: `[${row.type}] ${snippet}` });
      }
    }
  }

  return { messages, userTurns, lastStepIndex };
}

export function readTranscript(transcriptPath, mode = "trimmed") {
  const path = resolveCompactTranscriptPath(transcriptPath);
  if (!path) return { path: null, messages: [], userTurns: 0, lastStepIndex: -1 };
  const text = readFileSync(path, "utf8");
  return { path, ...parseTranscriptText(text, mode) };
}
