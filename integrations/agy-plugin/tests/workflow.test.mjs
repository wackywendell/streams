import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgyCliGenerator } from "../lib/agy-infer.mjs";
import { ConversationStateStore } from "../lib/lock.mjs";
import {
  buildInferenceTask,
  buildSessionReportEdit,
  buildStreamReportEdit,
} from "../lib/prompts.mjs";
import { runAgyReport, runSessionStart } from "../lib/workflow.mjs";
import {
  SESSION_FIELD_DESCRIPTIONS,
  buildSessionEditingPrompt,
  buildTaskSystemPrompt,
  sessionTitlePrompt,
  streamTitlePrompt,
} from "../../../prompts/reporting.mjs";

function makeConfig(overrides = {}) {
  return {
    naming: { stream: "automatic", session: "automatic" },
    agy: {
      command: "agy",
      naming: { session: true },
      reporting: {
        mode: "automatic",
        enrollment: "automatic",
        frequency: 1,
        context: "trimmed",
        session_logging: false,
      },
      ...overrides,
    },
  };
}

function makeFakeCli({ config = makeConfig(), session = null, stream = null, candidates = [] } = {}) {
  const state = { session, stream };
  const calls = [];
  return {
    calls,
    state,
    async getConfig() {
      return config;
    },
    async showSession() {
      return state.session;
    },
    async context() {
      return {
        session: state.session,
        stream: state.stream,
        naming: config.naming,
      };
    },
    async enrollmentCandidates() {
      return { attachedStream: null, candidates };
    },
    async createStream(input) {
      calls.push(["createStream", input]);
      state.stream = {
        host_id: "h1",
        id: "st-new",
        title: { text: input.title, manual: false },
        goal: input.goal ? { text: input.goal, short: input.goalShort ?? null, manual: false } : null,
        status: "active",
      };
      return { key: "h1/st-new" };
    },
    async createSession(id, input) {
      calls.push(["createSession", id, input]);
      state.session = {
        host_id: "h1",
        harness: "agy",
        id,
        stream_id: input.stream.split("/")[1],
        title: { text: input.title, manual: false },
        status: "active",
        recap: null,
        next: null,
        directory: { path: input.directory, repository: null },
        references: {},
      };
      if (!state.stream) {
        state.stream = {
          host_id: "h1",
          id: state.session.stream_id,
          title: { text: "Existing Effort", manual: false },
          goal: null,
          status: "active",
        };
      }
      return { key: `h1/agy/${id}` };
    },
    async editSession(target, body) {
      calls.push(["editSession", target, body]);
      if (body.changes.title) state.session.title = body.changes.title;
      if (body.changes.status) state.session.status = body.changes.status;
      if (Object.hasOwn(body.changes, "recap")) state.session.recap = body.changes.recap;
      if (Object.hasOwn(body.changes, "next")) state.session.next = body.changes.next;
      return { key: target, not_written: {}, partial: false };
    },
    async editStream(target, body) {
      calls.push(["editStream", target, body]);
      if (body.changes.title) state.stream.title = body.changes.title;
      if (body.changes.goal) state.stream.goal = body.changes.goal;
      return { key: target, not_written: {}, partial: false };
    },
    async markLifecycle(id, action) {
      calls.push(["markLifecycle", id, action]);
      if (state.session && action === "resume" && state.session.status === "parked") {
        state.session.status = "active";
        return { changed: true, session: state.session };
      }
      return { changed: false, session: state.session };
    },
    async writeSessionLabel(sessionKey, _signal, streamKey) {
      calls.push(["writeSessionLabel", sessionKey, streamKey]);
    },
  };
}

