import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SESSION_START = join(PLUGIN_ROOT, "scripts", "session-start.mjs");
const STOP_HOOK = join(PLUGIN_ROOT, "scripts", "stop.mjs");

function runHook(script, { input, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function startFakeLsServer() {
  const requests = [];
  let title = "Initial Title";
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const method = req.url?.split("/").at(-1);
    requests.push({ method, body, csrf: req.headers["x-antigravity-csrf-token"] });

    if (method === "GetConversation") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: body.conversationId, annotations: { title } }));
      return;
    }
    if (method === "UpdateConversation") {
      if (body.annotations?.title) title = body.annotations.title;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: body.conversationId, annotations: { title } }));
      return;
    }
    if (method === "DeleteConversation") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    address: `127.0.0.1:${port}`,
    requests,
    getTitle: () => title,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

function makeExecutable(path, body) {
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`, "utf8");
  chmodSync(path, 0o755);
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

test("session-start.mjs exits immediately under STREAMS_AGY_WORKER=1 and syncs enrolled sessions otherwise", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "streams-agy-start-"));
  const ls = await startFakeLsServer();
  try {
    const hcLog = join(tmp, "hc.log");
    const fakeHc = join(tmp, "fake-hc");
    makeExecutable(
      fakeHc,
      `
      const fs = require("node:fs");
      fs.appendFileSync(${JSON.stringify(hcLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
      `
    );

    const fakeStreams = join(tmp, "fake-streams");
    makeExecutable(
      fakeStreams,
      `
      const args = process.argv.slice(2);
      if (args[0] === "session" && args[1] === "show") {
        console.log(JSON.stringify({
          host_id: "h1", harness: "agy", id: "conv-123", stream_id: "st-9",
          title: { text: "Streams Title", manual: false }, status: "parked",
          recap: null, next: null, directory: { path: ${JSON.stringify(tmp)}, repository: null }, references: {}
        }));
      } else if (args[0] === "session" && args[1] === "edit") {
        console.log(JSON.stringify({ key: "h1/agy/conv-123", not_written: {} }));
      } else if (args[0] === "config" && args[1] === "get") {
        console.log(JSON.stringify({
          naming: { stream: "automatic", session: "automatic" },
          agy: { command: "agy", naming: { session: true }, reporting: { mode: "automatic", enrollment: "automatic", frequency: 1, context: "trimmed", session_logging: false } }
        }));
      }
      `
    );

    const payload = JSON.stringify({ conversationId: "conv-123", cwd: tmp });
    const baseEnv = {
      ...process.env,
      STREAMS_BIN_PATH: fakeStreams,
      HC_BIN_PATH: fakeHc,
      HC_TERMINAL_ID: "term-42",
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: "csrf-test",
    };

    // Recursion guard must short-circuit with zero calls.
    const guarded = await runHook(SESSION_START, {
      input: payload,
      env: { ...baseEnv, STREAMS_AGY_WORKER: "1" },
    });
    assert.equal(guarded.status, 0);
    assert.equal(guarded.stdout.trim(), "{}");
    assert.equal(ls.requests.length, 0);
    assert.equal(existsSync(hcLog), false);

    // Normal SessionStart labels terminal and updates agy title one-way.
    const run = await runHook(SESSION_START, {
      input: payload,
      env: baseEnv,
    });
    assert.equal(run.status, 0);
    assert.equal(run.stdout.trim(), "{}");
    assert.equal(ls.getTitle(), "Streams Title");
    assert.ok(ls.requests.some((r) => r.method === "UpdateConversation" && r.csrf === "csrf-test"));
    const hcLines = readFileSync(hcLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(hcLines[0], ["label", "term-42", "streams.session=h1/agy/conv-123", "streams.stream=h1/st-9"]);
  } finally {
    await ls.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("stop.mjs spawns detached worker using configured agy.command/model and cleans up ephemeral conversation", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "streams-agy-stop-"));
  const ls = await startFakeLsServer();
  try {
    const stateDir = join(tmp, "plugin-data");
    const agyCallsLog = join(tmp, "agy-calls.jsonl");
    const streamsStateFile = join(tmp, "streams-state.json");
    writeFileSync(streamsStateFile, JSON.stringify({ session: null, stream: null }), "utf8");

    const fakeAgy = join(tmp, "custom-agy-wrapper");
    makeExecutable(
      fakeAgy,
      `
      const fs = require("node:fs");
      const rawStdin = fs.readFileSync(0, "utf8").trim();
      const inputEvent = JSON.parse(rawStdin);
      if (inputEvent.event !== "user" || typeof inputEvent.message?.content !== "string") {
        console.error("Expected stream-json user event on stdin");
        process.exit(2);
      }
      const prompt = inputEvent.message.content;
      const args = process.argv.slice(2);
      const task = prompt.includes('"task": "enroll"')
        ? "enroll"
        : prompt.includes('"task": "session"')
          ? "session"
          : "stream";
      fs.appendFileSync(${JSON.stringify(agyCallsLog)}, JSON.stringify({
        task,
        args,
        workerEnv: process.env.STREAMS_AGY_WORKER || null
      }) + "\\n");
      const structured_output = task === "enroll"
        ? { meaningful: true, stream: { title: "Streams Effort" }, session: { title: "Hook Worker" } }
        : task === "session"
          ? { changes: { status: "active", recap: { text: "Verified detached stop worker.", short: "Stop worker" } }, reference_proposals: [] }
          : { changes: {} };
      console.log(JSON.stringify({ event: "init", conversation_id: "ephemeral-" + task }));
      console.log(JSON.stringify({ event: "result", result: { conversation_id: "ephemeral-" + task, status: "SUCCESS", structured_output } }));
      `
    );

    const fakeHc = join(tmp, "fake-hc");
    makeExecutable(fakeHc, `console.log("{}");`);

    const fakeStreams = join(tmp, "fake-streams");
    makeExecutable(
      fakeStreams,
      `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      const stateFile = ${JSON.stringify(streamsStateFile)};
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const save = () => fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");
      if (args[0] === "config" && args[1] === "get") {
        console.log(JSON.stringify({
          naming: { stream: "automatic", session: "automatic" },
          agy: {
            command: ${JSON.stringify(fakeAgy)},
            naming: { session: true },
            reporting: {
              mode: "automatic",
              enrollment: "automatic",
              frequency: 1,
              context: "trimmed",
              model: "claude-haiku-4.5",
              session_logging: true
            }
          }
        }));
      } else if (args[0] === "session" && args[1] === "show") {
        if (!state.session) {
          console.log(JSON.stringify({ error: { kind: "not-found", message: "missing" } }));
          process.exit(1);
        }
        console.log(JSON.stringify(state.session));
      } else if (args[0] === "stream" && args[1] === "show") {
        console.log(JSON.stringify(state.stream));
      } else if (args[0] === "stream" && args[1] === "list") {
        console.log(JSON.stringify({ items: [], unreadable: [], more: false }));
      } else if (args[0] === "stream" && args[1] === "create") {
        const title = args[args.indexOf("--title") + 1];
        state.stream = { host_id: "h1", id: "st-1", title: { text: title, manual: false }, goal: null, status: "active" };
        save();
        console.log(JSON.stringify({ key: "h1/st-1", files: [] }));
      } else if (args[0] === "session" && args[1] === "create") {
        const title = args[args.indexOf("--title") + 1];
        state.session = {
          host_id: "h1", harness: "agy", id: "conv-stop-1", stream_id: "st-1",
          title: { text: title, manual: false }, status: "active",
          recap: null, next: null, directory: { path: ${JSON.stringify(tmp)}, repository: null }, references: {}
        };
        save();
        console.log(JSON.stringify({ key: "h1/agy/conv-stop-1", files: [] }));
      } else if (args[0] === "session" && args[1] === "edit") {
        const body = JSON.parse(fs.readFileSync(0, "utf8"));
        Object.assign(state.session, body.changes);
        save();
        console.log(JSON.stringify({ key: "h1/agy/conv-stop-1", not_written: {} }));
      } else if (args[0] === "stream" && args[1] === "edit") {
        console.log(JSON.stringify({ key: "h1/st-1", not_written: {} }));
      }
      `
    );

    const txPath = join(tmp, "transcript.jsonl");
    writeFileSync(
      txPath,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Build agy plugin" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Built it." }),
      ].join("\n") + "\n",
      "utf8"
    );

    // ERROR termination reason must not spawn a worker.
    const skipped = await runHook(STOP_HOOK, {
      input: JSON.stringify({
        conversationId: "conv-stop-1",
        cwd: tmp,
        transcriptPath: txPath,
        terminationReason: "ERROR",
      }),
      env: {
        ...process.env,
        PLUGIN_DATA: stateDir,
        STREAMS_BIN_PATH: fakeStreams,
        HC_BIN_PATH: fakeHc,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: "csrf-stop",
      },
    });
    assert.equal(skipped.status, 0);
    assert.equal(skipped.stdout.trim(), "{}");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(existsSync(agyCallsLog), false);

    // Normal Stop spawns detached worker and returns immediately.
    const run = await runHook(STOP_HOOK, {
      input: JSON.stringify({
        conversationId: "conv-stop-1",
        cwd: tmp,
        transcriptPath: txPath,
        terminationReason: "NO_TOOL_CALL",
      }),
      env: {
        ...process.env,
        PLUGIN_DATA: stateDir,
        STREAMS_BIN_PATH: fakeStreams,
        HC_BIN_PATH: fakeHc,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: "csrf-stop",
      },
    });
    assert.equal(run.status, 0);
    assert.equal(run.stdout.trim(), "{}");

    await waitFor(() => ls.getTitle() === "Hook Worker" && ls.requests.some((r) => r.method === "DeleteConversation"));

    const agyCalls = readFileSync(agyCallsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(agyCalls.map((c) => c.task), ["enroll", "session", "stream"]);
    for (const call of agyCalls) {
      assert.equal(call.workerEnv, "1");
      assert.ok(call.args.includes("--model"));
      assert.ok(call.args.includes("claude-haiku-4.5"));
    }
    const deletedIds = ls.requests
      .filter((r) => r.method === "DeleteConversation")
      .map((r) => r.body.conversationId)
      .sort();
    assert.deepEqual(deletedIds, ["ephemeral-enroll", "ephemeral-session", "ephemeral-stream"]);
  } finally {
    await ls.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("agy plugin bundles status, report, and name skills and Streams artifacts rule without duplicating /streams:streams", () => {
  for (const name of ["status", "report", "name"]) {
    assert.equal(existsSync(join(PLUGIN_ROOT, "skills", name, "SKILL.md")), true);
  }
  assert.equal(existsSync(join(PLUGIN_ROOT, "skills", "streams")), false);
  const rulePath = join(PLUGIN_ROOT, "rules", "AGENTS.md");
  assert.equal(existsSync(rulePath), true);
  const rule = readFileSync(rulePath, "utf8");
  assert.match(rule, /streams artifact write/);
});
