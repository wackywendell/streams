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
const PRE_INVOCATION = join(PLUGIN_ROOT, "scripts", "pre-invocation.mjs");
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
    assert.deepEqual(hcLines[0], [
      "label",
      "term-42",
      "streams.session=h1/agy/conv-123",
      "streams.stream=h1/st-9",
      "streams.report_error=",
    ]);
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

    // ERROR and TERMINAL_CUSTOM_HOOK termination reasons must not spawn a worker.
    for (const terminationReason of ["ERROR", "TERMINAL_CUSTOM_HOOK"]) {
      const skipped = await runHook(STOP_HOOK, {
        input: JSON.stringify({
          conversationId: "conv-stop-1",
          cwd: tmp,
          transcriptPath: txPath,
          terminationReason,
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
    }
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
        AGY_LLM_GATEWAY_URL: "",
        GEMINI_API_KEY: "",
        GOOGLE_API_KEY: "",
        PLUGIN_DATA: stateDir,
        STREAMS_BIN_PATH: fakeStreams,
        HC_BIN_PATH: fakeHc,
        ANTIGRAVITY_LS_ADDRESS: ls.address,
        ANTIGRAVITY_CSRF_TOKEN: "csrf-stop",
      },
    });
    assert.equal(run.status, 0);
    assert.equal(run.stdout.trim(), "{}");

    await waitFor(
      () => ls.getTitle() === "Hook Worker" && ls.requests.some((r) => r.method === "DeleteConversation"),
      15_000
    );

    const agyCalls = readFileSync(agyCallsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(agyCalls.map((c) => c.task), ["enroll", "session"]);
    for (const call of agyCalls) {
      assert.equal(call.workerEnv, "1");
      assert.ok(call.args.includes("--model"));
      assert.ok(call.args.includes("claude-haiku-4.5"));
      assert.ok(call.args.includes("--effort"));
      assert.ok(call.args.includes("low"));
    }
    const deletedIds = ls.requests
      .filter((r) => r.method === "DeleteConversation")
      .map((r) => r.body.conversationId)
      .sort();
    assert.deepEqual(deletedIds, ["ephemeral-enroll", "ephemeral-session"]);
  } finally {
    await ls.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("pre-invocation.mjs intercepts /streams:{status,name,report} locally without invoking the main LLM", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "streams-agy-preinv-"));
  const ls = await startFakeLsServer();
  try {
    const stateDir = join(tmp, "plugin-data");
    const agyCallsLog = join(tmp, "agy-calls.jsonl");
    const stateFile = join(tmp, "streams-state.json");
    writeFileSync(
      stateFile,
      JSON.stringify({
        stream: {
          host_id: "h1",
          id: "st-1",
          title: { text: "Streams mise releases", manual: false },
          goal: { text: "Publish prebuilt binaries.", short: "Prebuilt binaries", manual: false },
          status: "active",
        },
        session: {
          host_id: "h1",
          harness: "agy",
          id: "conv-pre-1",
          stream_id: "st-1",
          title: { text: "initial lane", manual: false },
          status: "active",
          recap: { text: "Built v0.2.0.", short: "v0.2.0" },
          next: { text: "Cut v0.2.1.", short: "v0.2.1" },
          directory: { path: tmp, repository: null },
          references: {},
          artifacts: {},
        },
      }),
      "utf8"
    );

    const fakeAgy = join(tmp, "fake-agy");
    makeExecutable(
      fakeAgy,
      `
      const fs = require("node:fs");
      const rawStdin = fs.readFileSync(0, "utf8").trim();
      const inputEvent = JSON.parse(rawStdin);
      const prompt = inputEvent.message.content;
      const task = prompt.includes('"task": "session"') ? "session" : "stream";
      fs.appendFileSync(${JSON.stringify(agyCallsLog)}, JSON.stringify({ task, prompt }) + "\\n");
      const structured_output = task === "session"
        ? { changes: { status: "waiting", recap: { text: "Updated via report.", short: "Updated" } }, reference_proposals: [] }
        : { changes: {} };
      console.log(JSON.stringify({ event: "result", result: { conversation_id: "ephemeral-" + task, status: "SUCCESS", structured_output } }));
      `
    );

    const fakeStreams = join(tmp, "fake-streams");
    makeExecutable(
      fakeStreams,
      `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      const stateFile = ${JSON.stringify(stateFile)};
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const save = () => fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");
      if (args[0] === "config" && args[1] === "get") {
        console.log(JSON.stringify({
          naming: { stream: "automatic", session: "automatic" },
          agy: {
            command: ${JSON.stringify(fakeAgy)},
            naming: { session: true },
            reporting: { mode: "manual", enrollment: "manual", frequency: 5, context: "trimmed", session_logging: false }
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
        console.log(JSON.stringify({ items: [state.stream], unreadable: [], more: false }));
      } else if (args[0] === "session" && args[1] === "edit") {
        const body = JSON.parse(fs.readFileSync(0, "utf8"));
        Object.assign(state.session, body.changes);
        save();
        console.log(JSON.stringify({ key: "h1/agy/conv-pre-1", not_written: {} }));
      } else if (args[0] === "stream" && args[1] === "edit") {
        const body = JSON.parse(fs.readFileSync(0, "utf8"));
        Object.assign(state.stream, body.changes);
        save();
        console.log(JSON.stringify({ key: "h1/st-1", not_written: {} }));
      }
      `
    );

    const txPath = join(tmp, "transcript.jsonl");
    writeFileSync(
      txPath,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Ship release" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Shipped." }),
      ].join("\n") + "\n",
      "utf8"
    );

    const env = {
      ...process.env,
      AGY_LLM_GATEWAY_URL: "",
      GEMINI_API_KEY: "",
      GOOGLE_API_KEY: "",
      HC_TERMINAL_ID: "",
      PLUGIN_DATA: stateDir,
      STREAMS_BIN_PATH: fakeStreams,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: "csrf-pre",
    };

    // Normal prompts, mid-turn invocations (invocationNum > 0), and worker runs pass through.
    for (const [label, payload, extraEnv] of [
      ["normal prompt", { conversationId: "conv-pre-1", cwd: tmp, invocationNum: 0, lastUserInput: "hello" }, {}],
      ["mid-turn", { conversationId: "conv-pre-1", cwd: tmp, invocationNum: 1, lastUserInput: "/streams:status" }, {}],
      ["worker guard", { conversationId: "conv-pre-1", cwd: tmp, invocationNum: 0, lastUserInput: "/streams:status" }, { STREAMS_AGY_WORKER: "1" }],
    ]) {
      const res = await runHook(PRE_INVOCATION, {
        input: JSON.stringify(payload),
        env: { ...env, ...extraEnv },
      });
      assert.equal(res.status, 0, label);
      assert.equal(res.stdout.trim(), "{}", label);
    }

    // /streams:status renders status inline via systemMessage.metadata.user_markdown and terminates.
    const statusRes = await runHook(PRE_INVOCATION, {
      input: JSON.stringify({
        conversationId: "conv-pre-1",
        cwd: tmp,
        invocationNum: 0,
        lastUserInput: "/streams:status",
      }),
      env,
    });
    assert.equal(statusRes.status, 0);
    const statusOut = JSON.parse(statusRes.stdout);
    assert.equal(statusOut.terminationBehavior, "terminate");
    assert.equal(statusOut.injectSteps.length, 1);
    assert.equal(statusOut.injectSteps[0].systemMessage.systemMessage, "");
    assert.match(statusOut.injectSteps[0].systemMessage.metadata.user_markdown, /Streams mise releases/);
    assert.match(statusOut.injectSteps[0].systemMessage.metadata.user_markdown, /initial lane/);

    // /streams:name updates Session title as manual AND mirrors to agy via LS.
    const nameRes = await runHook(PRE_INVOCATION, {
      input: JSON.stringify({
        conversationId: "conv-pre-1",
        cwd: tmp,
        invocationNum: 0,
        lastUserInput: "/streams:name releases",
      }),
      env,
    });
    assert.equal(nameRes.status, 0);
    const nameOut = JSON.parse(nameRes.stdout);
    assert.equal(nameOut.terminationBehavior, "terminate");
    assert.equal(nameOut.injectSteps[0].systemMessage.systemMessage, "");
    assert.match(
      nameOut.injectSteps[0].systemMessage.metadata.user_markdown,
      /Session title set to "releases" \(manual\)/
    );
    assert.equal(ls.getTitle(), "releases");
    assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")).session.title, {
      text: "releases",
      manual: true,
    });

    // /streams:name stream <title> updates Stream title as manual.
    const streamNameRes = await runHook(PRE_INVOCATION, {
      input: JSON.stringify({
        conversationId: "conv-pre-1",
        cwd: tmp,
        invocationNum: 0,
        lastUserInput: "/streams:name stream Release automation",
      }),
      env,
    });
    assert.equal(streamNameRes.status, 0);
    const streamNameOut = JSON.parse(streamNameRes.stdout);
    assert.equal(streamNameOut.terminationBehavior, "terminate");
    assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")).stream.title, {
      text: "Release automation",
      manual: true,
    });

    // /streams:name automatic switches Session title mode back to automatic.
    const modeRes = await runHook(PRE_INVOCATION, {
      input: JSON.stringify({
        conversationId: "conv-pre-1",
        cwd: tmp,
        invocationNum: 0,
        lastUserInput: "/streams:name automatic",
      }),
      env,
    });
    assert.equal(modeRes.status, 0);
    assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")).session.title, {
      text: "releases",
      manual: false,
    });

    // /streams:report <instructions> forces detached background worker even in manual mode and passes instructions.
    const reportRes = await runHook(PRE_INVOCATION, {
      input: JSON.stringify({
        conversationId: "conv-pre-1",
        cwd: tmp,
        transcriptPath: txPath,
        invocationNum: 0,
        lastUserInput: "/streams:report highlight v0.2.1 pruning fix",
      }),
      env,
    });
    assert.equal(reportRes.status, 0);
    const reportOut = JSON.parse(reportRes.stdout);
    assert.equal(reportOut.terminationBehavior, "terminate");
    assert.equal(reportOut.injectSteps[0].systemMessage.systemMessage, "");
    assert.match(
      reportOut.injectSteps[0].systemMessage.metadata.user_markdown,
      /Streams report started in background \(instructions: highlight v0\.2\.1 pruning fix\)/
    );

    const preMetaFile = join(stateDir, "state", "conv-pre-1.json");
    await waitFor(
      () =>
        existsSync(agyCallsLog) &&
        readFileSync(agyCallsLog, "utf8").includes("highlight v0.2.1 pruning fix") &&
        existsSync(preMetaFile) &&
        JSON.parse(readFileSync(preMetaFile, "utf8")).lastRun?.status === "ok",
      15_000
    );
    const agyCalls = readFileSync(agyCallsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(agyCalls.some((c) => c.task === "session" && c.prompt.includes("USER INSTRUCTIONS") && c.prompt.includes("highlight v0.2.1 pruning fix")));
  } finally {
    await ls.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("worker records errors unconditionally, sets/clears streams.report_error label, and surfaces state in /streams:status and /streams:report", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "streams-agy-obs-"));
  try {
    const stateDir = join(tmp, "plugin-data");
    const hcLog = join(tmp, "hc.log");
    const agyModeFile = join(tmp, "agy-mode.txt");
    const stateFile = join(tmp, "streams-state.json");
    writeFileSync(agyModeFile, "fail", "utf8");
    writeFileSync(stateFile, JSON.stringify({ session: null, stream: null }), "utf8");

    const fakeHc = join(tmp, "fake-hc");
    makeExecutable(
      fakeHc,
      `
      const fs = require("node:fs");
      fs.appendFileSync(${JSON.stringify(hcLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
      console.log("{}");
      `
    );

    const fakeAgy = join(tmp, "fake-agy");
    makeExecutable(
      fakeAgy,
      `
      const fs = require("node:fs");
      const mode = fs.readFileSync(${JSON.stringify(agyModeFile)}, "utf8").trim();
      const rawStdin = fs.readFileSync(0, "utf8").trim();
      const inputEvent = JSON.parse(rawStdin);
      const prompt = inputEvent.message.content;
      if (mode === "fail") {
        console.error("upstream inference timed out");
        process.exit(1);
      }
      if (mode === "slow") {
        setTimeout(() => {
          console.log(JSON.stringify({ event: "result", result: { conversation_id: "eph-slow", status: "SUCCESS", structured_output: { meaningful: true, stream: { title: "Recovered Stream" }, session: { title: "Recovered Session" } } } }));
        }, 600);
        return;
      }
      const task = prompt.includes('"task": "enroll"')
        ? "enroll"
        : prompt.includes('"task": "session"')
          ? "session"
          : "stream";
      const structured_output = task === "enroll"
        ? { meaningful: true, stream: { title: "Recovered Stream" }, session: { title: "Recovered Session" } }
        : task === "session"
          ? { changes: { status: "active", recap: { text: "Recovered cleanly.", short: "Recovered" } }, reference_proposals: [] }
          : { changes: {} };
      console.log(JSON.stringify({ event: "result", result: { conversation_id: "eph-" + task, status: "SUCCESS", structured_output } }));
      `
    );

    const fakeStreams = join(tmp, "fake-streams");
    makeExecutable(
      fakeStreams,
      `
      const fs = require("node:fs");
      const args = process.argv.slice(2);
      const stateFile = ${JSON.stringify(stateFile)};
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const save = () => fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");
      if (args[0] === "config" && args[1] === "get") {
        console.log(JSON.stringify({
          naming: { stream: "automatic", session: "automatic" },
          agy: {
            command: ${JSON.stringify(fakeAgy)},
            naming: { session: false },
            reporting: { mode: "automatic", enrollment: "automatic", frequency: 1, context: "trimmed", session_logging: false }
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
        state.stream = { host_id: "h1", id: "st-1", title: { text: "Recovered Stream", manual: false }, goal: null, status: "active" };
        save();
        console.log(JSON.stringify({ key: "h1/st-1", files: [] }));
      } else if (args[0] === "session" && args[1] === "create") {
        state.session = {
          host_id: "h1", harness: "agy", id: "conv-obs-1", stream_id: "st-1",
          title: { text: "Recovered Session", manual: false }, status: "active",
          recap: null, next: null, directory: { path: ${JSON.stringify(tmp)}, repository: null }, references: {}, artifacts: {}
        };
        save();
        console.log(JSON.stringify({ key: "h1/agy/conv-obs-1", files: [] }));
      } else if (args[0] === "session" && args[1] === "edit") {
        const body = JSON.parse(fs.readFileSync(0, "utf8"));
        Object.assign(state.session, body.changes);
        save();
        console.log(JSON.stringify({ key: "h1/agy/conv-obs-1", not_written: {} }));
      } else if (args[0] === "stream" && args[1] === "edit") {
        console.log(JSON.stringify({ key: "h1/st-1", not_written: {} }));
      }
      `
    );

    const txPath = join(tmp, "transcript.jsonl");
    writeFileSync(
      txPath,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", content: "Investigate report failure" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Checking logs." }),
      ].join("\n") + "\n",
      "utf8"
    );

    const env = {
      ...process.env,
      PLUGIN_DATA: stateDir,
      STREAMS_BIN_PATH: fakeStreams,
      HC_BIN_PATH: fakeHc,
      HC_TERMINAL_ID: "term-obs",
    };

    // 1. Trigger a failing background report (with session_logging: false).
    await runHook(STOP_HOOK, {
      input: JSON.stringify({
        conversationId: "conv-obs-1",
        cwd: tmp,
        transcriptPath: txPath,
        terminationReason: "NO_TOOL_CALL",
      }),
      env,
    });

    const logFile = join(stateDir, "logs", "conv-obs-1.jsonl");
    const metaFile = join(stateDir, "state", "conv-obs-1.json");
    const readHcLines = () =>
      existsSync(hcLog)
        ? readFileSync(hcLog, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
    await waitFor(
      () =>
        existsSync(logFile) &&
        existsSync(metaFile) &&
        readHcLines().some(
          (args) =>
            args[0] === "label" &&
            args[1] === "term-obs" &&
            args[2]?.startsWith("streams.report_error=") &&
            args[2].includes("upstream inference timed out")
        ),
      15_000
    );

    const logEntries = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(logEntries[0].type, "worker_error");
    assert.match(logEntries[0].error, /upstream inference timed out/);

    const metaAfterFail = JSON.parse(readFileSync(metaFile, "utf8"));
    assert.equal(metaAfterFail.lastRun.status, "error");
    assert.match(metaAfterFail.lastRun.error, /upstream inference timed out/);

    // 2. /streams:status surfaces the last failure even when unenrolled.
    const statusFailRes = await runHook(PRE_INVOCATION, {
      input: JSON.stringify({
        conversationId: "conv-obs-1",
        cwd: tmp,
        invocationNum: 0,
        lastUserInput: "/streams:status",
      }),
      env,
    });
    const statusFailMd = JSON.parse(statusFailRes.stdout).injectSteps[0].systemMessage.metadata.user_markdown;
    assert.match(statusFailMd, /\*\*Last report failed\*\*/);
    assert.match(statusFailMd, /upstream inference timed out/);

    // 3. Recovery: switch fakeAgy to succeed, trigger /streams:report, verify streams.report_error= is cleared.
    writeFileSync(agyModeFile, "ok", "utf8");
    await runHook(PRE_INVOCATION, {
      input: JSON.stringify({
        conversationId: "conv-obs-1",
        cwd: tmp,
        transcriptPath: txPath,
        invocationNum: 0,
        lastUserInput: "/streams:report",
      }),
      env,
    });

    await waitFor(() => {
      const meta = JSON.parse(readFileSync(metaFile, "utf8"));
      return (
        meta.lastRun?.status === "ok" &&
        readHcLines().some(
          (args) => args[0] === "label" && args[1] === "term-obs" && args[2] === "streams.report_error="
        )
      );
    }, 15_000);

    // 4. Active lock causes /streams:status to show "in progress" and /streams:report to say "already running; queued another pass".
    const { ConversationStateStore } = await import("../lib/lock.mjs");
    const store = new ConversationStateStore(stateDir);
    const release = store.tryAcquire("conv-obs-1", { conversationId: "conv-obs-1", force: true });
    assert.ok(release);
    try {
      const statusBusyRes = await runHook(PRE_INVOCATION, {
        input: JSON.stringify({
          conversationId: "conv-obs-1",
          cwd: tmp,
          invocationNum: 0,
          lastUserInput: "/streams:status",
        }),
        env,
      });
      const statusBusyMd = JSON.parse(statusBusyRes.stdout).injectSteps[0].systemMessage.metadata.user_markdown;
      assert.match(statusBusyMd, /\*\*Reporting:\*\* in progress/);

      const reportBusyRes = await runHook(PRE_INVOCATION, {
        input: JSON.stringify({
          conversationId: "conv-obs-1",
          cwd: tmp,
          transcriptPath: txPath,
          invocationNum: 0,
          lastUserInput: "/streams:report",
        }),
        env,
      });
      const reportBusyMd = JSON.parse(reportBusyRes.stdout).injectSteps[0].systemMessage.metadata.user_markdown;
      assert.match(reportBusyMd, /already running.*; queued another pass/);
    } finally {
      release();
    }
  } finally {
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