test("runAgyReport enrolls into matching candidate stream, updates session/stream, and syncs title one-way", async () => {
  const dir = mkdtempSync(join(tmpdir(), "streams-agy-wf-"));
  try {
    const store = new ConversationStateStore(dir);
    const cli = makeFakeCli({
      candidates: [{ key: "h1/st-existing", title: "Streams Agy", status: "active", in_current_space: true }],
    });
    const syncedTitles = [];
    const lsClient = {
      available: true,
      async syncTitle(id, title) {
        syncedTitles.push([id, title]);
        return true;
      },
    };
    const seenTasks = [];
    const res = await runAgyReport({
      conversationId: "conv-1",
      cwd: "/repo/streams",
      transcriptPath: "/tmp/tx.jsonl",
      cli,
      lsClient,
      stateStore: store,
      readTranscript: () => ({
        messages: [
          { role: "user", text: "Add agy plugin" },
          { role: "assistant", text: "Implemented hooks" },
        ],
        userTurns: 1,
        lastStepIndex: 2,
      }),
      createGenerator: () => async (req) => {
        seenTasks.push(req.type);
        if (req.type === "enroll") {
          return {
            meaningful: true,
            stream_key: "h1/st-existing",
            session: { title: "Agy plugin" },
          };
        }
        if (req.type === "session") {
          return {
            changes: {
              title: "Agy hooks",
              status: "active",
              recap: { text: "Built agy plugin hooks and worker.", short: "Agy hooks" },
              next: { text: "Run end-to-end tests.", short: "Run tests" },
            },
            reference_proposals: [],
          };
        }
        return { changes: {} };
      },
    });

    assert.equal(res.reported, true);
    assert.deepEqual(seenTasks, ["enroll", "session", "stream"]);
    assert.ok(cli.calls.some(([name, id, input]) => name === "createSession" && id === "conv-1" && input.stream === "h1/st-existing"));
    assert.ok(!cli.calls.some(([name]) => name === "createStream"));
    assert.deepEqual(syncedTitles, [["conv-1", "Agy hooks"]]);

    // When session edit makes no changes (and no instructions), skip redundant stream report.
    const noChangeTasks = [];
    const third = await runAgyReport({
      conversationId: "conv-1",
      cwd: "/repo/streams",
      transcriptPath: "/tmp/tx.jsonl",
      cli,
      lsClient,
      stateStore: store,
      readTranscript: () => ({
        messages: [{ role: "user", text: "Add agy plugin" }, { role: "user", text: "Thanks" }],
        userTurns: 2,
        lastStepIndex: 4,
      }),
      createGenerator: () => async (req) => {
        noChangeTasks.push(req.type);
        return { changes: {}, reference_proposals: [] };
      },
    });
    assert.equal(third.reported, false);
    assert.deepEqual(noChangeTasks, ["session"]);

    // Creating a brand-new stream skips the redundant stream pass right after enrollment.
    const newStreamCli = makeFakeCli({ config: makeConfig() });
    const newStreamTasks = [];
    const createdRes = await runAgyReport({
      conversationId: "conv-new",
      cwd: "/repo/streams",
      transcriptPath: "/tmp/tx.jsonl",
      cli: newStreamCli,
      lsClient: { available: false },
      stateStore: store,
      readTranscript: () => ({
        messages: [{ role: "user", text: "Start fresh effort" }],
        userTurns: 1,
        lastStepIndex: 1,
      }),
      createGenerator: () => async (req) => {
        newStreamTasks.push(req.type);
        if (req.type === "enroll") {
          return {
            meaningful: true,
            stream: { title: "Fresh Effort", goal: { text: "Build fresh effort", short: "Fresh effort" } },
            session: { title: "Kickoff" },
          };
        }
        return {
          changes: { status: "active", recap: { text: "Started fresh effort.", short: "Kickoff" } },
          reference_proposals: [],
        };
      },
    });
    assert.equal(createdRes.reported, true);
    assert.deepEqual(newStreamTasks, ["enroll", "session"]);

    // Repeating with the same step index skips without calling generator again.
    const second = await runAgyReport({
      conversationId: "conv-1",
      cwd: "/repo/streams",
      transcriptPath: "/tmp/tx.jsonl",
      cli,
      lsClient,
      stateStore: store,
      readTranscript: () => ({
        messages: [{ role: "user", text: "Add agy plugin" }],
        userTurns: 1,
        lastStepIndex: 2,
      }),
      createGenerator: () => async () => {
        throw new Error("should not invoke generator for unchanged step index");
      },
    });
    assert.equal(second.reported, false);
    assert.equal(second.reason, "no_new_steps");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runAgyReport respects manual mode, manual enrollment, frequency, and agy.naming.session=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "streams-agy-gate-"));
  try {
    const store = new ConversationStateStore(dir);
    const manualCli = makeFakeCli({
      config: makeConfig({
        reporting: { mode: "manual", enrollment: "automatic", frequency: 1, context: "trimmed", session_logging: false },
      }),
    });
    const manualRes = await runAgyReport({
      conversationId: "conv-m",
      cwd: "/repo",
      transcriptPath: "/tmp/tx.jsonl",
      cli: manualCli,
      lsClient: { available: false },
      stateStore: store,
      readTranscript: () => ({ messages: [{ role: "user", text: "hi" }], userTurns: 1, lastStepIndex: 1 }),
      createGenerator: () => async () => {
        throw new Error("must not run in manual mode");
      },
    });
    assert.equal(manualRes.reason, "manual_mode");

    const freqCli = makeFakeCli({
      config: makeConfig({
        naming: { session: false },
        reporting: { mode: "automatic", enrollment: "manual", frequency: 2, context: "trimmed", session_logging: false },
      }),
    });
    const freqRes = await runAgyReport({
      conversationId: "conv-f",
      cwd: "/repo",
      transcriptPath: "/tmp/tx.jsonl",
      cli: freqCli,
      lsClient: { available: true, async syncTitle() { throw new Error("must not sync"); } },
      stateStore: store,
      readTranscript: () => ({ messages: [{ role: "user", text: "turn 1" }], userTurns: 1, lastStepIndex: 1 }),
      createGenerator: () => async () => {
        throw new Error("must wait for frequency");
      },
    });
    assert.equal(freqRes.reason, "frequency_wait");

    const enrollRes = await runAgyReport({
      conversationId: "conv-f",
      cwd: "/repo",
      transcriptPath: "/tmp/tx.jsonl",
      cli: freqCli,
      lsClient: { available: false },
      stateStore: store,
      readTranscript: () => ({ messages: [{ role: "user", text: "turn 2" }], userTurns: 2, lastStepIndex: 2 }),
      createGenerator: () => async () => {
        throw new Error("must not auto-enroll when enrollment=manual");
      },
    });
    assert.equal(enrollRes.reason, "manual_enrollment");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildSessionReportEdit and buildStreamReportEdit protect manual fields and filter invalid references", () => {
  const session = {
    title: { text: "Manual Tab", manual: true },
    status: "active",
    recap: null,
    next: null,
    directory: { path: "/repo/work", repository: { root: "/repo/work", branch: "main" } },
    references: {
      "docs/dropped.md": { kind: "document", name: "Dropped", purpose: "Old", role: "background", status: "dropped", manual: false },
      "https://example.com/pr/1": { kind: "pr", name: "PR 1", purpose: "Keep manual", role: "deliverable", status: "active", manual: true },
    },
  };
  const body = buildSessionReportEdit(
    session,
    { stream: "automatic", session: "automatic" },
    { title: "Overwrite Attempt", status: "waiting", branch: "feat/agy" },
    [
      { kind: "document", key: "/etc/passwd", name: "Outside", purpose: "Bad", role: "background", status: "active" },
      { kind: "document", key: "docs/dropped.md", name: "Re-add", purpose: "Bad", role: "background", status: "active" },
      { kind: "pr", key: "https://example.com/pr/1", name: "Renamed", purpose: "Changed", role: "brief", status: "fulfilled" },
      { kind: "document", key: "/repo/work/README.md", name: "Readme", purpose: "Docs", role: "deliverable", status: "active" },
    ]
  );

  assert.equal(body.changes.title, undefined);
  assert.equal(body.changes.status, "waiting");
  assert.equal(body.changes.directory.repository.branch, "feat/agy");
  assert.deepEqual(Object.keys(body.changes.references).sort(), ["README.md", "https://example.com/pr/1"]);
  assert.equal(body.changes.references["https://example.com/pr/1"].name, "PR 1");
  assert.equal(body.changes.references["https://example.com/pr/1"].status, "fulfilled");
  assert.equal(body.changes.references["https://example.com/pr/1"].manual, true);

  const ghSession = {
    ...session,
    directory: { path: "/repo/work", repository: { url: "git@ddoghq.github.com:ddoghq/spanwide.git", branch: "main" } },
    references: {},
  };
  const ghBody = buildSessionReportEdit(
    ghSession,
    { stream: "automatic", session: "automatic" },
    {},
    [
      { kind: "pr", key: "#65", name: "PR 65", purpose: "Under review", role: "brief", status: "active" },
      { kind: "issue", key: "#12", name: "Issue 12", purpose: "Linked bug", role: "background", status: "active" },
    ]
  );
  assert.deepEqual(Object.keys(ghBody.changes.references).sort(), [
    "https://github.com/ddoghq/spanwide/issues/12",
    "https://github.com/ddoghq/spanwide/pull/65",
  ]);

  const streamBody = buildStreamReportEdit(
    { title: { text: "Locked Stream", manual: true }, goal: { text: "Locked Goal", short: null, manual: true } },
    { stream: "automatic", session: "automatic" },
    { title: "New Title", goal: { text: "New Goal", short: "Goal" } }
  );
  assert.equal(streamBody, null);
});

