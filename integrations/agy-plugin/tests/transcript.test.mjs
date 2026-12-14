import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseTranscriptText,
  readTranscript,
  resolveCompactTranscriptPath,
} from "../lib/transcript.mjs";

test("resolveCompactTranscriptPath prefers transcript.jsonl alongside transcript_full.jsonl", () => {
  const dir = mkdtempSync(join(tmpdir(), "streams-agy-tx-"));
  try {
    const full = join(dir, "transcript_full.jsonl");
    const compact = join(dir, "transcript.jsonl");
    writeFileSync(full, '{"type":"USER_INPUT","content":"from full"}\n');
    assert.equal(resolveCompactTranscriptPath(full), full);

    writeFileSync(compact, '{"type":"USER_INPUT","content":"from compact"}\n');
    assert.equal(resolveCompactTranscriptPath(full), compact);

    const read = readTranscript(full, "trimmed");
    assert.equal(read.path, compact);
    assert.equal(read.userTurns, 1);
    assert.deepEqual(read.messages, [{ role: "user", text: "from compact" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseTranscriptText extracts trimmed dialogue and file activity while skipping failed planner steps", () => {
  const lines = [
    JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Fix config parsing" }),
    JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Inspecting config.rs",
      tool_calls: [
        { name: "read_file", args: { Path: "/repo/src/config.rs" } },
        { name: "run_command", args: { CommandLine: "cargo test" } },
        { name: "edit_file", args: { Path: "/repo/src/config.rs" } },
      ],
    }),
    JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      status: "ERROR",
      content: "transient error",
    }),
    JSON.stringify({ step_index: 4, type: "USER_INPUT", status: "DONE", content: "Ship it" }),
    JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "All tests pass." }),
  ].join("\n");

  const trimmed = parseTranscriptText(lines, "trimmed");
  assert.equal(trimmed.userTurns, 2);
  assert.equal(trimmed.lastStepIndex, 5);
  assert.equal(trimmed.messages.length, 4);
  assert.equal(trimmed.messages[0].text, "Fix config parsing");
  assert.match(trimmed.messages[1].text, /Inspecting config\.rs/);
  assert.match(trimmed.messages[1].text, /Attempted file activity/);
  assert.match(trimmed.messages[1].text, /\/repo\/src\/config\.rs/);
  assert.doesNotMatch(trimmed.messages[1].text, /cargo test/);

  const full = parseTranscriptText(lines, "full");
  assert.match(full.messages[1].text, /Tool calls:/);
  assert.match(full.messages[1].text, /cargo test/);
});

test("parseTranscriptText strips agy metadata envelopes and skips /streams:* slash turns", () => {
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      content: [
        "<USER_REQUEST>",
        "Investigate PR #64 measure dimensions",
        "</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        "The current local time is: 2026-12-14T10:03:15-05:00.",
        "</ADDITIONAL_METADATA>",
        "<USER_SETTINGS_CHANGE>",
        "The user changed setting `Model Selection` from None to Gemini 4 Neon.",
        "</USER_SETTINGS_CHANGE>",
      ].join("\n"),
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Summarized PR #64.",
    }),
    JSON.stringify({
      step_index: 2,
      type: "USER_INPUT",
      status: "DONE",
      content: [
        "<USER_REQUEST>",
        "/streams:report focus on PR #64",
        "</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        "/streams:report is a [Slash Command]:",
        "<SKILL>Record or refresh the durable Streams Session...</SKILL>",
        "</ADDITIONAL_METADATA>",
      ].join("\n"),
    }),
    JSON.stringify({
      step_index: 3,
      type: "USER_INPUT",
      status: "DONE",
      content: "/streams:status",
    }),
    JSON.stringify({
      step_index: 4,
      type: "USER_INPUT",
      status: "DONE",
      content: "/streams:name Measure / MeasureRef",
    }),
  ].join("\n");

  const parsed = parseTranscriptText(lines, "trimmed");
  assert.equal(parsed.userTurns, 1);
  assert.equal(parsed.lastStepIndex, 4);
  assert.deepEqual(parsed.messages, [
    { role: "user", text: "Investigate PR #64 measure dimensions" },
    { role: "assistant", text: "Summarized PR #64." },
  ]);
});
