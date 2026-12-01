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