test("createAgyCliGenerator isolates cwd/HOME for gateway wrappers, retries without --effort when unsupported, and cleans up native agy conversations", async () => {
  // 1. Gateway wrapper (aigw-openweights-agy): isolates cwd + HOME, passes --effort low, retries without --effort if rejected.
  const gwCalls = [];
  const gwDeleted = [];
  let rejectEffortOnce = true;
  const gwGenerator = createAgyCliGenerator({
    command: "aigw-openweights-agy",
    model: "gemini-4-hydrogen",
    parentConversationId: "parent-conv",
    env: { HOME: "/Users/example", PATH: "/usr/bin" },
    runner: async (program, args, options) => {
      gwCalls.push({ program, args, options });
      if (rejectEffortOnce && args.includes("--effort")) {
        rejectEffortOnce = false;
        return {
          code: 1,
          stdout: "",
          stderr: "model has no configurable effort levels",
        };
      }
      return {
        code: 0,
        stdout: [
          JSON.stringify({ event: "init", conversation_id: "ephemeral-conv" }),
          JSON.stringify({
            event: "result",
            result: {
              conversation_id: "ephemeral-conv",
              status: "SUCCESS",
              structured_output: { meaningful: true, session: { title: "Agy config" }, stream: { title: "Streams" } },
            },
          }),
        ].join("\n") + "\n",
        stderr: "",
      };
    },
    lsClient: {
      available: true,
      async deleteConversation(id) {
        gwDeleted.push(id);
        return true;
      },
    },
  });

  const out = await gwGenerator({
    type: "enroll",
    working_directory_name: "streams",
    catalog: { session: null, stream: null, naming: { stream: "automatic", session: "automatic" } },
    messages: [{ role: "user", text: "Add agy config" }],
  });

  assert.equal(out.meaningful, true);
  assert.equal(gwCalls.length, 2);
  assert.equal(gwCalls[0].program, "aigw-openweights-agy");
  assert.ok(!gwCalls[0].args.includes("-p"));
  assert.equal(gwCalls[0].args[gwCalls[0].args.indexOf("--input-format") + 1], "stream-json");
  assert.equal(gwCalls[0].args[gwCalls[0].args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(gwCalls[0].args[gwCalls[0].args.indexOf("--model") + 1], "gemini-4-hydrogen");
  assert.equal(gwCalls[0].args[gwCalls[0].args.indexOf("--effort") + 1], "low");
  assert.ok(gwCalls[0].args.includes("--disable-slash-commands"));
  assert.ok(gwCalls[0].args.includes("--sandbox"));
  assert.equal(gwCalls[0].options.env.STREAMS_AGY_WORKER, "1");
  assert.ok(gwCalls[0].options.env.HOME && gwCalls[0].options.env.HOME !== "/Users/example");
  assert.notEqual(gwCalls[0].options.cwd, "/repo/work");
  // Retry dropped --effort, and subsequent call remembers effortSupported=false.
  assert.ok(!gwCalls[1].args.includes("--effort"));
  // Isolated HOME cleans up on disk without touching parent LS.
  assert.deepEqual(gwDeleted, []);
  const stdinMsg = JSON.parse(gwCalls[0].options.stdin.trim());
  assert.equal(stdinMsg.event, "user");
  assert.ok(stdinMsg.message.content.includes("Add agy config"));
  assert.ok(stdinMsg.message.content.includes("finish"));

  // 2. Native agy: isolates cwd, keeps HOME intact, deletes via LS and falls back to `conversations clean`.
  const nativeCalls = [];
  const nativeGenerator = createAgyCliGenerator({
    command: "agy",
    model: null,
    parentConversationId: "parent-conv",
    env: { HOME: "/Users/example", PATH: "/usr/bin" },
    runner: async (program, args, options) => {
      nativeCalls.push({ program, args, options });
      if (args[0] === "conversations") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          event: "result",
          result: {
            conversation_id: "ephemeral-native",
            status: "SUCCESS",
            response: "```json\n{\"changes\":{}}\n```",
          },
        }),
        stderr: "",
      };
    },
    lsClient: {
      available: true,
      async deleteConversation() {
        throw new Error("parent LS exited");
      },
    },
  });

  const nativeOut = await nativeGenerator({
    type: "stream",
    catalog: {
      stream: { id: "st-1", title: { text: "S", manual: false }, goal: null },
      session: null,
      naming: { stream: "automatic", session: "automatic" },
    },
    messages: [],
  });
  assert.deepEqual(nativeOut, { changes: {} });
  assert.equal(nativeCalls[0].options.env.HOME, undefined);
  assert.deepEqual(nativeCalls[1].args, ["conversations", "clean", "--yes", "ephemeral-native"]);
});

test("ConversationStateStore coalesces concurrent workers via pending marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "streams-agy-lock-"));
  try {
    const store = new ConversationStateStore(dir);
    const release = store.tryAcquire("conv-lock", { step: 1 });
    assert.equal(typeof release, "function");

    const second = store.tryAcquire("conv-lock", { step: 2 });
    assert.equal(second, null);

    assert.deepEqual(store.consumePending("conv-lock"), { step: 2 });
    assert.equal(store.consumePending("conv-lock"), null);
    release();

    const third = store.tryAcquire("conv-lock", { step: 3 });
    assert.equal(typeof third, "function");
    third();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runSessionStart labels terminal, resumes parked session, and syncs title", async () => {
  const cli = makeFakeCli({
    session: {
      host_id: "h1",
      harness: "agy",
      id: "conv-s",
      stream_id: "st-1",
      title: { text: "Resumed Lane", manual: false },
      status: "parked",
    },
  });
  const synced = [];
  const res = await runSessionStart({
    conversationId: "conv-s",
    cli,
    lsClient: {
      available: true,
      async syncTitle(id, title) {
        synced.push([id, title]);
        return true;
      },
    },
  });
  assert.equal(res.enrolled, true);
  assert.ok(cli.calls.some(([name, sKey, stKey]) => name === "writeSessionLabel" && sKey === "h1/agy/conv-s" && stKey === "h1/st-1"));
  assert.ok(cli.calls.some(([name, id, action]) => name === "markLifecycle" && id === "conv-s" && action === "resume"));
  assert.deepEqual(synced, [["conv-s", "Resumed Lane"]]);
});

test("agy prompts come directly from shared prompts/reporting.mjs (aligned with Pi)", () => {
  const catalog = {
    stream: {
      id: "st-1",
      title: { text: "Streams", manual: false },
      goal: { text: "Track work", short: "Track work", manual: false },
    },
    session: {
      id: "conv-1",
      title: { text: "Shared Prompts", manual: false },
      status: "active",
      recap: null,
      next: null,
      directory: { path: "/repo/streams", repository: { root: "/repo/streams", branch: "main" } },
      references: {},
    },
    naming: { stream: "automatic", session: "automatic" },
  };

  const sessionTask = buildInferenceTask({
    type: "session",
    catalog,
    messages: [{ role: "user", text: "Share prompts" }],
  });
  assert.ok(sessionTask.prompt.includes(buildSessionEditingPrompt({ outputMode: "json" })));
  assert.ok(sessionTask.prompt.includes(sessionTitlePrompt));
  assert.equal(sessionTask.schema.properties.changes.properties.status.description, SESSION_FIELD_DESCRIPTIONS.status);

  const streamTask = buildInferenceTask({ type: "stream", catalog, messages: [] });
  assert.ok(streamTask.prompt.includes(streamTitlePrompt));

  // Verify Pi tool-mode output retains record_card phrasing while sharing the same rules.
  const piSessionPrompt = buildTaskSystemPrompt("session", {
    allowed: ["title", "status", "recap", "next"],
    outputMode: "tool",
  });
  assert.ok(piSessionPrompt.includes("Call record_card exactly once matching its schema."));
  assert.ok(piSessionPrompt.includes("Read Recap and Next together before calling record_card."));
  assert.ok(piSessionPrompt.includes(sessionTitlePrompt));
});
