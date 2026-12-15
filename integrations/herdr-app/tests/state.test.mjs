import test from "node:test";
import assert from "node:assert/strict";
import {
  LABEL_SESSION,
  LABEL_STREAM,
  LABEL_SAVED,
  LABEL_HERDR_SPACE,
  LABEL_HERDR_TAB,
  SHARED_TERMINAL_MARKS_KEY,
  SESSION_STATUSES,
  normalizeSession,
  normalizeStream,
  sessionRowSubtitle,
  resolveRole,
  parseTerminalAddress,
  recordHostId,
  qualifyForMachine,
  unqualifyForMachine,
  observeNoticeToken,
  runningSessionTerminals,
  indexLive,
  resolveSidebarView,
  resolveTabRenameTarget,
  resolveTabRenameTargets,
  resolveSpaceRenameTargets,
  isResumeArgvForSession,
  findActiveOrLaunchingSessionTarget,
  findTargetSpaceForStream,
  effectiveSessionStatus,
  resolveDocumentViewerMode,
  buildReferenceItems,
  prepareNativeContent,
  groupHostStreams,
  formatHostStreamMeta,
  unreadableNotice,
  hostStreamsEmptyMessage,
  formatRelativeAge,
  sessionActivityTimestamp,
  formatActivityTooltip,
  referenceKey,
  findLivePaneForStream,
  findLivePaneForSession,
  sessionForFramePane,
  buildMoveCandidates,
  foldersDiffer,
  resolveStreamSpaceMap,
  resolveSessionSpaceStatus,
  statusToTerminalMark,
  buildSharedTerminalMarks,
  groupStreamSessions,
  extractCliError,
  streamBulkActionState,
  findSpaceForStream,
  dispatchReferencePresentation,
  StreamsCoordinator,
} from "../state.js";

function makeSessionJson({
  host = "h1",
  harness = "pi",
  id = "sess-1",
  stream_id = "st-1",
  title = "Implement CLI",
  status = "active",
  recap = "Drafted parser",
  next = "Finish docs",
  directory = { path: "/work/repo", repository: null },
  references = {},
  artifacts = {},
  document_files = {},
  updated_at_ms = 1_700_000_000_000,
} = {}) {
  return {
    key: `${host}/${harness}/${id}`,
    host_id: host,
    harness,
    id,
    stream_id,
    title: { text: title, manual: false },
    status,
    recap: recap ? { text: recap, short: null } : null,
    next: next ? { text: next, short: null } : null,
    directory,
    references,
    artifacts,
    document_files,
    revision: 1,
    updated_at_ms,
  };
}

function makeStreamJson({
  host = "h1",
  id = "st-1",
  title = "CLI Redesign",
  goal = "Organize commands by entity",
  status = "active",
  sessions = [],
  unreadable = [],
  last_activity_ms = 1_700_000_000_000,
} = {}) {
  return {
    key: `${host}/${id}`,
    host_id: host,
    id,
    title: { text: title, manual: false },
    goal: goal ? { text: goal, short: null, manual: false } : null,
    status,
    sessions,
    unreadable,
    last_activity_ms,
    revision: 1,
    updated_at_ms: last_activity_ms,
  };
}

function createFakeRunner(handlers = {}) {
  const calls = [];
  let desktopSeq = 0;
  const exec = async (bin, args, opts = undefined) => {
    calls.push(opts?.on ? { bin, args, on: opts.on } : { bin, args });
    if (handlers.onExec) {
      const custom = await handlers.onExec(bin, args, opts);
      if (custom !== undefined) return custom;
    }
    if (bin === "hc") {
      if (handlers.hc) return handlers.hc(args, opts);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (bin === "herdr-app") {
      if (handlers.herdrApp) return handlers.herdrApp(args, opts);
      if (args[0] === "do" && (args[1] === "space.new" || args[1] === "tab.new")) {
        const payload = args[2] ? JSON.parse(args[2]) : {};
        desktopSeq += 1;
        const machine =
          args[1] === "space.new"
            ? payload.machine || null
            : typeof payload.space === "string" && payload.space.includes("/")
              ? payload.space.split("/")[0]
              : null;
        const q = (id) => (machine ? `${machine}/${id}` : id);
        const space = args[1] === "tab.new" && payload.space ? payload.space : q(`sp-new-${desktopSeq}`);
        return {
          code: 0,
          stdout: JSON.stringify({
            space,
            tab: q(`tb-new-${desktopSeq}`),
            pane: q(`p-new-${desktopSeq}`),
            terminal: q(`t-new-${desktopSeq}`),
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (args[0] === "config" && args[1] === "get" && args[2] === "herdr") {
      const herdr = handlers.herdrConfig ?? {
        naming: { tab: true, workspace: true },
        viewer: { mode: "editor", placement: "pane-right" },
      };
      return { code: 0, stdout: JSON.stringify({ herdr }), stderr: "" };
    }
    if (args[0] === "session" && args[1] === "show") {
      const key = args[2];
      const found = handlers.sessions?.[key];
      if (!found) {
        return {
          code: 1,
          stdout: JSON.stringify({ error: { kind: "not-found", message: `no Session ${key}` } }),
          stderr: "",
        };
      }
      return { code: 0, stdout: JSON.stringify(found), stderr: "" };
    }
    if (args[0] === "stream" && args[1] === "show") {
      const key = args[2];
      const found = handlers.streams?.[key];
      if (!found) {
        return {
          code: 1,
          stdout: JSON.stringify({ error: { kind: "not-found", message: `no Stream ${key}` } }),
          stderr: "",
        };
      }
      return { code: 0, stdout: JSON.stringify(found), stderr: "" };
    }
    if (args[0] === "stream" && args[1] === "list") {
      if (handlers.streamListError) {
        return {
          code: 1,
          stdout: JSON.stringify({ error: { kind: "error", message: handlers.streamListError } }),
          stderr: "",
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          items: handlers.streamList ?? [],
          unreadable: handlers.streamListUnreadable ?? [],
          more: false,
        }),
        stderr: "",
      };
    }
    if (args[0] === "session" && args[1] === "list") {
      if (handlers.sessionList) {
        const res = handlers.sessionList(args);
        return { code: 0, stdout: JSON.stringify(res), stderr: "" };
      }
      const keyFlags = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--key" && args[i + 1]) keyFlags.push(args[i + 1]);
      }
      if (keyFlags.length > 0) {
        const items = keyFlags.map((k) => handlers.sessions?.[k]).filter(Boolean);
        return { code: 0, stdout: JSON.stringify({ items, unreadable: [], more: false }), stderr: "" };
      }
      const streamIdx = args.indexOf("--stream");
      const streamKey = streamIdx >= 0 ? args[streamIdx + 1] : null;
      const items = Object.values(handlers.sessions ?? {}).filter(
        (s) => !streamKey || `${s.host_id}/${s.stream_id}` === streamKey
      );
      return { code: 0, stdout: JSON.stringify({ items, unreadable: [], more: false }), stderr: "" };
    }
    if (args[0] === "session" && args[1] === "document" && args[2] === "read") {
      const body = handlers.documentRead?.(args[3], args[4]);
      if (body === undefined) {
        return { code: 1, stdout: "", stderr: "document not found" };
      }
      return { code: 0, stdout: body, stderr: "" };
    }
    if (args[0] === "artifact" && args[1] === "read") {
      const body = handlers.artifactRead?.(args[2]);
      if (body === undefined) {
        return { code: 1, stdout: "", stderr: "artifact not found" };
      }
      return { code: 0, stdout: body, stderr: "" };
    }
    if (args[0] === "session" && args[1] === "edit") {
      if (handlers.sessionEdit) {
        return handlers.sessionEdit(args);
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected command: ${bin} ${args.join(" ")}` };
  };
  return { exec, calls };
}

test("resolveRole selects popup, frame, viewer, and sidebar roles deterministically", () => {
  assert.equal(resolveRole({ role: "popup" }), "popup");
  assert.equal(resolveRole({ role: "frame" }), "frame");
  assert.equal(resolveRole({ role: "viewer" }), "viewer");
  assert.equal(resolveRole({ role: "sidebar", pane: "p1" }), "sidebar");
  assert.equal(resolveRole({ kind: "reference-viewer", filename: "a.md" }), "viewer");
  assert.equal(resolveRole({ kind: "session-popup" }), "popup");
  assert.equal(resolveRole({ pane: "p1", terminal: "t1" }), "frame");
  assert.equal(resolveRole({ terminal: "t1" }), "frame");
  assert.equal(resolveRole({}), "sidebar");
});

test("observeNoticeToken combines local and remote terminal streams.saved tokens", () => {
  const token = observeNoticeToken(
    [
      { address: "t2", labels: { [LABEL_SAVED]: "u2" } },
      { address: "t1", labels: { [LABEL_SAVED]: "u1" } },
      { address: "remote/t3", labels: { [LABEL_SAVED]: "u3" } },
      { id: "t4", machine: null, labels: { [LABEL_SAVED]: "u4" } },
      { id: "remote/t5", machine: "remote", labels: { [LABEL_SAVED]: "u5" } },
      { id: "t6", machine: "remote", labels: { [LABEL_SAVED]: "u6" } },
    ],
    LABEL_SAVED
  );
  assert.equal(token, "remote/t3:u3|remote/t5:u5|remote/t6:u6|t1:u1|t2:u2|t4:u4");
});

test("refresh_reads_the_focused_session", async () => {
  const s1 = makeSessionJson({
    id: "s1",
    stream_id: "abc12345",
    title: "Session One",
    references: {
      "https://github.com/org/repo/pull/43": {
        kind: "pr",
        name: "PR 43",
        purpose: "Implements entity CLI",
        role: "deliverable",
        status: "active",
        manual: false,
      },
    },
  });
  const st = makeStreamJson({
    id: "abc12345",
    title: "CLI Redesign",
    sessions: [s1],
  });
  const runner = createFakeRunner({
    sessions: { [s1.key]: s1 },
    streams: { [st.key]: st },
  });
  const coord = new StreamsCoordinator({ exec: runner.exec });

  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [
      {
        address: "t1",
        state: "live",
        labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st.key },
      },
    ],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t1", program: { agent: "pi" } }],
    agents: [{ address: "t1", agent: "pi" }],
  });

  const cliCalls = runner.calls.filter((c) => c.bin === "streams").map((c) => c.args);
  assert.deepEqual(cliCalls, [
    ["config", "get", "herdr", "--json"],
    ["session", "show", s1.key, "--json"],
    ["stream", "show", st.key, "--json"],
  ]);
  const sess = coord.sessions.get(s1.key);
  assert.equal(sess?.key, s1.key);
  assert.equal(sess?.stream, st.key);
  assert.equal(sess?.detail, true);
  assert.equal(coord.streams.get(st.key)?.key, st.key);
});

test("focus_change_in_a_tab_refreshes", async () => {
  const s1 = makeSessionJson({ id: "s1", stream_id: "st1", title: "First" });
  const s2 = makeSessionJson({
    id: "s2",
    stream_id: "st1",
    title: "Second",
    references: {
      "docs/plan.md": {
        kind: "document",
        name: "Plan",
        purpose: "Second session's brief",
        role: "brief",
        status: "active",
        manual: true,
      },
    },
  });
  const st = makeStreamJson({ id: "st1", title: "Work", sessions: [s1, s2] });
  const runner = createFakeRunner({
    sessions: { [s1.key]: s1, [s2.key]: s2 },
    streams: { [st.key]: st },
  });
  const coord = new StreamsCoordinator({ exec: runner.exec });
  const common = {
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1", "t2"],
    terminalList: [
      { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st.key } },
      { address: "t2", state: "live", labels: { [LABEL_SESSION]: s2.key, [LABEL_STREAM]: st.key } },
    ],
    panes: [
      { pane: "p1", tab: "tab1", terminal: "t1", program: { agent: "pi" } },
      { pane: "p2", tab: "tab1", terminal: "t2", program: { agent: "pi" } },
    ],
    agents: [
      { address: "t1", agent: "pi" },
      { address: "t2", agent: "pi" },
    ],
  };

  await coord.observe({ ...common, focusedTerminal: "t1" });
  const live1 = indexLive({ ...common, focusedTerminal: "t1" }, { sessions: coord.sessions });
  const view1 = resolveSidebarView({
    sessions: coord.sessions,
    streams: coord.streams,
    live: live1,
  });
  assert.equal(view1.view, "session");
  assert.equal(view1.session.key, s1.key);
  assert.equal(buildReferenceItems(view1.session).length, 0);

  await coord.observe({ ...common, focusedTerminal: "t2" });
  const live2 = indexLive({ ...common, focusedTerminal: "t2" }, { sessions: coord.sessions });
  const view2 = resolveSidebarView({
    sessions: coord.sessions,
    streams: coord.streams,
    live: live2,
  });
  assert.equal(view2.view, "session");
  assert.equal(view2.session.key, s2.key);
  const refs2 = buildReferenceItems(view2.session);
  assert.equal(refs2.length, 1);
  assert.equal(refs2[0].title, "Plan");

  const showCalls = runner.calls
    .filter((c) => c.bin === "streams" && c.args[0] === "session" && c.args[1] === "show")
    .map((c) => c.args[2]);
  assert.deepEqual(showCalls, [s1.key, s2.key]);
});

test("stale_session_label_is_ignored", async () => {
  const hostStream = makeStreamJson({ id: "st-pick", title: "Pick Me" });
  const runner = createFakeRunner({
    sessions: {},
    streamList: [hostStream],
  });
  const coord = new StreamsCoordinator({ exec: runner.exec });

  // Case 1: `streams.session` points to a deleted/missing Session -> falls back to picker.
  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t-stale"],
    focusedTerminal: "t-stale",
    terminalList: [
      { address: "t-stale", state: "live", labels: { [LABEL_SESSION]: "h1/pi/deleted" } },
    ],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t-stale", program: { agent: "pi" } }],
    agents: [{ address: "t-stale", agent: "pi" }],
  });
  assert.equal(coord.staleSessionKeys.has("h1/pi/deleted"), true);
  assert.equal(coord.sessions.has("h1/pi/deleted"), false);
  assert.equal(coord.getStreamList().items.length, 1);

  // Case 2: terminal carries `streams.session` but has no live Pi agent -> ignored without `session show`.
  runner.calls.length = 0;
  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab2",
    visibleTerminals: ["t-shell"],
    focusedTerminal: "t-shell",
    terminalList: [
      { address: "t-shell", state: "live", labels: { [LABEL_SESSION]: "h1/pi/old-pi" } },
    ],
    panes: [{ pane: "p2", tab: "tab2", terminal: "t-shell", program: { agent: null } }],
    agents: [],
  });
  assert.equal(
    runner.calls.some((c) => c.args[0] === "session" && c.args[1] === "show"),
    false
  );
  assert.equal(coord.sessions.has("h1/pi/old-pi"), false);
});

test("sidebar_shows_the_stream_id", async () => {
  const s1 = makeSessionJson({ id: "s1", stream_id: "8a9b0c1d-stream" });
  const st = makeStreamJson({ id: "8a9b0c1d-stream", title: "Visible ID", sessions: [s1] });
  const runner = createFakeRunner({
    sessions: { [s1.key]: s1 },
    streams: { [st.key]: st },
  });
  const coord = new StreamsCoordinator({ exec: runner.exec });
  const snap = {
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [
      { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st.key } },
    ],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t1", program: { agent: "pi" } }],
    agents: [{ address: "t1", agent: "pi" }],
  };
  await coord.observe(snap);

  const live = indexLive(snap, { sessions: coord.sessions });
  const view = resolveSidebarView({
    sessions: coord.sessions,
    streams: coord.streams,
    live,
  });
  assert.equal(view.view, "session");
  assert.equal(view.stream.id, "8a9b0c1d-stream");
});

test("space_is_found_from_stream_labels", () => {
  const terminals = [
    { address: "t1", labels: { [LABEL_STREAM]: "h1/st-a", [LABEL_HERDR_SPACE]: "space-alpha" } },
    { address: "t2", labels: { [LABEL_STREAM]: "h1/st-b", [LABEL_HERDR_SPACE]: "space-beta" } },
    { address: "remote/t3", labels: { [LABEL_STREAM]: "h1/st-c", [LABEL_HERDR_SPACE]: "remote-sp" } },
  ];
  assert.equal(findSpaceForStream(terminals, "h1/st-b"), "space-beta");
  assert.equal(findSpaceForStream(terminals, "h1/st-c"), null);
  assert.equal(findSpaceForStream(terminals, "h1/missing"), null);
});

test("opening_reuses_a_running_session", async () => {
  const runningSess = makeSessionJson({
    id: "s-run",
    stream_id: "st1",
    title: "Running Task",
    status: "active",
    directory: { path: "/work/a", repository: null },
  });
  const stoppedSess = makeSessionJson({
    id: "s-stop",
    stream_id: "st1",
    title: "Stopped Task",
    status: "active",
    directory: { path: "/work/b", repository: null },
  });
  const st = makeStreamJson({
    id: "st1",
    title: "Existing Effort",
    sessions: [runningSess, stoppedSess],
  });
  const runner = createFakeRunner({
    sessions: { [runningSess.key]: runningSess, [stoppedSess.key]: stoppedSess },
    streams: { [st.key]: st },
  });
  let seq = 0;
  const coord = new StreamsCoordinator({ exec: runner.exec, newId: () => `id${++seq}` });
  const windowCommands = [];
  const focusedTerminals = [];

  const result = await coord.openWork(
    {
      stream: "h1/st1",
      spaces: [{ id: "space-existing", name: "Existing Effort", machine: null, tabs: [{ id: "tb1" }] }],
      terminalList: [
        {
          address: "t-live",
          state: "live",
          labels: {
            [LABEL_SESSION]: runningSess.key,
            [LABEL_STREAM]: "h1/st1",
            [LABEL_HERDR_SPACE]: "space-existing",
          },
        },
      ],
      panes: [{ pane: "p1", tab: "tb1", terminal: "t-live", program: { agent: "pi" } }],
      agents: [{ address: "t-live", agent: "pi" }],
    },
    {
      run: (cmd, args) => windowCommands.push({ cmd, args }),
      focusTerminal: (term) => focusedTerminals.push(term),
    }
  );

  assert.equal(result.ok, true);
  assert.equal(result.space, "space-existing");
  // Lead session is already open -> focuses its pane directly; missing sibling opens via tab.new with focus:false.
  assert.deepEqual(windowCommands, [{ cmd: "pane.focus", args: { pane: "p1" } }]);
  assert.equal(result.reused.length, 1);
  assert.equal(result.launched.length, 1);
  assert.equal(result.launched[0].session, stoppedSess.key);

  const appRuns = runner.calls.filter((c) => c.bin === "herdr-app");
  assert.equal(appRuns.length, 1);
  assert.equal(appRuns[0].args[0], "do");
  assert.equal(appRuns[0].args[1], "tab.new");
  assert.deepEqual(JSON.parse(appRuns[0].args[2]), {
    space: "space-existing",
    name: "Stopped Task",
    folder: "/work/b",
    argv: ["streams", "session", "resume", stoppedSess.key],
    focus: false,
  });
});

test("opening_keeps_parked_sessions", async () => {
  const active = makeSessionJson({ id: "s-act", stream_id: "st1", title: "Active One", status: "active", directory: { path: "/work/a", repository: null } });
  const parked = makeSessionJson({ id: "s-park", stream_id: "st1", title: "Parked Two", status: "parked", directory: { path: "/work/b", repository: null } });
  const done = makeSessionJson({ id: "s-done", stream_id: "st1", status: "done", directory: { path: "/work/c", repository: null } });
  const closed = makeSessionJson({ id: "s-closed", stream_id: "st1", status: "closed", directory: { path: "/work/d", repository: null } });
  const claude = makeSessionJson({ id: "s-claude", harness: "claude", stream_id: "st1", status: "active", directory: { path: "/work/e", repository: null } });
  const noDir = makeSessionJson({ id: "s-nodir", stream_id: "st1", status: "parked", directory: null });
  const st = makeStreamJson({ id: "st1", title: "Parked Stream", sessions: [active, parked, done, closed, claude, noDir] });

  const runner = createFakeRunner({
    sessions: {
      [active.key]: active,
      [parked.key]: parked,
      [done.key]: done,
      [closed.key]: closed,
      [claude.key]: claude,
      [noDir.key]: noDir,
    },
    streams: { [st.key]: st },
  });
  let seq = 0;
  const coord = new StreamsCoordinator({ exec: runner.exec, newId: () => `k${++seq}` });
  coord.recordHostMachine("h1", null);

  const result = await coord.openWork({ stream: "h1/st1", terminalList: [], panes: [], agents: [] }, {});
  assert.equal(result.ok, true);
  assert.equal(result.space, "sp-new-1");
  assert.deepEqual(
    result.launched.map((item) => item.session),
    [active.key, parked.key]
  );
  // First session creates the named space focused; second appends a tab to that space with focus:false.
  const appRuns = runner.calls.filter((c) => c.bin === "herdr-app");
  assert.equal(appRuns.length, 2);
  assert.equal(appRuns[0].args[1], "space.new");
  assert.deepEqual(JSON.parse(appRuns[0].args[2]), {
    name: "Parked Stream",
    tab: "Active One",
    folder: "/work/a",
    argv: ["streams", "session", "resume", active.key],
    machine: "",
    focus: true,
  });
  assert.equal(appRuns[1].args[1], "tab.new");
  assert.deepEqual(JSON.parse(appRuns[1].args[2]), {
    space: "sp-new-1",
    name: "Parked Two",
    folder: "/work/b",
    argv: ["streams", "session", "resume", parked.key],
    focus: false,
  });
  assert.equal(coord.spaceBindings.get("sp-new-1"), "h1/st1");
  assert.deepEqual(result.missingDirectory, [noDir.key]);
  assert.match(coord.actionError?.message ?? "", /s-nodir/);
});

test("refresh_relabels_a_moved_session", async () => {
  const moved = makeSessionJson({ id: "s-moved", stream_id: "st-new", title: "Moved Session" });
  const newStream = makeStreamJson({ id: "st-new", title: "New Stream", sessions: [moved] });
  const runner = createFakeRunner({
    sessions: { [moved.key]: moved },
    streams: { [newStream.key]: newStream },
  });
  const coord = new StreamsCoordinator({ exec: runner.exec });

  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [
      {
        address: "t1",
        state: "live",
        labels: {
          [LABEL_SESSION]: moved.key,
          [LABEL_STREAM]: "h1/st-old",
        },
      },
    ],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t1", program: { agent: "pi" } }],
    agents: [{ address: "t1", agent: "pi" }],
  });

  const hcLabels = runner.calls.filter((c) => c.bin === "hc");
  assert.deepEqual(hcLabels, [
    { bin: "hc", args: ["label", "t1", "streams.stream=h1/st-new"] },
  ]);
});

test("references cover pr, issue, link, document, and artifact kinds and hide dropped entries", async () => {
  const session = makeSessionJson({
    id: "s-refs",
    stream_id: "st1",
    references: {
      "https://github.com/org/repo/pull/43": {
        kind: "pr",
        name: "PR 43",
        purpose: "Main implementation",
        role: "deliverable",
        status: "active",
        manual: false,
      },
      "https://github.com/org/repo/issues/9": {
        kind: "issue",
        name: "Issue 9",
        purpose: "Blocked on upstream",
        role: "dependency",
        status: "active",
        manual: true,
      },
      "https://example.com/spec": {
        kind: "link",
        name: "RFC Spec",
        purpose: "External specification",
        role: "background",
        status: "active",
        manual: false,
      },
      "docs/plan.md": {
        kind: "document",
        name: "Plan",
        purpose: "Design brief",
        role: "brief",
        status: "active",
        manual: true,
      },
      "https://github.com/org/repo/issues/99": {
        kind: "issue",
        name: "Dropped Issue",
        purpose: "Irrelevant",
        role: "background",
        status: "dropped",
        manual: true,
      },
    },
    artifacts: {
      "assessment.md": { description: "Audit findings" },
    },
    document_files: {
      "docs/plan.md": { status: "available", path: "/work/repo/docs/plan.md" },
    },
  });

  const items = buildReferenceItems(session);
  assert.deepEqual(
    items.map((i) => ({ kind: i.kind, title: i.title })),
    [
      { kind: "pr", title: "PR 43" },
      { kind: "issue", title: "Issue 9" },
      { kind: "document", title: "Plan" },
      { kind: "link", title: "RFC Spec" },
      { kind: "artifact", title: "assessment.md" },
    ]
  );

  // Open each of the 5 reference kinds:
  // 1-3. pr, issue, link -> openUrl
  const runner = createFakeRunner({
    herdrConfig: { naming: { tab: true }, viewer: { mode: "native", placement: "floating" } },
    documentRead: (sess, path) => (sess === session.key && path === "docs/plan.md" ? "# Plan\n" : undefined),
    artifactRead: (key) => (key === `${session.key}/assessment.md` ? "# Findings\n" : undefined),
  });
  const coord = new StreamsCoordinator({ exec: runner.exec });
  coord.recordHostMachine("h1", null);
  const openedUrls = [];
  const overlays = [];
  const windowRuns = [];

  for (const kind of ["pr", "issue", "link"]) {
    const item = items.find((i) => i.kind === kind);
    await coord.openReference(item.reference, {
      openUrl: (u) => openedUrls.push(u),
    });
  }
  assert.deepEqual(openedUrls, [
    "https://github.com/org/repo/pull/43",
    "https://github.com/org/repo/issues/9",
    "https://example.com/spec",
  ]);

  // 4. document in native mode -> `session document read` -> overlay
  const docItem = items.find((i) => i.kind === "document");
  await coord.openReference(docItem.reference, {
    openOverlay: (o) => overlays.push(o),
  });
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0].props.content, "# Plan\n");

  // 4b. document in editor mode -> `session document view` launch command
  await coord.openReference(docItem.reference, {
    mode: "editor",
    placement: "pane-right",
    targetPaneId: "p1",
    run: (cmd, args) => windowRuns.push({ cmd, args }),
  });
  assert.deepEqual(windowRuns.at(-1), {
    cmd: "pane.split",
    args: {
      direction: "right",
      pane: "p1",
      argv: ["streams", "session", "document", "view", session.key, "docs/plan.md", "--mode", "editor"],
    },
  });

  // 5. artifact in native mode -> `artifact read` -> overlay
  const artItem = items.find((i) => i.kind === "artifact");
  await coord.openReference(artItem.reference, {
    openOverlay: (o) => overlays.push(o),
  });
  assert.equal(overlays.length, 2);
  assert.equal(overlays[1].props.content, "# Findings\n");

  // 5b. artifact in terminal mode -> `artifact view` launch command
  await coord.openReference(artItem.reference, {
    mode: "less",
    placement: "tab",
    activeSpaceId: "sp1",
    run: (cmd, args) => windowRuns.push({ cmd, args }),
  });
  assert.deepEqual(windowRuns.at(-1), {
    cmd: "tab.new",
    args: {
      space: "sp1",
      name: "assessment.md",
      argv: ["streams", "artifact", "view", `${session.key}/assessment.md`, "--mode", "less"],
    },
  });
});

test("resolveDocumentViewerMode handles local, remote, cross-machine, artifact, and explicit overrides", () => {
  // Local documents
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      viewerMode: "system",
      targetMachine: null,
      activeMachine: null,
    }),
    "system"
  );
  // Local document viewed from a remote space still runs system opener on the local desktop.
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      viewerMode: "system",
      targetMachine: null,
      activeMachine: "retriever",
    }),
    "system"
  );
  // Explicit editor override on local doc while on local space.
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      explicitMode: "editor",
      viewerMode: "system",
      targetMachine: null,
      activeMachine: null,
    }),
    "editor"
  );
  // Explicit editor override on cross-machine document still degrades to native (pane spawns on activeMachine).
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      explicitMode: "editor",
      viewerMode: "editor",
      targetMachine: "retriever",
      activeMachine: null,
    }),
    "native"
  );
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      explicitMode: "editor",
      viewerMode: "system",
      targetMachine: null,
      activeMachine: "retriever",
    }),
    "native"
  );
  // Remote documents on same remote space
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      viewerMode: "system",
      remoteViewerMode: null,
      targetMachine: "retriever",
      activeMachine: "retriever",
    }),
    "native"
  );
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      viewerMode: "system",
      remoteViewerMode: "hunk",
      targetMachine: "retriever",
      activeMachine: "retriever",
    }),
    "hunk"
  );
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      viewerMode: "editor",
      remoteViewerMode: null,
      targetMachine: "retriever",
      activeMachine: "retriever",
    }),
    "editor"
  );
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      viewerMode: "editor",
      remoteViewerMode: "native",
      targetMachine: "retriever",
      activeMachine: "retriever",
    }),
    "native"
  );
  // Explicit system on remote document or artifact always degrades to native.
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      explicitMode: "system",
      viewerMode: "editor",
      targetMachine: "retriever",
      activeMachine: "retriever",
    }),
    "native"
  );
  assert.equal(
    resolveDocumentViewerMode({
      kind: "artifact",
      viewerMode: "system",
      targetMachine: null,
      activeMachine: null,
    }),
    "native"
  );
  // Cross-machine remote document with remoteViewerMode still degrades to native.
  assert.equal(
    resolveDocumentViewerMode({
      kind: "document",
      viewerMode: "system",
      remoteViewerMode: "editor",
      targetMachine: "retriever",
      activeMachine: null,
    }),
    "native"
  );
});

test("buildReferenceItems marks only documents external when externalDocuments=true", () => {
  const session = normalizeSession(
    makeSessionJson({
      id: "s-ext",
      stream_id: "st1",
      references: {
        "docs/spec.md": {
          kind: "document",
          name: "Spec",
          purpose: "Local doc",
          role: "brief",
          status: "active",
          manual: true,
        },
        "https://example.com/pr/1": {
          kind: "link",
          name: "PR",
          purpose: "Web link",
          role: "reference",
          status: "active",
          manual: true,
        },
      },
      artifacts: {
        "report.md": { description: "Artifact" },
      },
    })
  );

  const defaultItems = buildReferenceItems(session);
  assert.equal(defaultItems.find((i) => i.kind === "document")?.external, false);
  assert.equal(defaultItems.find((i) => i.kind === "link")?.external, true);
  assert.equal(defaultItems.find((i) => i.kind === "artifact")?.external, false);

  const externalItems = buildReferenceItems(session, { externalDocuments: true });
  assert.equal(externalItems.find((i) => i.kind === "document")?.external, true);
  assert.equal(externalItems.find((i) => i.kind === "link")?.external, true);
  assert.equal(externalItems.find((i) => i.kind === "artifact")?.external, false);
});

test("openReference handles system mode, remote_mode forwarding, artifact fallback, overrides, and error reporting", async () => {
  const execCalls = [];
  let configPayload = {
    herdr: {
      viewer: { mode: "system", placement: "pane-right" },
    },
  };
  let failSystemOpen = false;
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      execCalls.push({ bin, args, on: opts?.on ?? null });
      if (args[0] === "config") {
        return { code: 0, stdout: JSON.stringify(configPayload), stderr: "" };
      }
      if (args[0] === "session" && args[1] === "document" && args[2] === "view") {
        if (failSystemOpen) {
          return { code: 1, stdout: "", stderr: "open failed: no default app" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "session" && args[1] === "document" && args[2] === "read") {
        return { code: 0, stdout: "# Remote Doc\n", stderr: "" };
      }
      if (args[0] === "artifact" && args[1] === "read") {
        return { code: 0, stdout: "# Artifact Body\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    streamsBin: "/Users/test/.local/bin/streams",
  });
  coord.recordHostMachine("h-local", null);
  coord.recordHostMachine("h-rem", "retriever");

  const localDoc = {
    kind: "document",
    session: "h-local/pi/s1",
    path: "docs/spec.md",
    title: "spec.md",
    filename: "spec.md",
  };
  const remoteDoc = {
    kind: "document",
    session: "h-rem/pi/s2",
    path: "docs/remote.md",
    title: "remote.md",
    filename: "remote.md",
  };
  const localArt = {
    kind: "artifact",
    key: "h-local/pi/s1/notes.md",
    title: "notes.md",
    filename: "notes.md",
  };

  // 1. Local document in system mode executes local CLI with --mode system and creates no split pane or tab.
  const ran = [];
  coord.activeMachine = null;
  const sysRes = await coord.openReference(localDoc, {
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    run: (cmd, arg) => ran.push({ cmd, arg }),
  });
  assert.deepEqual(sysRes, { ok: true, mode: "system" });
  assert.deepEqual(ran, []);
  assert.equal(coord.openReferences.size, 0);
  const sysExec = execCalls.find(
    (c) => c.args[0] === "session" && c.args[1] === "document" && c.args[2] === "view"
  );
  assert.deepEqual(sysExec, {
    bin: "/Users/test/.local/bin/streams",
    args: ["session", "document", "view", "h-local/pi/s1", "docs/spec.md", "--mode", "system"],
    on: null,
  });

  // 2. System opener failure reports an action error cleanly without spawning a pane.
  failSystemOpen = true;
  const failRes = await coord.openReference(localDoc, {
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    run: (cmd, arg) => ran.push({ cmd, arg }),
  });
  assert.equal(failRes.ok, false);
  assert.match(failRes.error, /no default app/);
  assert.ok(coord.actionError);
  assert.deepEqual(ran, []);
  failSystemOpen = false;

  // 3. Explicit Open in editor override on local doc still splits a terminal pane with --mode editor.
  const overrideRes = await coord.openReference(localDoc, {
    mode: "editor",
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    run: (cmd, arg) => ran.push({ cmd, arg }),
  });
  assert.equal(overrideRes.ok, true);
  assert.equal(ran[0]?.cmd, "pane.split");
  assert.deepEqual(ran[0]?.arg?.argv, [
    "/Users/test/.local/bin/streams",
    "session",
    "document",
    "view",
    "h-local/pi/s1",
    "docs/spec.md",
    "--mode",
    "editor",
  ]);

  // 4. Local artifact under system mode degrades to native viewer.
  ran.length = 0;
  const artRes = await coord.openReference(localArt, {
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    run: (cmd, arg) => ran.push({ cmd, arg }),
  });
  assert.equal(artRes.ok, true);
  assert.equal(ran[0]?.cmd, "pane.split");
  assert.equal(ran[0]?.arg?.mod, "streams");
  assert.match(ran[0]?.arg?.props?.content ?? "", /Artifact Body/);

  // 5. Remote document on its own remote space when mode=system and remote_mode is unset -> native viewer.
  ran.length = 0;
  coord.activeMachine = "retriever";
  const remDefaultRes = await coord.openReference(remoteDoc, {
    activeSpaceId: "retriever/sp1",
    activeTabId: "retriever/tab1",
    targetPaneId: "retriever/p1",
    run: (cmd, arg) => ran.push({ cmd, arg }),
  });
  assert.equal(remDefaultRes.ok, true);
  assert.equal(ran[0]?.cmd, "pane.split");
  assert.equal(ran[0]?.arg?.mod, "streams");
  assert.match(ran[0]?.arg?.props?.content ?? "", /Remote Doc/);

  // 6. Updating config to remote_mode="hunk" via ensureConfig({ force: true }) forwards --mode hunk on remote space.
  configPayload = {
    herdr: {
      viewer: { mode: "system", remote_mode: "hunk", placement: "pane-right" },
    },
  };
  await coord.ensureConfig({ force: true });
  assert.equal(coord.herdrConfig.viewer_remote_mode, "hunk");
  ran.length = 0;
  const remHunkRes = await coord.openReference(remoteDoc, {
    activeSpaceId: "retriever/sp1",
    activeTabId: "retriever/tab1",
    targetPaneId: "retriever/p1",
    run: (cmd, arg) => ran.push({ cmd, arg }),
  });
  assert.equal(remHunkRes.ok, true);
  assert.equal(ran[0]?.cmd, "pane.split");
  assert.deepEqual(ran[0]?.arg?.argv, [
    "streams",
    "session",
    "document",
    "view",
    "h-rem/pi/s2",
    "docs/remote.md",
    "--mode",
    "hunk",
  ]);

  // 7. Cross-machine remote document with remote_mode="hunk" degrades to native.
  ran.length = 0;
  coord.activeMachine = null;
  const remCrossRes = await coord.openReference(remoteDoc, {
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    run: (cmd, arg) => ran.push({ cmd, arg }),
  });
  assert.equal(remCrossRes.ok, true);
  assert.equal(ran[0]?.cmd, "pane.split");
  assert.equal(ran[0]?.arg?.mod, "streams");
});

test("ensureConfig awaits active reloads across both completion orders and mid-reload clicks", async () => {
  // 1. Replacement completes first, then superseded startup read finishes without overwriting.
  const pendingResolvers = [];
  let configCalls = 0;
  const execLog = [];
  const coord = new StreamsCoordinator({
    exec: async (_bin, args) => {
      execLog.push(args);
      if (args[0] === "config") {
        configCalls += 1;
        return new Promise((resolve) => pendingResolvers.push(resolve));
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });
  coord.recordHostMachine("h-local", null);

  const firstRead = coord.ensureConfig();
  const forcedRead = coord.ensureConfig({ force: true });
  assert.equal(configCalls, 2);

  pendingResolvers[1]({
    code: 0,
    stdout: JSON.stringify({ herdr: { viewer: { mode: "system", remote_mode: "less", placement: "tab" } } }),
    stderr: "",
  });
  await forcedRead;
  assert.equal(coord.herdrConfig.viewer_mode, "system");
  assert.equal(coord.herdrConfig.viewer_remote_mode, "less");

  pendingResolvers[0]({
    code: 0,
    stdout: JSON.stringify({ herdr: { viewer: { mode: "editor", placement: "pane-right" } } }),
    stderr: "",
  });
  const firstResult = await firstRead;
  assert.equal(firstResult.viewer_mode, "system");
  assert.equal(coord.herdrConfig.viewer_mode, "system");
  assert.equal(coord.herdrConfig.viewer_remote_mode, "less");

  // Subsequent non-forced call uses cache with zero extra subprocesses.
  await coord.ensureConfig();
  assert.equal(configCalls, 2);

  // 2. Active reload from "system" -> "editor": a document click arriving mid-reload awaits the
  //    in-flight reload and dispatches a split pane instead of stale "--mode system".
  const reloadFromSystem = coord.ensureConfig({ force: true });
  assert.equal(configCalls, 3);
  const ran = [];
  const clickPromise = coord.openReference(
    {
      kind: "document",
      session: "h-local/pi/s1",
      path: "docs/plan.md",
      title: "plan.md",
      filename: "plan.md",
    },
    {
      activeSpaceId: "sp1",
      activeTabId: "tab1",
      targetPaneId: "p1",
      run: (cmd, arg) => ran.push({ cmd, arg }),
    }
  );
  // Before reload completes, neither pane.split nor --mode system has run.
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ran.length, 0);
  assert.equal(
    execLog.some((a) => a[0] === "session" && a[1] === "document" && a[2] === "view"),
    false
  );

  pendingResolvers[2]({
    code: 0,
    stdout: JSON.stringify({ herdr: { viewer: { mode: "editor", placement: "pane-right" } } }),
    stderr: "",
  });
  await reloadFromSystem;
  const clickRes = await clickPromise;
  assert.equal(clickRes.ok, true);
  assert.equal(ran[0]?.cmd, "pane.split");
  assert.equal(
    execLog.some((a) => a[0] === "session" && a[1] === "document" && a[2] === "view"),
    false
  );

  // 3. Reverse completion order: superseded startup read completes BEFORE its replacement;
  //    a caller awaiting the startup read must still wait for and observe the replacement.
  const resolvers2 = [];
  const coord2 = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "config") {
        return new Promise((resolve) => resolvers2.push(resolve));
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });
  const startupRead = coord2.ensureConfig();
  const replacementRead = coord2.ensureConfig({ force: true });
  let startupSettled = false;
  const startupWatcher = startupRead.then((cfg) => {
    startupSettled = true;
    return cfg;
  });

  // Resolve superseded startup read FIRST while replacement is still pending.
  resolvers2[0]({
    code: 0,
    stdout: JSON.stringify({ herdr: { viewer: { mode: "editor", placement: "pane-right" } } }),
    stderr: "",
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(startupSettled, false, "superseded startup read must await pending replacement");

  resolvers2[1]({
    code: 0,
    stdout: JSON.stringify({ herdr: { viewer: { mode: "system", placement: "pane-right" } } }),
    stderr: "",
  });
  const [startupCfg, replacementCfg] = await Promise.all([startupWatcher, replacementRead]);
  assert.equal(startupCfg.viewer_mode, "system");
  assert.equal(replacementCfg.viewer_mode, "system");
});

test("observe keeps config cached across stale and background force refreshes, reloading only on reloadConfig=true", async () => {
  const s1 = makeSessionJson({ id: "s1", stream_id: "st1", title: "Work" });
  const st1 = makeStreamJson({ id: "st1", title: "Main", sessions: [s1] });
  let configCalls = 0;
  let currentMode = "editor";
  const coord = new StreamsCoordinator({
    staleFallbackMs: 1000,
    exec: async (_bin, args) => {
      if (args[0] === "config") {
        configCalls += 1;
        return {
          code: 0,
          stdout: JSON.stringify({ herdr: { viewer: { mode: currentMode, placement: "pane-right" } } }),
          stderr: "",
        };
      }
      if (args[0] === "session" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(s1), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(st1), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "list") {
        return { code: 0, stdout: JSON.stringify({ items: [st1], unreadable: [] }), stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });

  const snap = {
    activeSpace: { id: "sp1", machine: null, tabs: [{ id: "tab1" }] },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [
      { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } },
    ],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } }],
    agents: [{ address: "t1", app: "pi", program: { key: "pi", agent: true } }],
  };

  // Initial observe loads config once.
  await coord.observe({ ...snap, now: 1000 });
  assert.equal(configCalls, 1);
  assert.equal(coord.herdrConfig.viewer_mode, "editor");

  // Unforced observation past staleFallbackMs refreshes records but MUST NOT re-read config.
  currentMode = "system";
  await coord.observe({ ...snap, now: 5000 });
  assert.equal(configCalls, 1);
  assert.equal(coord.herdrConfig.viewer_mode, "editor");

  // Background timer force refresh (reloadConfig omitted/false) MUST NOT re-read config.
  await coord.observe({ ...snap, force: true, now: 6000 });
  assert.equal(configCalls, 1);
  assert.equal(coord.herdrConfig.viewer_mode, "editor");

  // Explicit user Refresh (reloadConfig: true) re-reads config and applies the new viewer mode.
  await coord.observe({ ...snap, force: true, reloadConfig: true, now: 7000 });
  assert.equal(configCalls, 2);
  assert.equal(coord.herdrConfig.viewer_mode, "system");
});

test("prepareNativeContent rejects binary content and truncates oversized text", () => {
  assert.deepEqual(prepareNativeContent("hello\0world"), {
    ok: false,
    error: "binary file cannot be opened in native viewer",
  });
  assert.deepEqual(prepareNativeContent("plain text"), {
    ok: true,
    content: "plain text",
    truncated: false,
  });
  const big = "a".repeat(400_050);
  const res = prepareNativeContent(big);
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.match(res.content, /file truncated/);
});

test("resolveTabRenameTarget, effectiveSessionStatus, unreadableNotice, formatRelativeAge, and indexLive", () => {
  const sessions = new Map([
    ["h1/pi/s1", { key: "h1/pi/s1", stream: "h1/st1", title: "CLI Work" }],
  ]);
  const runningByTerm = new Map([["t1", "h1/pi/s1"]]);
  assert.deepEqual(
    resolveTabRenameTarget({
      activeTab: { id: "tb1", name: "Old" },
      visibleTerminals: ["t1"],
      runningByTerm,
      sessions,
      tabNaming: true,
    }),
    { tabId: "tb1", currentName: "Old", desiredName: "CLI Work" }
  );

  assert.equal(effectiveSessionStatus({ status: "active" }, { terminal: { state: "exited" } }), "offline");
  assert.equal(effectiveSessionStatus({ status: "done" }, { terminal: { state: "exited" } }), "done");

  assert.equal(unreadableNotice([]), null);
  assert.equal(
    unreadableNotice([{ path: "x.json", cause: "bad", repair: "fix" }]).title,
    "1 unreadable record is not shown"
  );
  assert.equal(
    hostStreamsEmptyMessage({ error: null, streams: [], shown: [], unreadable: [] }),
    "No Streams on this host."
  );
  assert.equal(formatRelativeAge(10_000, 15_000), "now");

  const live = indexLive(
    {
      visibleTerminals: ["t1"],
      focusedTerminal: "t1",
      terminalList: [
        { address: "t1", state: "live", labels: { [LABEL_SESSION]: "h1/pi/s1", [LABEL_STREAM]: "h1/st1" } },
      ],
      panes: [{ pane: "p1", tab: "tb1", terminal: "t1", program: { agent: "pi" } }],
      agents: [{ address: "t1", agent: "pi" }],
    },
    { sessions }
  );
  assert.equal(live.activeTerm, "t1");
  assert.equal(live.activeSessionKey, "h1/pi/s1");
  assert.equal(live.openCountByStream.get("h1/st1"), 1);

  const dispatches = [];
  const res = dispatchReferencePresentation(
    { kind: "launch_command", placement: "tab", title: "Doc", args: ["artifact", "view", "k"] },
    { activeSpaceId: "sp1", run: (cmd, args) => dispatches.push({ cmd, args }) }
  );
  assert.equal(res.ok, true);
  assert.equal(dispatches[0].cmd, "tab.new");
});

test("host-wide observation publishes generic terminal.marks and prunes exited terminals", async () => {
  const s1 = makeSessionJson({ id: "s1", stream_id: "st1", title: "Active Tab", status: "active" });
  const s2 = makeSessionJson({ id: "s2", stream_id: "st2", title: "Other Space", status: "waiting" });
  const st1 = makeStreamJson({ id: "st1", title: "Herdr UI", status: "active", sessions: [s1] });
  const st2 = makeStreamJson({ id: "st2", title: "Billing API", status: "waiting", sessions: [s2] });

  const runner = createFakeRunner({
    sessions: { [s1.key]: s1, [s2.key]: s2 },
    streams: { [st1.key]: st1, [st2.key]: st2 },
    streamList: [st1, st2],
  });
  const published = [];
  const coord = new StreamsCoordinator({
    exec: runner.exec,
    publishShared: (key, val) => published.push({ key, val }),
  });

  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [
      { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } },
      { address: "t2", state: "live", labels: { [LABEL_SESSION]: s2.key, [LABEL_STREAM]: st2.key } },
      { address: "t3", state: "live", labels: { [LABEL_SESSION]: "h1/pi/deleted" } },
    ],
    panes: [
      { pane: "p1", tab: "tab1", terminal: "t1", program: { agent: "pi" } },
      { pane: "p2", tab: "tab2", terminal: "t2", program: { agent: "pi" } },
      { pane: "p3", tab: "tab3", terminal: "t3", program: { agent: "pi" } },
    ],
    agents: [
      { address: "t1", agent: "pi" },
      { address: "t2", agent: "pi" },
      { address: "t3", agent: "pi" },
    ],
  });

  assert.equal(published.length, 1);
  assert.equal(published[0].key, SHARED_TERMINAL_MARKS_KEY);
  assert.deepEqual(published[0].val, {
    t1: {
      symbol: "●",
      color: "ansi2",
      attention: true,
      label: "Active",
      source: "streams",
    },
    t2: {
      symbol: "●",
      color: "working",
      attention: true,
      label: "Waiting",
      source: "streams",
    },
  });
  assert.equal(coord.sessions.has("h1/pi/deleted"), false);
  // Off-tab omission must not permanently blacklist the key in staleSessionKeys.
  assert.equal(coord.staleSessionKeys.has("h1/pi/deleted"), false);

  // When t2 exits externally, next observe drops it from shared terminal marks.
  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [
      { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } },
      { address: "t2", state: "exited", labels: { [LABEL_SESSION]: s2.key, [LABEL_STREAM]: st2.key } },
    ],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t1", program: { agent: "pi" } }],
    agents: [{ address: "t1", agent: "pi" }],
  });

  assert.deepEqual(Object.keys(published.at(-1).val), ["t1"]);
});

test("findLivePaneForStream prefers target Space active Tab and indexLive counts open terminals", () => {
  const sessions = new Map([
    ["h1/pi/s1", { key: "h1/pi/s1", stream: "h1/st1", status: "done" }],
    ["h1/pi/s2", { key: "h1/pi/s2", stream: "h1/st1", status: "active" }],
  ]);
  const spaces = [
    { id: "sp1", tabs: [{ id: "tab-inactive", active: false }, { id: "tab-active", active: true }] },
  ];
  const panes = [
    { pane: "p1", tab: "tab-inactive", terminal: "t1", program: { agent: "pi" } },
    { pane: "p2", tab: "tab-active", terminal: "t2", program: { agent: "pi" } },
  ];
  const terminalList = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: "h1/pi/s1", [LABEL_STREAM]: "h1/st1" } },
    { address: "t2", state: "live", labels: { [LABEL_SESSION]: "h1/pi/s2", [LABEL_STREAM]: "h1/st1" } },
  ];
  const agents = [
    { address: "t1", agent: "pi" },
    { address: "t2", agent: "pi" },
  ];

  const live = indexLive({ panes, terminalList, agents }, { sessions });
  assert.equal(live.openCountByStream.get("h1/st1"), 2);

  const preferred = findLivePaneForStream({ streamKey: "h1/st1", spaces, panes, terminalList, agents, sessions });
  assert.deepEqual(preferred, { pane: "p2", terminal: "t2", tab: "tab-active" });

  const sessPane = findLivePaneForSession({ sessionKey: "h1/pi/s1", panes, terminalList, agents });
  assert.deepEqual(sessPane, { pane: "p1", terminal: "t1", tab: "tab-inactive", agentSince: null });

  const shared = buildSharedTerminalMarks({ sessions, running: new Map([["t1", "h1/pi/s1"]]) });
  assert.deepEqual(shared.t1, statusToTerminalMark("done"));
});

test("All -> Stream and Stream -> Session navigation separates activeView from preview overrides", async () => {
  const s1 = makeSessionJson({ id: "s1", stream_id: "st1", title: "Current Sess" });
  const s2 = makeSessionJson({ id: "s2", stream_id: "st2", title: "Open Other" });
  const s3 = makeSessionJson({
    id: "s3",
    stream_id: "st3",
    title: "Unopened Sess",
    status: "parked",
    recap: "Archived recap",
  });
  const st1 = makeStreamJson({ id: "st1", title: "Current Stream", sessions: [s1] });
  const st2 = makeStreamJson({ id: "st2", title: "Open Stream", sessions: [s2] });
  const st3 = makeStreamJson({ id: "st3", title: "Unopened Stream", status: "parked", sessions: [s3] });

  const runner = createFakeRunner({
    sessions: { [s1.key]: s1, [s2.key]: s2, [s3.key]: s3 },
    streams: { [st1.key]: st1, [st2.key]: st2, [st3.key]: st3 },
    streamList: [st1, st2, st3],
  });
  const coord = new StreamsCoordinator({ exec: runner.exec });
  const spaces = [
    { id: "sp1", machine: null, tabs: [{ id: "tab1", active: true }] },
    { id: "sp2", machine: null, tabs: [{ id: "tab2", active: true }] },
  ];
  const panes = [
    { pane: "p1", tab: "tab1", terminal: "t1", program: { agent: "pi" } },
    { pane: "p2", tab: "tab2", terminal: "t2", program: { agent: "pi" } },
  ];
  const terminalList = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } },
    { address: "t2", state: "live", labels: { [LABEL_SESSION]: s2.key, [LABEL_STREAM]: st2.key } },
  ];
  const agents = [
    { address: "t1", agent: "pi" },
    { address: "t2", agent: "pi" },
  ];

  await coord.observe({
    activeSpace: spaces[0],
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList,
    panes,
    agents,
  });

  // Clicking an unopened Stream from All previews it in Stream view without launching terminals.
  const runCmds = [];
  const resUnopened = await coord.selectStreamFromAll(
    st3.key,
    { spaces, panes, terminalList, agents },
    { run: (cmd, args) => runCmds.push({ cmd, args }) }
  );
  assert.equal(resUnopened.focused, false);
  assert.equal(runCmds.length, 0);
  const liveOnT1 = indexLive(
    { visibleTerminals: ["t1"], focusedTerminal: "t1", panes, terminalList, agents },
    { sessions: coord.sessions }
  );
  const streamPreview = resolveSidebarView({
    preferredView: coord.preferredView,
    sessions: coord.sessions,
    streams: coord.streams,
    live: liveOnT1,
    previewStreamKey: coord.previewStreamKey,
    previewSessionKey: coord.previewSessionKey,
  });
  assert.equal(streamPreview.view, "stream");
  assert.equal(streamPreview.stream.key, st3.key);
  assert.equal(streamPreview.isPreview, true);
  assert.equal(streamPreview.canReturnToCurrent, true);

  // Clicking an unopened Session inside that Stream previews it read-only in Session view.
  const resSess = await coord.selectSessionFromStream(
    s3.key,
    st3.key,
    { panes, terminalList, agents },
    { run: (cmd, args) => runCmds.push({ cmd, args }) }
  );
  assert.equal(resSess.focused, false);
  assert.equal(runCmds.length, 0);
  const sessPreview = resolveSidebarView({
    preferredView: coord.preferredView,
    sessions: coord.sessions,
    streams: coord.streams,
    live: liveOnT1,
    previewStreamKey: coord.previewStreamKey,
    previewSessionKey: coord.previewSessionKey,
  });
  assert.equal(sessPreview.view, "session");
  assert.equal(sessPreview.session.key, s3.key);
  assert.equal(sessPreview.isPreview, true);
  assert.equal(sessPreview.isUnopened, true);
  assert.equal(sessPreview.canReturnToCurrent, true);

  // Clicking an open Stream from All focuses its live pane via pane.focus and stays on Stream view.
  const resOpen = await coord.selectStreamFromAll(
    st2.key,
    { spaces, panes, terminalList, agents },
    { run: (cmd, args) => runCmds.push({ cmd, args }) }
  );
  assert.equal(resOpen.focused, true);
  assert.deepEqual(runCmds, [{ cmd: "pane.focus", args: { pane: "p2" } }]);
  await coord.observe({
    activeSpace: spaces[1],
    activeTabId: "tab2",
    visibleTerminals: ["t2"],
    focusedTerminal: "t2",
    terminalList,
    panes,
    agents,
  });
  assert.equal(coord.preferredView, "stream");
  assert.equal(coord.previewStreamKey, null);

  // An external Space/Tab change clears detached preview while keeping preferredView sticky.
  await coord.inspectStream(st3.key);
  assert.equal(coord.previewStreamKey, st3.key);
  await coord.observe({
    activeSpace: spaces[0],
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList,
    panes,
    agents,
  });
  assert.equal(coord.previewStreamKey, null);
  assert.equal(coord.previewSessionKey, null);
  assert.equal(coord.preferredView, "stream");
});

test("sticky preferredView falls back Session -> Space Stream -> All and restores automatically", async () => {
  const sA = makeSessionJson({ id: "sA", stream_id: "stA", title: "Session A" });
  const sB = makeSessionJson({ id: "sB", stream_id: "stB", title: "Session B" });
  const stA = makeStreamJson({ id: "stA", title: "Stream A", sessions: [sA] });
  const stB = makeStreamJson({ id: "stB", title: "Stream B", sessions: [sB] });

  const runner = createFakeRunner({
    sessions: { [sA.key]: sA, [sB.key]: sB },
    streams: { [stA.key]: stA, [stB.key]: stB },
    streamList: [stA, stB],
  });
  const coord = new StreamsCoordinator({ exec: runner.exec });

  // Space 1 holds two enrolled tabs (Stream A and Stream B) plus a new unenrolled tab (tabNew).
  // Space 2 is a brand-new empty workspace with only an unenrolled tab (tabEmpty).
  const spaces = [
    {
      id: "sp1",
      machine: null,
      tabs: [
        { id: "tabA", active: false },
        { id: "tabB", active: true },
        { id: "tabNew", active: false },
      ],
    },
    { id: "sp2", machine: null, tabs: [{ id: "tabEmpty", active: true }] },
  ];
  const panes = [
    { pane: "pA", tab: "tabA", terminal: "tA", program: { agent: "pi" } },
    { pane: "pB", tab: "tabB", terminal: "tB", program: { agent: "pi" } },
    { pane: "pNew", tab: "tabNew", terminal: "tNew", program: { shell: "zsh" } },
    { pane: "pEmpty", tab: "tabEmpty", terminal: "tEmpty", program: { shell: "zsh" } },
  ];
  const terminalList = [
    { address: "tA", state: "live", labels: { [LABEL_SESSION]: sA.key, [LABEL_STREAM]: stA.key } },
    { address: "tB", state: "live", labels: { [LABEL_SESSION]: sB.key, [LABEL_STREAM]: stB.key } },
    { address: "tNew", state: "live", labels: {} },
    { address: "tEmpty", state: "live", labels: {} },
  ];
  const agents = [
    { address: "tA", agent: "pi" },
    { address: "tB", agent: "pi" },
  ];

  // Focus tabB (Stream B) with default preferredView === "session".
  await coord.observe({
    activeSpace: spaces[0],
    activeTabId: "tabB",
    visibleTerminals: ["tB"],
    focusedTerminal: "tB",
    terminalList,
    panes,
    agents,
  });
  assert.equal(coord.preferredView, "session");
  assert.equal(coord.lastFocusedStreamBySpace.get("sp1"), stB.key);

  // Open new unenrolled tab in sp1: falls back to last-focused Space Stream (Stream B), keeping preferredView === "session".
  await coord.observe({
    activeSpace: spaces[0],
    activeTabId: "tabNew",
    visibleTerminals: ["tNew"],
    focusedTerminal: "tNew",
    terminalList,
    panes,
    agents,
  });
  const liveNewTab = indexLive(
    {
      activeSpace: spaces[0],
      visibleTerminals: ["tNew"],
      focusedTerminal: "tNew",
      panes,
      terminalList,
      agents,
    },
    {
      sessions: coord.sessions,
      lastFocusedStreamBySpace: coord.lastFocusedStreamBySpace,
    }
  );
  assert.equal(liveNewTab.spaceStreamKey, stB.key);
  const onNewTab = resolveSidebarView({
    preferredView: coord.preferredView,
    sessions: coord.sessions,
    streams: coord.streams,
    live: liveNewTab,
  });
  assert.equal(onNewTab.view, "stream");
  assert.equal(onNewTab.stream.key, stB.key);
  assert.equal(onNewTab.isPreview, false);
  assert.equal(onNewTab.hasSessionAccess, false);
  assert.equal(onNewTab.hasStreamAccess, true);
  assert.equal(coord.preferredView, "session");

  // Switch back to tabA: snaps back to Session automatically because preferredView is still "session".
  await coord.observe({
    activeSpace: spaces[0],
    activeTabId: "tabA",
    visibleTerminals: ["tA"],
    focusedTerminal: "tA",
    terminalList,
    panes,
    agents,
  });
  const backOnTabA = resolveSidebarView({
    preferredView: coord.preferredView,
    sessions: coord.sessions,
    streams: coord.streams,
    live: indexLive(
      {
        activeSpace: spaces[0],
        visibleTerminals: ["tA"],
        focusedTerminal: "tA",
        panes,
        terminalList,
        agents,
      },
      {
        sessions: coord.sessions,
        lastFocusedStreamBySpace: coord.lastFocusedStreamBySpace,
      }
    ),
  });
  assert.equal(backOnTabA.view, "session");
  assert.equal(backOnTabA.session.key, sA.key);

  // Switch to brand-new empty Space sp2: both Session and Stream are inaccessible -> falls back to All.
  await coord.observe({
    activeSpace: spaces[1],
    activeTabId: "tabEmpty",
    visibleTerminals: ["tEmpty"],
    focusedTerminal: "tEmpty",
    terminalList,
    panes,
    agents,
  });
  const liveEmptySpace = indexLive(
    {
      activeSpace: spaces[1],
      visibleTerminals: ["tEmpty"],
      focusedTerminal: "tEmpty",
      panes,
      terminalList,
      agents,
    },
    {
      sessions: coord.sessions,
      lastFocusedStreamBySpace: coord.lastFocusedStreamBySpace,
    }
  );
  assert.equal(liveEmptySpace.spaceStreamKey, null);
  const onEmptySpace = resolveSidebarView({
    preferredView: coord.preferredView,
    sessions: coord.sessions,
    streams: coord.streams,
    live: liveEmptySpace,
  });
  assert.equal(onEmptySpace.view, "all");
  assert.equal(onEmptySpace.hasSessionAccess, false);
  assert.equal(onEmptySpace.hasStreamAccess, false);
  assert.equal(coord.preferredView, "session");

  // Manually switching to Stream or All stays put across tab switches.
  await coord.setView("all");
  await coord.observe({
    activeSpace: spaces[0],
    activeTabId: "tabA",
    visibleTerminals: ["tA"],
    focusedTerminal: "tA",
    terminalList,
    panes,
    agents,
  });
  const stayAll = resolveSidebarView({
    preferredView: coord.preferredView,
    sessions: coord.sessions,
    streams: coord.streams,
    live: indexLive(
      {
        activeSpace: spaces[0],
        visibleTerminals: ["tA"],
        focusedTerminal: "tA",
        panes,
        terminalList,
        agents,
      },
      { sessions: coord.sessions }
    ),
  });
  assert.equal(stayAll.view, "all");
  assert.equal(stayAll.hasSessionAccess, true);
  assert.equal(stayAll.hasStreamAccess, true);
});

test("dropReference, setSessionStatus, convention-gated bulk actions, and only_active openWork", async () => {
  const sAct = makeSessionJson({ id: "s-act", stream_id: "st1", status: "active", directory: { path: "/w/1" } });
  const sWait = makeSessionJson({ id: "s-wait", stream_id: "st1", status: "waiting", directory: { path: "/w/2" } });
  const sPark = makeSessionJson({ id: "s-park", stream_id: "st1", status: "parked", directory: { path: "/w/3" } });
  const sDone = makeSessionJson({ id: "s-done", stream_id: "st1", status: "done", directory: { path: "/w/4" } });
  const st = makeStreamJson({
    id: "st1",
    title: "Multi",
    status: "active",
    sessions: [sAct, sWait, sPark, sDone],
  });

  const bulk = streamBulkActionState(st);
  assert.equal(bulk.canOpenActive, true);
  assert.equal(bulk.canParkAll, true);
  assert.equal(bulk.canCloseAll, true);
  assert.deepEqual(bulk.parkableSessions.map((s) => s.id), ["s-act", "s-wait"]);
  assert.deepEqual(bulk.closableSessions.map((s) => s.id), ["s-act", "s-wait", "s-park"]);

  const doneOnlyBulk = streamBulkActionState({ sessions: [sDone] });
  assert.equal(doneOnlyBulk.canOpenActive, false);
  assert.equal(doneOnlyBulk.canParkAll, false);
  assert.equal(doneOnlyBulk.canCloseAll, false);

  const editCalls = [];
  const runner = createFakeRunner({
    sessions: { [sAct.key]: sAct, [sWait.key]: sWait, [sPark.key]: sPark, [sDone.key]: sDone },
    streams: { [st.key]: st },
    sessionEdit: (args) => {
      editCalls.push(args);
      if (args.includes(sWait.key) && args.includes("closed")) {
        return { code: 1, stdout: JSON.stringify({ error: { message: "disk full" } }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const coord = new StreamsCoordinator({ exec: runner.exec, newId: () => "id1" });
  coord.recordHostMachine("h1", null);
  coord.streams.set(st.key, st);

  // Drop reference
  const dropRes = await coord.dropReference(sAct.key, "docs/old.md");
  assert.equal(dropRes.ok, true);
  assert.deepEqual(editCalls.at(-1), ["session", "edit", sAct.key, "--drop-reference", "docs/old.md"]);

  // Set session status
  assert.deepEqual(SESSION_STATUSES, ["active", "waiting", "blocked", "parked", "done", "closed"]);
  const statRes = await coord.setSessionStatus(sAct.key, "blocked");
  assert.equal(statRes.ok, true);
  assert.deepEqual(editCalls.at(-1), ["session", "edit", sAct.key, "--status", "blocked"]);

  // Park all updates only active/waiting/blocked sessions
  const parkRes = await coord.parkAllSessions(st.key);
  assert.equal(parkRes.ok, true);
  assert.deepEqual(parkRes.updated, [sAct.key, sWait.key]);

  // Close all reports partial failure cleanly naming the failing Session
  const closeRes = await coord.closeAllSessions(st.key);
  assert.equal(closeRes.ok, false);
  assert.deepEqual(closeRes.updated, [sAct.key]);
  assert.equal(closeRes.failed, sWait.key);
  assert.match(coord.actionError?.message ?? "", /disk full/);

  // Open all active sessions launches only `active` Pi Sessions (never `parked`)
  const openRes = await coord.openWork(
    { stream: st.key, sessions: { kind: "only_active" }, terminalList: [], panes: [], agents: [] },
    {}
  );
  assert.equal(openRes.ok, true);
  assert.deepEqual(openRes.launched.map((l) => l.session), [sAct.key]);

  // Empty Stream enables delete; non-empty disables it
  assert.equal(streamBulkActionState(coord.streams.get(st.key)).canDelete, false);
  assert.equal(streamBulkActionState({ key: "h1/empty", sessions: [] }).canDelete, true);

  const emptyCoord = new StreamsCoordinator({
    exec: async (_cmd, args) => {
      if (args[0] === "stream" && args[1] === "delete") {
        return { code: 0, stdout: JSON.stringify({ key: args[2], deleted: true }), stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });
  emptyCoord.recordHostMachine("h1", null);
  emptyCoord._upsertStream({ key: "h1/empty", id: "empty", title: "Empty", status: "active", sessions: [] }, { detail: true });
  emptyCoord._getListEntry().keys = ["h1/empty"];
  emptyCoord.previewStreamKey = "h1/empty";
  emptyCoord.preferredView = "stream";
  const delRes = await emptyCoord.deleteStream("h1/empty");
  assert.equal(delRes.ok, true);
  assert.equal(emptyCoord.streams.has("h1/empty"), false);
  assert.equal(emptyCoord.getStreamList().items.length, 0);
  assert.equal(emptyCoord.previewStreamKey, null);
  assert.equal(emptyCoord.preferredView, "all");
});

test("runningSessionTerminals matches real herdr-app AgentInfo and PaneInfo Program shapes", async () => {
  const s1 = makeSessionJson({ id: "s-real", stream_id: "st1", title: "Live Herdr Pi" });
  const st = makeStreamJson({
    id: "st1",
    title: "Real Stream",
    sessions: [{ key: s1.key, harness: "pi", title: s1.title, status: "active", recap: s1.recap, next: s1.next }],
  });
  const runner = createFakeRunner({
    sessions: { [s1.key]: s1 },
    streams: { [st.key]: st },
  });
  const published = [];
  const coord = new StreamsCoordinator({
    exec: runner.exec,
    publishShared: (k, v) => published.push({ k, v }),
  });

  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t-pi", "t-claude", "t-zsh"],
    focusedTerminal: "t-pi",
    terminalList: [
      { address: "t-pi", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st.key } },
      { address: "t-claude", state: "live", labels: { [LABEL_SESSION]: "h1/pi/old-pi" } },
      { address: "t-zsh", state: "live", labels: { [LABEL_SESSION]: "h1/pi/old-shell" } },
    ],
    panes: [
      { pane: "p1", tab: "tab1", terminal: "t-pi", app: "pi", program: { key: "pi", name: "Pi", agent: true, shell: false } },
      { pane: "p2", tab: "tab1", terminal: "t-claude", app: "claude-code", program: { key: "claude", name: "Claude Code", agent: true, shell: false } },
      { pane: "p3", tab: "tab1", terminal: "t-zsh", app: null, program: { key: "zsh", name: "zsh", agent: false, shell: true } },
    ],
    agents: [
      { address: "t-pi", pane: "p1", app: "pi", program: { key: "pi", name: "Pi", agent: true, shell: false } },
      { address: "t-claude", pane: "p2", app: "claude-code", program: { key: "claude", name: "Claude Code", agent: true, shell: false } },
    ],
  });

  assert.equal(coord.sessions.get(s1.key)?.key, s1.key);
  assert.equal(coord.sessions.has("h1/pi/old-pi"), false);
  assert.equal(coord.sessions.has("h1/pi/old-shell"), false);
  assert.equal(coord.streams.get(st.key)?.sessions[0]?.stream, st.key);
  assert.deepEqual(published.at(-1)?.v?.["t-pi"], statusToTerminalMark("active"));
});

test("actionError parses hc stderr JSON, formats friendly missing-folder message, and survives refreshes", async () => {
  const parsedStderr = extractCliError(
    {
      code: 1,
      stdout: "",
      stderr: JSON.stringify({
        error: {
          kind: "spawn_failed",
          message: 'cannot start "streams": No such file or directory (os error 2)',
          hint: "check the program name and cwd",
        },
      }),
    },
    "fallback"
  );
  assert.equal(parsedStderr.kind, "spawn_failed");
  assert.equal(parsedStderr.hint, "check the program name and cwd");

  const sLive = makeSessionJson({ id: "s-live", stream_id: "st1", title: "Live Session" });
  const sGone = makeSessionJson({
    id: "s-gone",
    stream_id: "st1",
    title: "Session Refs",
    status: "waiting",
    directory: {
      path: "/Users/alice/.herdr/worktrees/streams/session-references",
      repository: { url: "git@github.com:org/streams.git", branch: "session-references" },
    },
  });
  const st = makeStreamJson({ id: "st1", title: "Streams", sessions: [sLive, sGone] });

  const baseRunner = createFakeRunner({
    sessions: { [sLive.key]: sLive, [sGone.key]: sGone },
    streams: { [st.key]: st },
    streamList: [st],
  });
  const toasts = [];
  const runCmds = [];
  const coord = new StreamsCoordinator({
    homeDir: "/Users/alice",
    exec: async (cmd, args) => {
      if (cmd === "herdr-app" && args[0] === "do") {
        return {
          code: 1,
          stdout: JSON.stringify({
            error: "folder does not exist: /Users/alice/.herdr/worktrees/streams/session-references",
          }),
          stderr: "",
        };
      }
      if (cmd === "test" && args[0] === "-d") {
        return { code: 1, stdout: "", stderr: "" };
      }
      return baseRunner.exec(cmd, args);
    },
    notifyToast: (n) => toasts.push(n),
  });

  const terminalList = [
    {
      address: "t1",
      state: "live",
      labels: { [LABEL_SESSION]: sLive.key, [LABEL_STREAM]: st.key, [LABEL_HERDR_SPACE]: "sp1" },
    },
  ];
  const panes = [{ pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } }];
  const agents = [{ address: "t1", program: { key: "pi", agent: true } }];

  const openRes = await coord.openWork(
    {
      stream: st.key,
      sessions: { kind: "selected", session_ids: [sGone.key] },
      terminalList,
      panes,
      agents,
    },
    { run: (c, a) => runCmds.push({ c, a }) }
  );

  assert.equal(openRes.ok, false);
  assert.equal(runCmds.length, 0); // did not switch Space on failed launch
  assert.equal(coord.actionError?.title, 'Folder missing for "Session Refs"');
  assert.match(coord.actionError?.message ?? "", /~\/\.herdr\/worktrees\/streams\/session-references no longer exists/);
  assert.match(coord.actionError?.message ?? "", /git@github\.com:org\/streams\.git/);
  assert.doesNotMatch(coord.actionError?.message ?? "", /"spawn_failed"/);
  assert.equal(coord.actionError?.copyLabel, "Copy command");
  assert.equal(coord.actionError?.copyText, `streams session edit ${sGone.key} --directory <path>`);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].level, "error");
  assert.equal(toasts[0].title, 'Folder missing for "Session Refs"');

  // A subsequent successful background observe MUST NOT wipe actionError!
  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList,
    panes,
    agents,
    force: true,
  });
  assert.equal(coord.readError, null);
  assert.equal(coord.actionError?.title, 'Folder missing for "Session Refs"');

  // Explicit dismissal clears actionError.
  coord.clearActionError();
  assert.equal(coord.actionError, null);
  assert.equal(coord.readError, null);
});

test("groupStreamSessions partitions by openness first and supports recent and alphabetical sorting", () => {
  const sessions = [
    { key: "k-done-open", status: "done", title: "Zeta Done Open" },
    { key: "k-act-open", status: "active", title: "Alpha Active Open" },
    { key: "k-park", status: "parked", title: "Zebra Parked" },
    { key: "k-blk", status: "blocked", title: "Beta Blocked" },
    { key: "k-done-1", status: "done", title: "Gamma Done" },
    { key: "k-closed", status: "closed", title: "Delta Closed" },
  ];

  // Default: recent (preserves CLI recency order within each group)
  const recentGroups = groupStreamSessions(sessions, {
    liveSessionKeys: new Set(["k-act-open", "k-done-open"]),
  });
  assert.deepEqual(
    recentGroups.map((g) => ({ id: g.id, defaultOpen: g.defaultOpen, keys: g.sessions.map((s) => s.key) })),
    [
      { id: "open", defaultOpen: true, keys: ["k-done-open", "k-act-open"] },
      { id: "not_open", defaultOpen: true, keys: ["k-park", "k-blk"] },
      { id: "done_closed", defaultOpen: false, keys: ["k-done-1", "k-closed"] },
    ]
  );

  // Alphabetical sorting within each group
  const alphaGroups = groupStreamSessions(sessions, {
    liveSessionKeys: new Set(["k-act-open", "k-done-open"]),
    sort: "alpha",
  });
  assert.deepEqual(
    alphaGroups.map((g) => ({ id: g.id, keys: g.sessions.map((s) => s.key) })),
    [
      { id: "open", keys: ["k-act-open", "k-done-open"] },
      { id: "not_open", keys: ["k-blk", "k-park"] },
      { id: "done_closed", keys: ["k-closed", "k-done-1"] },
    ]
  );
});

test("groupHostStreams partitions Open / Not open / Done & closed with recent and A–Z sorting", () => {
  const streams = [
    { key: "h1/s1", id: "s1", title: "Zebra Done Open", status: "done", last_activity_ms: 500 },
    { key: "h1/s2", id: "s2", title: "Alpha Active Open", status: "active", last_activity_ms: 900 },
    { key: "h1/s3", id: "s3", title: "Omega Parked", status: "parked", last_activity_ms: 800 },
    { key: "h1/s4", id: "s4", title: "Beta Waiting", status: "waiting", last_activity_ms: 300 },
    { key: "h1/s5", id: "s5", title: "Gamma Done", status: "done", last_activity_ms: 700 },
    { key: "h1/s6", id: "s6", title: "Delta Closed", status: "closed", last_activity_ms: 950 },
  ];
  const openCounts = new Map([
    ["h1/s1", 1],
    ["h1/s2", 2],
  ]);

  const recent = groupHostStreams(streams, { openCounts, sort: "recent" });
  assert.deepEqual(
    recent.map((g) => ({ id: g.id, defaultOpen: g.defaultOpen, ids: g.streams.map((s) => s.id) })),
    [
      { id: "open", defaultOpen: true, ids: ["s2", "s1"] },
      { id: "not_open", defaultOpen: true, ids: ["s3", "s4"] },
      { id: "done_closed", defaultOpen: false, ids: ["s6", "s5"] },
    ]
  );

  const alpha = groupHostStreams(streams, { openCounts, sort: "alpha" });
  assert.deepEqual(
    alpha.map((g) => ({ id: g.id, ids: g.streams.map((s) => s.id) })),
    [
      { id: "open", ids: ["s2", "s1"] },
      { id: "not_open", ids: ["s4", "s3"] },
      { id: "done_closed", ids: ["s6", "s5"] },
    ]
  );

  const searched = groupHostStreams(streams, { openCounts, query: "gamma" });
  assert.deepEqual(
    searched.filter((g) => g.streams.length > 0).map((g) => ({ id: g.id, ids: g.streams.map((s) => s.id) })),
    [{ id: "done_closed", ids: ["s5"] }]
  );
});

test("setSessionStatus performs targeted authoritative refresh across sessions, streams, lists, and terminal.marks", async () => {
  const s1 = makeSessionJson({ id: "s1", stream_id: "st1", title: "Herdr UI", status: "active" });
  const st1 = makeStreamJson({ id: "st1", title: "Streams", status: "active", sessions: [s1] });

  const calls = [];
  const published = [];
  let notifyCount = 0;
  const coord = new StreamsCoordinator({
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "streams" && args[0] === "config") {
        return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      }
      if (cmd === "streams" && args[0] === "session" && args[1] === "edit") {
        const nextStatus = args[args.indexOf("--status") + 1];
        s1.status = nextStatus;
        st1.status = nextStatus;
        st1.active_sessions = nextStatus === "active" ? 1 : 0;
        st1.sessions[0].status = nextStatus;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "streams" && args[0] === "session" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(s1), stderr: "" };
      }
      if (cmd === "streams" && args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(st1), stderr: "" };
      }
      if (cmd === "streams" && args[0] === "stream" && args[1] === "list") {
        return { code: 0, stdout: JSON.stringify({ items: [st1], unreadable: [] }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    publishShared: (k, v) => published.push({ k, v }),
    notify: () => {
      notifyCount += 1;
    },
  });

  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [
      { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } },
    ],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } }],
    agents: [{ address: "t1", program: { key: "pi", agent: true } }],
  });
  await coord.ensureHostStreams(true);
  calls.length = 0;
  notifyCount = 0;

  // Mutate status directly (without calling observe() afterwards!)
  const res = await coord.setSessionStatus(s1.key, "waiting", st1.key);
  assert.equal(res.ok, true);

  // Only 3 targeted CLI calls: session edit, session show, stream show (no stream list / session list scan!)
  assert.deepEqual(
    calls.map((c) => `${c[1]} ${c[2]}`),
    ["session edit", "session show", "stream show"]
  );
  // Normalized store and shared terminal.marks updated immediately in one tick:
  assert.equal(coord.sessions.get(s1.key)?.status, "waiting");
  assert.equal(coord.streams.get(st1.key)?.status, "waiting");
  assert.equal(coord.streams.get(st1.key)?.sessions[0]?.status, "waiting");
  assert.equal(coord.getStreamList().items[0]?.status, "waiting");
  assert.deepEqual(published.at(-1)?.v?.t1, statusToTerminalMark("waiting"));
  assert.ok(notifyCount > 0);
});

test("parseTerminalAddress, qualify/unqualify, recordHostId, and machine-scoped findSpaceForStream", () => {
  assert.deepEqual(parseTerminalAddress("t1"), { address: "t1", machine: null, localId: "t1" });
  assert.deepEqual(parseTerminalAddress("retriever/t8p"), {
    address: "retriever/t8p",
    machine: "retriever",
    localId: "t8p",
  });
  assert.deepEqual(parseTerminalAddress({ id: "t8p", machine: "retriever" }), {
    address: "retriever/t8p",
    machine: "retriever",
    localId: "t8p",
  });
  assert.equal(recordHostId("host-rem/pi/s1"), "host-rem");
  assert.equal(recordHostId("host-rem/st-1"), "host-rem");
  assert.equal(qualifyForMachine("sp1", null), "sp1");
  assert.equal(qualifyForMachine("sp1", "retriever"), "retriever/sp1");
  assert.equal(qualifyForMachine("retriever/sp1", "retriever"), "retriever/sp1");
  assert.equal(unqualifyForMachine("retriever/sp1", "retriever"), "sp1");
  assert.equal(unqualifyForMachine("sp1", "retriever"), "sp1");

  const terms = [
    {
      address: "t1",
      labels: { [LABEL_STREAM]: "h-local/st-1", [LABEL_HERDR_SPACE]: "sp-local" },
    },
    {
      address: "retriever/t8p",
      machine: "retriever",
      labels: { [LABEL_STREAM]: "h-rem/st-9", [LABEL_HERDR_SPACE]: "sp-rem" },
    },
  ];
  assert.equal(findSpaceForStream(terms, "h-local/st-1", null), "sp-local");
  assert.equal(findSpaceForStream(terms, "h-rem/st-9", null), null);
  assert.equal(findSpaceForStream(terms, "h-rem/st-9", "retriever"), "sp-rem");
});

test("remote space observation routes CLI calls with { on }, keeps config local, and uses portable remote bin", async () => {
  const sRem = makeSessionJson({
    host: "h-rem",
    id: "s-rem",
    stream_id: "st-rem",
    title: "Remote Worker",
    status: "active",
  });
  const stRem = makeStreamJson({
    host: "h-rem",
    id: "st-rem",
    title: "Remote Stream",
    sessions: [sRem],
  });
  const published = [];
  const runner = createFakeRunner({
    sessions: { [sRem.key]: sRem },
    streams: { [stRem.key]: stRem },
    onExec: (bin, args, opts) => {
      if (bin === "sh") {
        assert.equal(opts?.on, "retriever");
        return { code: 0, stdout: "/home/bits", stderr: "" };
      }
      return undefined;
    },
  });

  const coord = new StreamsCoordinator({
    exec: runner.exec,
    streamsBin: "/Users/wendell/.local/bin/streams",
    publishShared: (k, v) => published.push({ k, v }),
  });

  const res = await coord.observe({
    activeSpace: { id: "retriever/sp1", machine: "retriever" },
    activeTabId: "retriever/tab1",
    visibleTerminals: ["retriever/t8p"],
    focusedTerminal: "retriever/t8p",
    terminalList: [
      {
        address: "retriever/t8p",
        machine: "retriever",
        state: "live",
        labels: { [LABEL_SESSION]: sRem.key, [LABEL_SAVED]: "rev-1" },
      },
    ],
    panes: [
      {
        pane: "retriever/p1",
        tab: "retriever/tab1",
        terminal: "retriever/t8p",
        program: { key: "pi", agent: true },
      },
    ],
    agents: [{ address: "retriever/t8p", program: { key: "pi", agent: true } }],
    machineList: [
      { name: null, layout: "ready" },
      { name: "retriever", layout: "ready" },
    ],
  });

  assert.equal(res?.kind, "stream");
  assert.equal(coord.sessions.get(sRem.key)?.key, sRem.key);
  assert.equal(coord.sessions.get(sRem.key)?.stream, stRem.key);
  assert.equal(coord.machineForHost("h-rem"), "retriever");
  assert.deepEqual(published.at(-1)?.v?.["retriever/t8p"], statusToTerminalMark("active"));

  // Config is read once locally with Mac path; remote CLI calls use bare "streams" with { on: "retriever" }.
  const cfgCall = runner.calls.find((c) => c.args[0] === "config");
  assert.equal(cfgCall?.on ?? null, null);
  assert.equal(cfgCall?.bin, "/Users/wendell/.local/bin/streams");

  const showCall = runner.calls.find((c) => c.args[0] === "session" && c.args[1] === "show");
  assert.equal(showCall?.on, "retriever");
  assert.equal(showCall?.bin, "streams");

  // Label reconciliation uses local hc with full <machine>/<id> address.
  const hcLabel = runner.calls.find((c) => c.bin === "hc" && c.args[0] === "label");
  assert.equal(hcLabel?.on ?? null, null);
  assert.deepEqual(hcLabel?.args, ["label", "retriever/t8p", `${LABEL_STREAM}=${stRem.key}`]);

  // Remote $HOME was lazily fetched and cached.
  assert.equal(await coord.ensureHomeDir("retriever"), "/home/bits");
  assert.equal(coord.homeDirFor("retriever"), "/home/bits");
});

test("cross-machine terminal.marks skip offline machines and survive active remote read rejection", async () => {
  const sLocal = makeSessionJson({
    host: "h-loc",
    id: "s-loc",
    stream_id: "st-loc",
    title: "Local Agent",
    status: "waiting",
  });
  const sRem = makeSessionJson({
    host: "h-rem",
    id: "s-rem",
    stream_id: "st-rem",
    title: "Remote Agent",
    status: "active",
  });
  const published = [];
  const calls = [];
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      const on = opts?.on ?? null;
      calls.push({ bin, args, on });
      if (args[0] === "config") {
        return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      }
      if (on === "retriever") {
        throw new Error("ssh transport reset");
      }
      if (on === "offline-box") {
        throw new Error("should not call offline machine");
      }
      if (on === null && args[0] === "session" && args[1] === "list") {
        return { code: 0, stdout: JSON.stringify({ items: [sLocal] }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    publishShared: (k, v) => published.push({ k, v }),
  });

  await coord.observe({
    activeSpace: { id: "retriever/sp1", machine: "retriever" },
    activeTabId: "retriever/tab1",
    visibleTerminals: ["retriever/t8p"],
    focusedTerminal: "retriever/t8p",
    terminalList: [
      {
        address: "retriever/t8p",
        machine: "retriever",
        state: "live",
        labels: { [LABEL_SESSION]: sRem.key },
      },
      {
        address: "t1",
        state: "live",
        labels: { [LABEL_SESSION]: sLocal.key },
      },
      {
        address: "offline-box/t9",
        machine: "offline-box",
        state: "live",
        labels: { [LABEL_SESSION]: "h-off/pi/s-off" },
      },
    ],
    panes: [
      { pane: "retriever/p1", tab: "retriever/tab1", terminal: "retriever/t8p", program: { key: "pi", agent: true } },
      { pane: "p1", tab: "tab-loc", terminal: "t1", program: { key: "pi", agent: true } },
      { pane: "offline-box/p9", tab: "offline-box/tab9", terminal: "offline-box/t9", program: { key: "pi", agent: true } },
    ],
    agents: [
      { address: "retriever/t8p", program: { key: "pi", agent: true } },
      { address: "t1", program: { key: "pi", agent: true } },
      { address: "offline-box/t9", program: { key: "pi", agent: true } },
    ],
    machineList: [
      { name: null, layout: "ready" },
      { name: "retriever", layout: "ready" },
      { name: "offline-box", layout: "unavailable" },
    ],
  });

  // Active remote failure surfaced in readError without throwing...
  assert.match(coord.readError ?? "", /ssh transport reset/);
  // ...while offline-box was never called...
  assert.equal(calls.some((c) => c.on === "offline-box"), false);
  // ...and the healthy local agent STILL acquired its session and terminal.marks entry!
  assert.equal(coord.sessions.get(sLocal.key)?.key, sLocal.key);
  assert.deepEqual(published.at(-1)?.v?.t1, statusToTerminalMark("waiting"));
});

test("hostScope toggle, per-machine cache isolation, and out-of-order deferred responses do not cross-contaminate", async () => {
  const stLocalOnly = makeStreamJson({ host: "h-loc", id: "st-loc", title: "Local Only" });
  const stRemOnly = makeStreamJson({ host: "h-rem", id: "st-rem", title: "Remote Only" });

  let resolveLocalList;
  const localListDeferred = new Promise((r) => {
    resolveLocalList = r;
  });

  const listCalls = [];
  const identityCalls = [];
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      const on = opts?.on ?? null;
      if (args[0] === "config") {
        return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      }
      if (args[0] === "catalog" && args[1] === "label") {
        identityCalls.push({ on });
        if (on === "retriever") {
          return { code: 0, stdout: JSON.stringify({ host_id: "h-rem", label: "retriever" }), stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify({ host_id: "h-loc", label: "local" }), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "list") {
        const isLocalFlag = args.includes("--local");
        listCalls.push({ on, isLocalFlag });
        if (on === null && isLocalFlag) {
          return localListDeferred;
        }
        if (on === "retriever" && isLocalFlag) {
          return {
            code: 0,
            stdout: JSON.stringify({ items: [stRemOnly], unreadable: [] }),
            stderr: "",
          };
        }
        if (on === "retriever" && !isLocalFlag) {
          return {
            code: 0,
            stdout: JSON.stringify({ items: [stRemOnly, stLocalOnly], unreadable: [] }),
            stderr: "",
          };
        }
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  // 1. Start slow local/This-host listing.
  coord.activeMachine = null;
  coord.hostScope = "local";
  const pendingLocal = coord.ensureHostStreams(true);

  // 2. Before local resolves, switch to retriever + All hosts and fetch immediately.
  coord.activeMachine = "retriever";
  await coord.setHostScope("all");
  await Promise.all(coord._identityProbes.values());
  assert.deepEqual(
    coord.getStreamList().items.map((s) => s.key),
    [stRemOnly.key, stLocalOnly.key]
  );

  // 3. Now resolve the delayed local/This-host response — it must NOT overwrite retriever/All-hosts!
  resolveLocalList({
    code: 0,
    stdout: JSON.stringify({ items: [stLocalOnly], unreadable: [] }),
    stderr: "",
  });
  await pendingLocal;

  assert.equal(coord.activeMachine, "retriever");
  assert.equal(coord.hostScope, "all");
  assert.deepEqual(
    coord.getStreamList().items.map((s) => s.key),
    [stRemOnly.key, stLocalOnly.key]
  );

  // 4. Switching back to local/This-host sees the cached local bucket immediately.
  coord.activeMachine = null;
  coord.hostScope = "local";
  assert.deepEqual(
    coord.getStreamList().items.map((s) => s.key),
    [stLocalOnly.key]
  );
  assert.equal(coord.machineForHost("h-loc"), null);
  assert.equal(coord.machineForHost("h-rem"), "retriever");

  // 5. Verify --local flag was passed for local scope, omitted for all scope,
  //    and the unchecked remote ran its one-time `catalog label --json` identity query.
  assert.deepEqual(listCalls, [
    { on: null, isLocalFlag: true },
    { on: "retriever", isLocalFlag: false },
  ]);
  assert.deepEqual(identityCalls, [{ on: "retriever" }]);
});

test("initial inspectStream and previewSession route to remote owner for unsynced remote-only records", async () => {
  const sRem = makeSessionJson({
    host: "h-rem",
    id: "s-rem-new",
    stream_id: "st-rem-new",
    title: "Fresh Remote Session",
  });
  const stRem = makeStreamJson({
    host: "h-rem",
    id: "st-rem-new",
    title: "Fresh Remote Stream",
    sessions: [sRem],
  });

  const calls = [];
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      const on = opts?.on ?? null;
      calls.push({ bin, args, on });
      if (args[0] === "stream" && args[1] === "show") {
        // Exists ONLY on retriever, not yet synced to local Mac!
        if (on === "retriever" && args[2] === stRem.key) {
          return { code: 0, stdout: JSON.stringify(stRem), stderr: "" };
        }
        return {
          code: 1,
          stdout: JSON.stringify({ error: { kind: "not-found", message: "not found locally" } }),
          stderr: "",
        };
      }
      if (args[0] === "session" && args[1] === "show") {
        if (on === "retriever" && args[2] === sRem.key) {
          return { code: 0, stdout: JSON.stringify(sRem), stderr: "" };
        }
        return {
          code: 1,
          stdout: JSON.stringify({ error: { kind: "not-found", message: "not found locally" } }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  // Currently focused on local Mac space, but retriever's hostId was learned passively.
  coord.activeMachine = null;
  coord.recordHostMachine("h-rem", "retriever");

  const loadedStream = await coord.inspectStream(stRem.key);
  assert.equal(loadedStream?.key, stRem.key);
  const loadedSession = await coord.previewSession(sRem.key, stRem.key);
  assert.equal(loadedSession?.key, sRem.key);

  assert.deepEqual(
    calls.map((c) => ({ cmd: `${c.args[0]} ${c.args[1]}`, on: c.on })),
    [
      { cmd: "stream show", on: "retriever" },
      { cmd: "session show", on: "retriever" },
    ]
  );
});

test("mutations route to owning remote machine, fail fast for unmapped/offline hosts, and handle rejections", async () => {
  const sRem = makeSessionJson({ host: "h-rem", id: "s1", stream_id: "st1", status: "active" });
  const stRem = makeStreamJson({ host: "h-rem", id: "st1", sessions: [sRem] });

  const calls = [];
  let rejectRemote = false;
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      const on = opts?.on ?? null;
      calls.push({ bin, args, on });
      if (on === "retriever" && rejectRemote) {
        throw new Error("remote unreachable");
      }
      if (args[0] === "session" && args[1] === "edit") {
        sRem.status = "parked";
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "session" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(sRem), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(stRem), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "delete") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  coord.activeMachine = null;
  coord.recordHostMachine("h-loc", null);
  coord.recordHostMachine("h-rem", "retriever");
  coord._hasMachineSnapshot = true;
  coord.machineLayouts.set("retriever", "ready");

  // 1. Cross-host edit from Mac space routes to retriever.
  const okRes = await coord.setSessionStatus(sRem.key, "parked", stRem.key);
  assert.equal(okRes.ok, true);
  assert.equal(calls[0].on, "retriever");

  // 2. Unmapped host fails fast with clear boundary error (zero CLI calls).
  calls.length = 0;
  const unmappedRes = await coord.setSessionStatus("h-unknown/pi/s9", "parked");
  assert.equal(unmappedRes.ok, false);
  assert.match(unmappedRes.error, /not linked to an online machine/);
  assert.equal(calls.length, 0);

  // 3. Offline mapped host fails fast without calling exec.
  coord.machineLayouts.set("retriever", "unavailable");
  const offlineRes = await coord.deleteStream(stRem.key);
  assert.equal(offlineRes.ok, false);
  assert.match(offlineRes.error, /retriever is offline/);
  assert.equal(calls.length, 0);

  // 4. Transport rejection during mutation returns structured error instead of rejecting.
  coord.machineLayouts.set("retriever", "ready");
  rejectRemote = true;
  const rejRes = await coord.dropReference(sRem.key, "https://example.com", stRem.key);
  assert.equal(rejRes.ok, false);
  assert.match(rejRes.error, /remote unreachable/);
  assert.match(coord.actionError?.message ?? "", /remote unreachable/);
});

test("openWork routes remote resume via herdr-app do space.new/tab.new and distinguishes remote test -d rejection from missing dir", async () => {
  const sRem = makeSessionJson({
    host: "h-rem",
    id: "s-rem",
    stream_id: "st-rem",
    title: "Remote Task",
    status: "parked",
    directory: { path: "/home/bits/code/streams", repository: null },
  });
  const stRem = makeStreamJson({
    host: "h-rem",
    id: "st-rem",
    title: "Remote Effort",
    sessions: [sRem],
  });
  const stKey = "h-rem/st-rem";

  // Case 1: Successful remote resume into an existing remote space via tab.new.
  {
    const calls = [];
    const ran = [];
    const coord = new StreamsCoordinator({
      exec: async (bin, args, opts) => {
        const on = opts?.on ?? null;
        calls.push({ bin, args, on });
        if (args[0] === "config") return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
        if (args[0] === "stream" && args[1] === "show") {
          return { code: 0, stdout: JSON.stringify(stRem), stderr: "" };
        }
        if (args[0] === "session" && args[1] === "list") {
          return { code: 0, stdout: JSON.stringify({ items: [sRem] }), stderr: "" };
        }
        if (bin === "herdr-app" && args[0] === "do") {
          return {
            code: 0,
            stdout: JSON.stringify({
              space: "retriever/sp-rem-1",
              tab: "retriever/tb-rem-2",
              pane: "retriever/p-rem-2",
              terminal: "retriever/t8b",
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      streamsBin: "/Users/wendell/.local/bin/streams",
      newId: () => "id1",
    });
    coord.activeMachine = "retriever";
    coord.recordHostMachine("h-rem", "retriever");

    const res = await coord.openWork(
      {
        stream: stKey,
        spaces: [{ id: "retriever/sp-rem-1", name: "Remote Effort", machine: "retriever", tabs: [{ id: "retriever/tb-rem-1" }] }],
        terminalList: [
          {
            address: "retriever/t8a",
            machine: "retriever",
            state: "live",
            labels: { [LABEL_STREAM]: stKey, [LABEL_HERDR_SPACE]: "sp-rem-1" },
          },
        ],
        panes: [{ pane: "retriever/p-rem-1", tab: "retriever/tb-rem-1", terminal: "retriever/t8a" }],
      },
      { run: (cmd, arg) => ran.push({ cmd, arg }) }
    );

    assert.equal(res.ok, true);
    const listCall = calls.find((c) => c.args[0] === "session" && c.args[1] === "list");
    assert.equal(listCall?.on, "retriever");
    assert.equal(listCall?.bin, "streams");

    const appCall = calls.find((c) => c.bin === "herdr-app");
    assert.equal(appCall?.on, null);
    assert.equal(appCall?.args[0], "do");
    assert.equal(appCall?.args[1], "tab.new");
    assert.deepEqual(JSON.parse(appCall.args[2]), {
      space: "retriever/sp-rem-1",
      name: "Remote Task",
      folder: "/home/bits/code/streams",
      argv: ["streams", "session", "resume", sRem.key],
      focus: true,
    });
    assert.deepEqual(ran, []);
  }

  // Case 2: Launch fails + remote `test -d` rejects (transport failure) -> must NOT claim folder is missing!
  {
    const coord = new StreamsCoordinator({
      exec: async (bin, args, opts) => {
        if (args[0] === "config") return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
        if (args[0] === "stream" && args[1] === "show") {
          return { code: 0, stdout: JSON.stringify(stRem), stderr: "" };
        }
        if (args[0] === "session" && args[1] === "list") {
          return { code: 0, stdout: JSON.stringify({ items: [sRem] }), stderr: "" };
        }
        if (bin === "herdr-app") {
          return {
            code: 1,
            stdout: JSON.stringify({ error: "No such file or directory" }),
            stderr: "",
          };
        }
        if (bin === "test") {
          assert.equal(opts?.on, "retriever");
          throw new Error("connection timed out");
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    coord.activeMachine = "retriever";
    coord.recordHostMachine("h-rem", "retriever");

    const res = await coord.openWork({ stream: stKey });
    assert.equal(res.ok, false);
    assert.doesNotMatch(coord.actionError?.title ?? "", /Folder missing/);
    assert.doesNotMatch(res.error ?? "", /no longer exists/);
  }

  // Case 3: Launch fails + remote `test -d` returns exit code 1 -> formats missing folder with cached remote $HOME (~).
  {
    const coord = new StreamsCoordinator({
      exec: async (bin, args, opts) => {
        if (args[0] === "config") return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
        if (args[0] === "stream" && args[1] === "show") {
          return { code: 0, stdout: JSON.stringify(stRem), stderr: "" };
        }
        if (args[0] === "session" && args[1] === "list") {
          return { code: 0, stdout: JSON.stringify({ items: [sRem] }), stderr: "" };
        }
        if (bin === "herdr-app") {
          return {
            code: 1,
            stdout: JSON.stringify({ error: "folder does not exist" }),
            stderr: "",
          };
        }
        if (bin === "test") {
          assert.equal(opts?.on, "retriever");
          return { code: 1, stdout: "", stderr: "" };
        }
        if (bin === "sh") {
          assert.equal(opts?.on, "retriever");
          return { code: 0, stdout: "/home/bits\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    coord.activeMachine = "retriever";
    coord.recordHostMachine("h-rem", "retriever");

    const res = await coord.openWork({ stream: stKey });
    assert.equal(res.ok, false);
    assert.match(coord.actionError?.title ?? "", /Folder missing/);
    assert.match(res.error ?? "", /~\/code\/streams no longer exists/);
  }
});

test("openReference routes document reads remotely, falls back to native cross-machine, and ensureHomeDir caches & recovers", async () => {
  const calls = [];
  const ran = [];
  let homeAttempts = 0;
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      const on = opts?.on ?? null;
      calls.push({ bin, args, on });
      if (args[0] === "config") {
        return {
          code: 0,
          stdout: JSON.stringify({ herdr: { viewer: { mode: "editor", placement: "pane-right" } } }),
          stderr: "",
        };
      }
      if (args[0] === "session" && args[1] === "document" && args[2] === "read") {
        return { code: 0, stdout: "# Remote Design\nHello", stderr: "" };
      }
      if (bin === "sh") {
        homeAttempts += 1;
        if (homeAttempts === 1) throw new Error("temporary network blip");
        return { code: 0, stdout: "/home/bits\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    streamsBin: "/Users/wendell/.local/bin/streams",
  });

  coord.recordHostMachine("h-rem", "retriever");

  // 1. Cross-machine preview (activeSpace is local Mac, document owned by retriever, viewer mode is "editor"):
  //    automatically falls back to native viewer reading via { on: "retriever" }.
  coord.activeMachine = null;
  const crossRes = await coord.openReference(
    {
      kind: "document",
      session: "h-rem/pi/s1",
      path: "docs/plan.md",
      title: "plan.md",
      filename: "plan.md",
    },
    {
      activeSpaceId: "sp-local",
      activeTabId: "tab-local",
      targetPaneId: "p-local",
      run: (cmd, arg) => ran.push({ cmd, arg }),
    }
  );
  assert.equal(crossRes.ok, true);
  const readCall = calls.find((c) => c.args[0] === "session" && c.args[1] === "document");
  assert.equal(readCall?.on, "retriever");
  assert.equal(readCall?.bin, "streams");
  assert.equal(ran[0]?.cmd, "pane.split");
  assert.equal(ran[0]?.arg?.mod, "streams");
  assert.match(ran[0]?.arg?.props?.content ?? "", /Remote Design/);

  // 2. Same-machine remote preview uses launch_command with portable "streams" bin (not Mac path).
  ran.length = 0;
  coord.activeMachine = "retriever";
  const sameRes = await coord.openReference(
    {
      kind: "document",
      session: "h-rem/pi/s1",
      path: "docs/plan.md",
      title: "plan.md",
      filename: "plan.md",
    },
    {
      activeSpaceId: "retriever/sp1",
      activeTabId: "retriever/tab1",
      targetPaneId: "retriever/p1",
      run: (cmd, arg) => ran.push({ cmd, arg }),
    }
  );
  assert.equal(sameRes.ok, true);
  assert.equal(ran[0]?.cmd, "pane.split");
  assert.deepEqual(ran[0]?.arg?.argv, [
    "streams",
    "session",
    "document",
    "view",
    "h-rem/pi/s1",
    "docs/plan.md",
  ]);

  // 3. ensureHomeDir recovers after initial failure, then caches on subsequent calls.
  assert.equal(await coord.ensureHomeDir("retriever"), null);
  assert.equal(coord.homeDirFor("retriever"), null);
  const [h1, h2] = await Promise.all([
    coord.ensureHomeDir("retriever"),
    coord.ensureHomeDir("retriever"),
  ]);
  assert.equal(h1, "/home/bits");
  assert.equal(h2, "/home/bits");
  assert.equal(await coord.ensureHomeDir("retriever"), "/home/bits");
  assert.equal(homeAttempts, 2);
});

test("empty local host refuses owner-only actions on unmapped synced remote records without running locally", async () => {
  const sRem = makeSessionJson({
    host: "h-rem",
    id: "s-rem",
    stream_id: "st-rem",
    status: "parked",
    directory: { path: "/home/bits/code/streams", repository: null },
  });
  const stRem = makeStreamJson({
    host: "h-rem",
    id: "st-rem",
    title: "Synced Remote Stream",
    sessions: [sRem],
  });

  const calls = [];
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      const on = opts?.on ?? null;
      calls.push({ bin, args, on });
      if (args[0] === "config") {
        return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      }
      if (args[0] === "catalog" && args[1] === "label") {
        return { code: 0, stdout: JSON.stringify({ host_id: "h-loc", label: "mac" }), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "list") {
        // Local host has ZERO local Streams, while All hosts returns the synced remote Stream.
        if (args.includes("--local")) {
          return { code: 0, stdout: JSON.stringify({ items: [], unreadable: [] }), stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify({ items: [stRem], unreadable: [] }), stderr: "" };
      }
      throw new Error(`unexpected local execution for unmapped foreign owner: ${bin} ${args.join(" ")}`);
    },
  });

  // No pre-registered host IDs at all: local `--local` returns empty, then user toggles All hosts.
  await coord.ensureHostStreams(true);
  await coord.setHostScope("all");
  await Promise.all(coord._identityProbes.values());
  assert.equal(coord.machineForHost("h-loc"), null);
  assert.deepEqual(
    coord.getStreamList().items.map((s) => s.key),
    [stRem.key]
  );
  calls.length = 0;

  // Every owner-only action must refuse cleanly with ZERO local hc run / mutation / document calls.
  const openRes = await coord.openWork({ stream: stRem.key });
  assert.equal(openRes.ok, false);
  assert.match(openRes.error, /not linked to an online machine/);

  const statusRes = await coord.setSessionStatus(sRem.key, "active", stRem.key);
  assert.equal(statusRes.ok, false);
  assert.match(statusRes.error, /not linked to an online machine/);

  const dropRes = await coord.dropReference(sRem.key, "docs/a.md", stRem.key);
  assert.equal(dropRes.ok, false);
  assert.match(dropRes.error, /not linked to an online machine/);

  const delRes = await coord.deleteStream(stRem.key);
  assert.equal(delRes.ok, false);
  assert.match(delRes.error, /not linked to an online machine/);

  const docRes = await coord.openReference({
    kind: "document",
    session: sRem.key,
    path: "docs/a.md",
    title: "a.md",
  });
  assert.equal(docRes.ok, false);
  assert.match(docRes.error, /not linked to an online machine/);

  // Only config get ran during openWork/openReference; zero local stream/session/hc mutations.
  assert.equal(
    calls.some((c) => c.bin === "hc" || c.args[0] === "session" || c.args[1] === "delete"),
    false
  );

  // Companion check: arriving on a local host in All hosts mode (before --local ever ran) lazily
  // queries `catalog label --json` once, learns local host ID, and allows local actions.
  const stLocal = makeStreamJson({ host: "h-loc", id: "st-loc", title: "Local Stream" });
  const sLocal = makeSessionJson({ host: "h-loc", id: "s-loc", stream_id: "st-loc", status: "active" });
  const probeCalls = [];
  const coord2 = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      const on = opts?.on ?? null;
      probeCalls.push({ bin, args, on });
      if (args[0] === "catalog" && args[1] === "label") {
        return { code: 0, stdout: JSON.stringify({ host_id: "h-loc", label: "mac" }), stderr: "" };
      }
      if (args[0] === "session" && args[1] === "edit") {
        sLocal.status = "parked";
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "session" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(sLocal), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(stLocal), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  coord2.hostScope = "all";
  const localEdit = await coord2.setSessionStatus(sLocal.key, "parked", stLocal.key);
  assert.equal(localEdit.ok, true);
  assert.equal(coord2.machineForHost("h-loc"), null);
  assert.equal(
    probeCalls.filter((c) => c.args[0] === "catalog" && c.args[1] === "label").length,
    1
  );
  // Foreign host on coord2 is still refused cleanly with zero additional identity calls.
  const foreignEdit = await coord2.setSessionStatus(sRem.key, "parked", stRem.key);
  assert.equal(foreignEdit.ok, false);
  assert.match(foreignEdit.error, /not linked to an online machine/);
  assert.equal(
    probeCalls.filter((c) => c.args[0] === "catalog" && c.args[1] === "label").length,
    1
  );
});

test("parkAllSessions and closeAllSessions surface errors when prerequisite remote stream show rejects", async () => {
  const coord = new StreamsCoordinator({
    exec: async (_bin, args, opts) => {
      if (opts?.on === "retriever" && args[0] === "stream" && args[1] === "show") {
        throw new Error("ssh connection timed out");
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    },
  });
  coord.recordHostMachine("h-rem", "retriever");

  const parkRes = await coord.parkAllSessions("h-rem/st-1");
  assert.equal(parkRes.ok, false);
  assert.deepEqual(parkRes.updated, []);
  assert.match(parkRes.error ?? "", /ssh connection timed out/);
  assert.equal(coord.actionError?.title, "Could not park all sessions");
  assert.match(coord.actionError?.message ?? "", /ssh connection timed out/);

  coord.clearActionError();

  const closeRes = await coord.closeAllSessions("h-rem/st-1");
  assert.equal(closeRes.ok, false);
  assert.deepEqual(closeRes.updated, []);
  assert.match(closeRes.error ?? "", /ssh connection timed out/);
  assert.equal(coord.actionError?.title, "Could not close all sessions");
  assert.match(coord.actionError?.message ?? "", /ssh connection timed out/);
});

test("foreignHostBadge hides active host and cold boot, distinguishes online/loading/offline/unmapped, and probes unseeded All hosts", async () => {
  const coord = new StreamsCoordinator({ exec: async () => ({ code: 0, stdout: "", stderr: "" }) });
  coord._hasMachineSnapshot = true;
  coord.machineLayouts = new Map([
    ["retriever", "ready"],
    ["buildbox", "loading"],
  ]);

  // Cold boot (no host mapping discovered yet): never flash a false-positive foreign chip.
  assert.equal(coord.foreignHostBadge("h-local/s1", null), null);
  assert.equal(coord.foreignHostBadge("/invalid", null), null);
  assert.equal(coord.foreignHostBadge("", null), null);

  // Once the active host's identity is known, unmapped hosts report as unmapped.
  coord.recordHostMachine("0abb3ca7-local", null);
  assert.deepEqual(coord.foreignHostBadge("abcdef123456/s1", null), {
    label: "abcdef12",
    state: "unmapped",
    tooltip:
      "Host abcdef12 is not linked yet — visit its space or open a terminal there (read-only)",
  });

  // Map ready remote and connecting remote hosts.
  coord.recordHostMachine("62435806-rem", "retriever");
  coord.recordHostMachine("99999999-box", "buildbox");

  // Same host returns null from both local and remote active spaces (supports record, key, or bare hostId).
  assert.equal(
    coord.foreignHostBadge({ key: "0abb3ca7-local/s1", host_id: "0abb3ca7-local" }, null),
    null
  );
  assert.equal(coord.foreignHostBadge("62435806-rem", "retriever"), null);

  // Viewing remote records from local space: online vs. loading vs. offline vs. unmapped.
  assert.deepEqual(
    coord.foreignHostBadge({ key: "62435806-rem/s2", host_id: "62435806-rem" }, null),
    {
      label: "retriever",
      state: "online",
      tooltip: "On retriever",
    }
  );
  assert.deepEqual(coord.foreignHostBadge("99999999-box", null), {
    label: "buildbox",
    state: "loading",
    tooltip: "Connecting to buildbox — read-only until ready",
  });
  coord.machineLayouts.set("buildbox", "unavailable");
  assert.deepEqual(coord.foreignHostBadge("99999999-box/s3", null), {
    label: "buildbox",
    state: "offline",
    tooltip: "buildbox is offline — read-only (writes and resume unavailable)",
  });
  assert.deepEqual(coord.foreignHostBadge("deadbeef-1234", null), {
    label: "deadbeef",
    state: "unmapped",
    tooltip:
      "Host deadbeef is not linked yet — visit its space or open a terminal there (read-only)",
  });

  // Viewing local record from remote space.
  assert.deepEqual(
    coord.foreignHostBadge({ key: "0abb3ca7-local/s1", host_id: "0abb3ca7-local" }, "retriever"),
    {
      label: "local",
      state: "online",
      tooltip: "On local",
    }
  );

  // Regression: reaching a remote All hosts view without preseeding hostToMachine queries
  // `catalog label --json` once, suppresses the active remote's own badge, reports foreign
  // unmapped hosts, and does not re-query.
  const stRem = makeStreamJson({ host: "62435806-rem", id: "st-r", title: "Remote Streams" });
  const stOther = makeStreamJson({ host: "deadbeef-9999", id: "st-o", title: "Other Host Stream" });
  let probeCount = 0;
  const unseeded = new StreamsCoordinator({
    exec: async (_bin, args, opts) => {
      const on = opts?.on ?? null;
      if (args[0] === "catalog" && args[1] === "label" && on === "retriever") {
        probeCount += 1;
        return {
          code: 0,
          stdout: JSON.stringify({ host_id: "62435806-rem", label: "retriever" }),
          stderr: "",
        };
      }
      if (args[0] === "stream" && args[1] === "list") {
        if (on === "retriever" && !args.includes("--local")) {
          return {
            code: 0,
            stdout: JSON.stringify({ items: [stRem, stOther], unreadable: [] }),
            stderr: "",
          };
        }
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  unseeded._hasMachineSnapshot = true;
  unseeded.machineLayouts.set("retriever", "ready");
  unseeded.activeMachine = "retriever";
  await unseeded.setHostScope("all");
  await Promise.all(unseeded._identityProbes.values());

  assert.equal(probeCount, 1);
  assert.equal(unseeded.machineForHost("62435806-rem"), "retriever");
  assert.equal(unseeded.foreignHostBadge(stRem), null);
  assert.deepEqual(unseeded.foreignHostBadge(stOther), {
    label: "deadbeef",
    state: "unmapped",
    tooltip:
      "Host deadbeef is not linked yet — visit its space or open a terminal there (read-only)",
  });

  // Subsequent forced refresh in All hosts does not re-run the owner probe.
  await unseeded.ensureHostStreams(true);
  assert.equal(probeCount, 1);
});

test("formatHostStreamMeta promotes goal, suppresses zero/redundant counts, and hides empty line 2", () => {
  const remoteBadge = { label: "retriever", state: "online", tooltip: "On retriever" };

  assert.deepEqual(
    formatHostStreamMeta({
      groupId: "open",
      openCount: 2,
      activeSessions: 5,
      goalShort: "  Workspace setup  ",
      hostBadge: remoteBadge,
    }),
    {
      goalText: "Workspace setup",
      countText: "2 open",
      hostBadge: remoteBadge,
      hasSecondLine: true,
    }
  );

  // Not open: never emits "none open" or "0 active"; shows active count only when > 0.
  assert.deepEqual(
    formatHostStreamMeta({
      groupId: "not_open",
      openCount: 0,
      activeSessions: 7,
      goalShort: "Spanwide cost doc",
      hostBadge: null,
    }),
    {
      goalText: "Spanwide cost doc",
      countText: "7 active",
      hostBadge: null,
      hasSecondLine: true,
    }
  );

  assert.deepEqual(
    formatHostStreamMeta({
      groupId: "not_open",
      openCount: 0,
      activeSessions: 0,
      goalShort: "Panel composition",
      hostBadge: null,
    }),
    {
      goalText: "Panel composition",
      countText: "",
      hostBadge: null,
      hasSecondLine: true,
    }
  );

  // Done & closed omits counts even if activeSessions/openCount were non-zero.
  assert.deepEqual(
    formatHostStreamMeta({
      groupId: "done_closed",
      openCount: 0,
      activeSessions: 2,
      goalShort: "",
      hostBadge: null,
    }),
    {
      goalText: "",
      countText: "",
      hostBadge: null,
      hasSecondLine: false,
    }
  );

  // Missing goal still keeps line 2 visible when a host badge or count exists.
  assert.deepEqual(
    formatHostStreamMeta({
      groupId: "done_closed",
      openCount: 0,
      activeSessions: 0,
      goalShort: null,
      hostBadge: remoteBadge,
    }),
    {
      goalText: "",
      countText: "",
      hostBadge: remoteBadge,
      hasSecondLine: true,
    }
  );
});

test("ensureMachineIdentity uses catalog label --json (including empty catalogs), recovers on retry, preserves deletions during pending queries, and deduplicates concurrent calls", async () => {
  const stRem = makeStreamJson({ host: "62435806-rem", id: "st-r", title: "Remote Streams" });
  const sRem = makeSessionJson({
    host: "62435806-rem",
    id: "s-r",
    stream_id: "st-r",
    status: "active",
  });

  // (a) Identity query fails (transportError) while All hosts list succeeds:
  //     rows still populate and the machine stays unchecked for later recovery.
  let failProbe = true;
  let probeCalls = 0;
  const coordFail = new StreamsCoordinator({
    exec: async (_bin, args, opts) => {
      const on = opts?.on ?? null;
      if (args[0] === "catalog" && args[1] === "label" && on === "retriever") {
        probeCalls += 1;
        if (failProbe) {
          throw new Error("ssh probe timed out");
        }
        return {
          code: 0,
          stdout: JSON.stringify({ host_id: stRem.host_id, label: "retriever" }),
          stderr: "",
        };
      }
      if (args[0] === "stream" && args[1] === "list" && on === "retriever" && !args.includes("--local")) {
        return { code: 0, stdout: JSON.stringify({ items: [stRem], unreadable: [] }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  coordFail._hasMachineSnapshot = true;
  coordFail.machineLayouts.set("retriever", "ready");
  coordFail.activeMachine = "retriever";

  await coordFail.setHostScope("all");
  await Promise.all(coordFail._identityProbes.values());
  assert.equal(probeCalls, 1);
  assert.deepEqual(
    coordFail.getStreamList().items.map((s) => s.key),
    [stRem.key]
  );
  assert.equal(coordFail.machineForHost(stRem.host_id), undefined);
  assert.equal(coordFail.foreignHostBadge(stRem), null);

  // Once the transient error clears, a subsequent refresh learns ownership and reports unmapped hosts.
  failProbe = false;
  await coordFail.ensureHostStreams(true);
  await Promise.all(coordFail._identityProbes.values());
  assert.equal(probeCalls, 2);
  assert.equal(coordFail.machineForHost(stRem.host_id), "retriever");
  assert.equal(coordFail.foreignHostBadge(stRem), null);
  assert.equal(coordFail.foreignHostBadge("deadbeef-9999/st-o")?.state, "unmapped");

  // (b) Even on a machine with ZERO local Streams, `catalog label --json` immediately returns
  //     its authoritative host_id on the very first call, notifies views, and never re-queries.
  const stSynced = makeStreamJson({ host: "0abb3ca7-mac", id: "st-mac", title: "Synced Mac" });
  const stKnownForeign = makeStreamJson({
    host: "11112222-box",
    id: "st-box",
    title: "Known Foreign",
  });
  let emptyProbeCalls = 0;
  let emptyNotifyCount = 0;
  let resolveInitialIdentity;
  const initialIdentityPromise = new Promise((r) => {
    resolveInitialIdentity = r;
  });
  const coordEmpty = new StreamsCoordinator({
    notify: () => {
      emptyNotifyCount += 1;
    },
    exec: async (_bin, args, opts) => {
      const on = opts?.on ?? null;
      if (args[0] === "catalog" && args[1] === "label" && on === "retriever") {
        emptyProbeCalls += 1;
        return initialIdentityPromise;
      }
      if (args[0] === "stream" && args[1] === "list" && on === "retriever" && !args.includes("--local")) {
        return {
          code: 0,
          stdout: JSON.stringify({ items: [stSynced, stKnownForeign], unreadable: [] }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  coordEmpty._hasMachineSnapshot = true;
  coordEmpty.machineLayouts.set("retriever", "ready");
  coordEmpty.machineLayouts.set("buildbox", "ready");
  coordEmpty.recordHostMachine(stKnownForeign.host_id, "buildbox");
  coordEmpty.activeMachine = "retriever";

  await coordEmpty.setHostScope("all");
  assert.equal(coordEmpty.foreignHostBadge(stSynced), null);
  assert.equal(coordEmpty.foreignHostBadge(stKnownForeign)?.label, "buildbox");

  const notifiesBeforeResolve = emptyNotifyCount;
  resolveInitialIdentity({
    code: 0,
    stdout: JSON.stringify({ host_id: stRem.host_id, label: null }),
    stderr: "",
  });
  await Promise.all(coordEmpty._identityProbes.values());
  assert.equal(emptyProbeCalls, 1);
  assert.equal(coordEmpty.machineForHost(stRem.host_id), "retriever");
  assert.equal(emptyNotifyCount, notifiesBeforeResolve + 1);
  assert.equal(coordEmpty.foreignHostBadge(stRem), null);
  assert.equal(coordEmpty.foreignHostBadge(stSynced)?.state, "unmapped");

  const foreignDel = await coordEmpty.deleteStream(stSynced.key);
  assert.equal(foreignDel.ok, false);
  await coordEmpty.ensureHostStreams(true);
  assert.equal(emptyProbeCalls, 1);

  // (c) Through observe(): a slow identity query must NOT hold the sidebar loading guard once the
  //     All hosts list resolves, deleting a Stream while the query is pending must NOT be undone
  //     when the query settles, and concurrent ensureMachineIdentity calls share one exec.
  const stDel = makeStreamJson({ host: "0abb3ca7-mac", id: "st-del", title: "Empty Local Stream" });
  let resolveSlowProbe;
  const slowProbePromise = new Promise((r) => {
    resolveSlowProbe = r;
  });
  let concurrentProbes = 0;
  let notifyCount = 0;
  const coordRace = new StreamsCoordinator({
    notify: () => {
      notifyCount += 1;
    },
    exec: async (_bin, args, opts) => {
      const on = opts?.on ?? null;
      if (args[0] === "catalog" && args[1] === "label" && on === "retriever") {
        concurrentProbes += 1;
        return slowProbePromise;
      }
      if (args[0] === "stream" && args[1] === "list" && on === "retriever" && !args.includes("--local")) {
        return {
          code: 0,
          stdout: JSON.stringify({ items: [stRem, stDel], unreadable: [] }),
          stderr: "",
        };
      }
      if (args[0] === "stream" && args[1] === "delete") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  coordRace.recordHostMachine(stDel.host_id, null);
  coordRace.hostScope = "all";

  const remSpace = { id: "retriever/sp-race", name: "Race Remote", machine: "retriever" };
  const obsRes = await coordRace.observe({
    activeSpace: remSpace,
    activeTabId: "retriever/tb-race",
    visibleTerminals: [],
    terminalList: [],
    machineList: [
      { name: null, layout: "ready" },
      { name: "retriever", layout: "ready" },
    ],
  });
  assert.equal(obsRes?.kind, "listing");
  assert.notEqual(coordRace.lastCompletedKey, null);
  assert.equal(coordRace.inFlightKey, null);
  assert.deepEqual(
    coordRace.getStreamList().items.map((s) => s.key),
    [stRem.key, stDel.key]
  );
  assert.equal(coordRace.foreignHostBadge(stRem), null);
  assert.deepEqual(coordRace.foreignHostBadge(stDel), {
    label: "local",
    state: "online",
    tooltip: "On local",
  });

  const concurrentWriteCheck = coordRace.ensureWriteMachineForKey(sRem.key);
  const delRes = await coordRace.deleteStream(stDel.key);
  assert.equal(delRes.ok, true);
  assert.deepEqual(
    coordRace.getStreamList().items.map((s) => s.key),
    [stRem.key]
  );
  assert.equal(concurrentProbes, 1);

  const notifiesBeforeProbeResolve = notifyCount;
  resolveSlowProbe({
    code: 0,
    stdout: JSON.stringify({ host_id: stRem.host_id, label: "retriever" }),
    stderr: "",
  });

  const writeTarget = await concurrentWriteCheck;
  await Promise.all(coordRace._identityProbes.values());
  assert.deepEqual(writeTarget, { ok: true, machine: "retriever" });
  assert.deepEqual(
    coordRace.getStreamList().items.map((s) => s.key),
    [stRem.key]
  );
  assert.equal(coordRace.foreignHostBadge(stRem), null);
  assert.equal(coordRace.foreignHostBadge("deadbeef-9999/st-x")?.state, "unmapped");
  assert.equal(notifyCount, notifiesBeforeProbeResolve + 1);
  assert.equal(concurrentProbes, 1);

  // (d) Deleting a Stream during an in-flight observe() list bumps bucket.seq and leaves
  //     lastCompletedKey cleared so a repeat observe() with the same snapshot refetches cleanly.
  const stKept = makeStreamJson({ host: "0abb3ca7-mac", id: "st-kept", title: "Kept Local Stream" });
  let resolveSlowList;
  const slowListPromise = new Promise((r) => {
    resolveSlowList = r;
  });
  let resolveListStarted;
  const listStarted = new Promise((r) => {
    resolveListStarted = r;
  });
  let listCalls = 0;
  const coordListDel = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "stream" && args[1] === "list") {
        listCalls += 1;
        if (listCalls === 1) {
          resolveListStarted();
          return slowListPromise;
        }
        return {
          code: 0,
          stdout: JSON.stringify({ items: [stKept], unreadable: [] }),
          stderr: "",
        };
      }
      if (args[0] === "stream" && args[1] === "delete") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  coordListDel.recordHostMachine(stDel.host_id, null);
  const localSpace = { id: "sp-local-del", name: "Local", machine: null };
  const localSnap = {
    activeSpace: localSpace,
    activeTabId: "tb-local-del",
    visibleTerminals: [],
    terminalList: [],
    machineList: [{ name: null, layout: "ready" }],
  };

  const staleObserve = coordListDel.observe(localSnap);
  await listStarted;
  const delDuringList = await coordListDel.deleteStream(stDel.key);
  assert.equal(delDuringList.ok, true);

  resolveSlowList({
    code: 0,
    stdout: JSON.stringify({ items: [stDel, stKept], unreadable: [] }),
    stderr: "",
  });
  const staleRes = await staleObserve;
  assert.equal(staleRes, null);
  assert.equal(coordListDel.lastCompletedKey, null);
  // Wait for the automatic invalidation refetch kicked off by deleteStream.
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(listCalls, 2);
  assert.deepEqual(
    coordListDel.getStreamList().items.map((s) => s.key),
    [stKept.key]
  );

  // A repeat observe() with the exact same snapshot completes cleanly without resurrecting stDel.
  const refetched = await coordListDel.observe(localSnap);
  assert.equal(refetched?.kind, "listing");
  assert.notEqual(coordListDel.lastCompletedKey, null);
  assert.deepEqual(
    coordListDel.getStreamList().items.map((s) => s.key),
    [stKept.key]
  );
});

test("pending mutation map tracks in-flight status, bulk stream, and resume actions and clears on error", async () => {
  let resolveEdit;
  const editPromise = new Promise((r) => {
    resolveEdit = r;
  });
  let notifyCount = 0;
  const coord = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "session" && args[1] === "edit") {
        return editPromise;
      }
      if (args[0] === "stream" && args[1] === "delete") {
        return { code: 1, stdout: "", stderr: "cannot delete" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
    notify: () => {
      notifyCount += 1;
    },
  });
  coord.configLoaded = true;
  coord.recordHostMachine("h1", null);

  const pendingCall = coord.setSessionStatus("h1/pi/sess1", "parked", "h1/st1");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(coord.isPending("status:h1/pi/sess1"), true);
  assert.ok(notifyCount >= 1);

  resolveEdit({ code: 1, stdout: "", stderr: "boom" });
  const res = await pendingCall;
  assert.equal(res.ok, false);
  assert.equal(coord.isPending("status:h1/pi/sess1"), false);

  const delRes = await coord.deleteStream("h1/st1");
  assert.equal(delRes.ok, false);
  assert.equal(coord.isPending("stream:h1/st1"), false);
});
test("renameSession and renameStream route to owning host, validate non-empty titles, and refresh caches", async () => {
  const calls = [];
  let sessionTitle = "Old session";
  let streamTitle = "Old stream";
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      calls.push({ bin, args, on: opts?.on ?? null });
      if (args[0] === "session" && args[1] === "edit") {
        sessionTitle = args[args.indexOf("--title") + 1];
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "edit") {
        streamTitle = args[args.indexOf("--title") + 1];
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (args[0] === "session" && args[1] === "show") {
        return {
          code: 0,
          stdout: JSON.stringify(
            makeSessionJson({ host: "h-rem", id: "s1", stream_id: "st1", title: sessionTitle })
          ),
          stderr: "",
        };
      }
      if (args[0] === "stream" && args[1] === "show") {
        return {
          code: 0,
          stdout: JSON.stringify(
            makeStreamJson({
              host: "h-rem",
              id: "st1",
              title: streamTitle,
              sessions: [
                makeSessionJson({ host: "h-rem", id: "s1", stream_id: "st1", title: sessionTitle }),
              ],
            })
          ),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });
  coord.configLoaded = true;
  coord._hasMachineSnapshot = true;
  coord.machineLayouts = new Map([["retriever", "ready"]]);
  coord.recordHostMachine("h-rem", "retriever");
  coord._upsertStream(
    {
      key: "h-rem/st1",
      host_id: "h-rem",
      id: "st1",
      title: "Old stream",
      status: "active",
      sessions: [],
    },
    { detail: true }
  );
  coord._upsertSession(
    {
      key: "h-rem/pi/s1",
      host_id: "h-rem",
      id: "s1",
      stream: "h-rem/st1",
      title: "Old session",
      status: "active",
    },
    { detail: true }
  );

  // Empty title rejected without CLI call.
  const emptyRes = await coord.renameSession("h-rem/pi/s1", "   ", "h-rem/st1");
  assert.equal(emptyRes.ok, false);
  assert.equal(calls.length, 0);

  // Remote session rename routes with { on: "retriever" } and refreshes session + stream caches.
  const sessRes = await coord.renameSession("h-rem/pi/s1", "  New session  ", "h-rem/st1");
  assert.equal(sessRes.ok, true);
  assert.equal(sessRes.title, "New session");
  assert.equal(coord.isPending("rename:h-rem/pi/s1"), false);
  assert.equal(coord.sessions.get("h-rem/pi/s1").title, "New session");
  assert.equal(calls[0].on, "retriever");
  assert.deepEqual(calls[0].args, ["session", "edit", "h-rem/pi/s1", "--title", "New session"]);

  // Remote stream rename routes with { on: "retriever" } and updates cached stream title.
  const stRes = await coord.renameStream("h-rem/st1", "Renamed stream");
  assert.equal(stRes.ok, true);
  assert.equal(stRes.title, "Renamed stream");
  assert.equal(coord.isPending("rename:h-rem/st1"), false);
  assert.equal(coord.streams.get("h-rem/st1").title, "Renamed stream");

  // Offline remote refuses rename cleanly without invoking CLI.
  coord.machineLayouts.set("retriever", "unavailable");
  const prevCalls = calls.length;
  const offlineRes = await coord.renameStream("h-rem/st1", "Blocked rename");
  assert.equal(offlineRes.ok, false);
  assert.equal(calls.length, prevCalls);
});

test("buildMoveCandidates and moveSessionToStream filter same-host targets, update catalog and label, and refresh both Streams", async () => {
  const cands = buildMoveCandidates({
    sourceStreamKey: "h1/st1",
    hostId: "h1",
    streams: [
      { key: "h1/st1", host_id: "h1", title: "Source", status: "active", last_activity_ms: 100 },
      { key: "h1/st-done", host_id: "h1", title: "Archived", status: "done", last_activity_ms: 90 },
      { key: "h1/st-open", host_id: "h1", title: "Open Work", status: "active", last_activity_ms: 50 },
      { key: "h1/st-idle", host_id: "h1", title: "Idle Work", status: "active", last_activity_ms: 80 },
      { key: "h2/st-other", host_id: "h2", title: "Other Host", status: "active", last_activity_ms: 200 },
    ],
    openCounts: new Map([["h1/st-open", 2]]),
  });
  // Excludes source and other-host Streams; orders open active > idle active > archived.
  assert.deepEqual(
    cands.map((c) => c.stream.key),
    ["h1/st-open", "h1/st-idle", "h1/st-done"]
  );
  assert.equal(cands[0].openCount, 2);
  assert.equal(cands[2].isArchived, true);

  const terminalList = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: "h1/pi/s1", [LABEL_STREAM]: "h1/st1" } },
  ];
  const panes = [{ pane: "p1", terminal: "t1", tab: "tb1", program: { key: "pi", agent: true } }];
  const agents = [{ address: "t1", app: "pi", program: { key: "pi", agent: true } }];

  const execCalls = [];
  let failLabel = false;
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      execCalls.push({ bin, args, on: opts?.on ?? null });
      if (bin === "hc" && args[0] === "label" && failLabel) {
        return { code: 1, stdout: "", stderr: "hc unavailable" };
      }
      if (args[0] === "session" && args[1] === "show") {
        return {
          code: 0,
          stdout: JSON.stringify(makeSessionJson({ host: "h1", id: "s1", stream_id: "st-open" })),
          stderr: "",
        };
      }
      if (args[0] === "stream" && args[1] === "show") {
        const id = args[2].split("/")[1];
        return {
          code: 0,
          stdout: JSON.stringify(makeStreamJson({ host: "h1", id, sessions: [] })),
          stderr: "",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });
  coord.configLoaded = true;
  coord.recordHostMachine("h1", null);

  // Cross-host move rejected cleanly.
  const crossHost = await coord.moveSessionToStream({
    sessionKey: "h1/pi/s1",
    sourceStreamKey: "h1/st1",
    targetStreamKey: "h2/st9",
  });
  assert.equal(crossHost.ok, false);
  assert.equal(execCalls.length, 0);

  // Live session move updates catalog, relabels terminal, and refreshes both source and target streams.
  const moved = await coord.moveSessionToStream({
    sessionKey: "h1/pi/s1",
    sourceStreamKey: "h1/st1",
    targetStreamKey: "h1/st-open",
    terminalList,
    panes,
    agents,
  });
  assert.equal(moved.ok, true);
  assert.equal(coord.actionError, null);
  assert.equal(coord.isPending("move:h1/pi/s1"), false);
  assert.deepEqual(execCalls[0].args, ["session", "edit", "h1/pi/s1", "--stream", "h1/st-open"]);
  assert.deepEqual(execCalls[1].args, ["label", "t1", "streams.stream=h1/st-open"]);
  assert.equal(coord.sessions.get("h1/pi/s1")?.stream, "h1/st-open");
  assert.equal(coord.streams.has("h1/st1"), true);
  assert.equal(coord.streams.has("h1/st-open"), true);

  // Failed hc label surfaces a warning while still completing the catalog move.
  failLabel = true;
  const warned = await coord.moveSessionToStream({
    sessionKey: "h1/pi/s1",
    sourceStreamKey: "h1/st1",
    targetStreamKey: "h1/st-idle",
    terminalList,
    panes,
    agents,
  });
  assert.equal(warned.ok, true);
  assert.equal(coord.actionError?.level, "warning");
  assert.match(coord.actionError?.title ?? "", /label unchanged/i);
});

test("refreshAfterMutation advances readGeneration so stale observations cannot revert fresh edits, and pending guards reject duplicates", async () => {
  let releaseOldObserve;
  const oldObserveGate = new Promise((r) => {
    releaseOldObserve = r;
  });
  let notifyOldShowStarted;
  const oldShowStarted = new Promise((r) => {
    notifyOldShowStarted = r;
  });
  let currentTitle = "Old Title";
  let showCount = 0;

  let releaseSecondOpen;
  const openGate = new Promise((r) => {
    releaseSecondOpen = r;
  });
  let openListCalls = 0;

  const coord = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "stream" && args[1] === "show") {
        showCount += 1;
        if (showCount === 1) {
          notifyOldShowStarted();
          await oldObserveGate;
          return { code: 0, stdout: JSON.stringify(makeStreamJson({ host: "h1", id: "st1", title: "Old Title", sessions: [] })), stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify(makeStreamJson({ host: "h1", id: "st1", title: currentTitle, sessions: [] })), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "edit") {
        currentTitle = args[args.indexOf("--title") + 1];
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (args[0] === "session" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(makeSessionJson({ host: "h1", id: "s1", stream_id: "st1", title: "Sess" })), stderr: "" };
      }
      if (args[0] === "session" && args[1] === "list" && args.includes("--stream")) {
        openListCalls += 1;
        await openGate;
        return { code: 0, stdout: JSON.stringify({ items: [] }), stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });
  coord.configLoaded = true;
  coord.recordHostMachine("h1", null);

  // Start a slow observe reading Old Title.
  const slowObs = coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tb1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [{ address: "t1", state: "live", labels: { [LABEL_SESSION]: "h1/pi/s1", [LABEL_STREAM]: "h1/st1" } }],
    panes: [{ pane: "p1", terminal: "t1", space: "sp1", tab: "tb1", program: { agent: "pi" } }],
    agents: [{ address: "t1", agent: "pi" }],
    force: true,
  });
  await oldShowStarted;

  // While slowObs is blocked on pre-edit stream show, rename stream to "New Title".
  const renameRes = await coord.renameStream("h1/st1", "New Title");
  assert.equal(renameRes.ok, true);
  assert.equal(coord.streams.get("h1/st1").title, "New Title");

  // Release stale observation: it must NOT revert the title back to "Old Title"!
  releaseOldObserve();
  await slowObs;
  assert.equal(coord.streams.get("h1/st1").title, "New Title");

  // Duplicate concurrent openWork on same selected session is rejected cleanly.
  const open1 = coord.openWork({
    stream: "h1/st1",
    sessions: { kind: "selected", session_ids: ["h1/pi/s1"] },
  });
  const open2 = await coord.openWork({
    stream: "h1/st1",
    sessions: { kind: "selected", session_ids: ["h1/pi/s1"] },
  });
  assert.equal(open2.ok, false);
  assert.equal(open2.duplicate, true);
  assert.equal(coord.isPending("resume:h1/pi/s1"), true);
  releaseSecondOpen();
  await open1;
  assert.equal(coord.isPending("resume:h1/pi/s1"), false);
  assert.equal(openListCalls, 1);
});

test("post-mutation refresh preserves lastCompletedAt and clears superseded inFlightKey", async () => {
  let releaseSlowShow;
  const slowShowGate = new Promise((r) => {
    releaseSlowShow = r;
  });
  let notifySlowShowStarted;
  const slowShowStarted = new Promise((r) => {
    notifySlowShowStarted = r;
  });
  let streamShowCalls = 0;

  const s1 = makeSessionJson({ host: "h1", id: "s1", stream_id: "st1", title: "Alpha", status: "active" });
  const st1 = makeStreamJson({ host: "h1", id: "st1", title: "Work", status: "active", sessions: [s1] });
  let currentStatus = "active";

  const coord = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "config") {
        return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      }
      if (args[0] === "session" && args[1] === "show") {
        return {
          code: 0,
          stdout: JSON.stringify({ ...s1, status: currentStatus }),
          stderr: "",
        };
      }
      if (args[0] === "stream" && args[1] === "show") {
        streamShowCalls += 1;
        if (streamShowCalls === 2) {
          notifySlowShowStarted();
          await slowShowGate;
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            ...st1,
            status: currentStatus,
            sessions: [{ ...s1, status: currentStatus }],
          }),
          stderr: "",
        };
      }
      if (args[0] === "session" && args[1] === "edit") {
        currentStatus = args[args.indexOf("--status") + 1];
        return { code: 0, stdout: "{}", stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ items: [st1], unreadable: [] }), stderr: "" };
    },
  });

  const snap = {
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [{ address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } }],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } }],
    agents: [{ address: "t1", app: "pi", program: { key: "pi", agent: true } }],
  };

  assert.equal(coord.lastCompletedAt, 0);
  await coord.observe(snap);
  assert.ok(coord.lastCompletedAt > 0);
  assert.equal(coord.inFlightKey, null);

  // Start a slow background refresh, then trigger a mutation while it is in flight.
  const slowRefresh = coord.observe({ ...snap, force: true });
  await slowShowStarted;
  assert.notEqual(coord.inFlightKey, null);

  const editRes = await coord.setSessionStatus(s1.key, "waiting", st1.key);
  assert.equal(editRes.ok, true);
  // refreshAfterMutation cleared inFlightKey so the sidebar is never stuck on Loading Streams…,
  // and lastCompletedAt remains > 0 even though lastCompletedKey was invalidated.
  assert.equal(coord.inFlightKey, null);
  assert.equal(coord.lastCompletedKey, null);
  assert.ok(coord.lastCompletedAt > 0);

  // Releasing the superseded refresh must leave inFlightKey null and keep the updated status.
  releaseSlowShow();
  await slowRefresh;
  assert.equal(coord.inFlightKey, null);
  assert.equal(coord.sessions.get(s1.key)?.status, "waiting");
});

test("unvisited tab and uncached enrolled tab resolve Session synchronously without view flip", async () => {
  const s1 = makeSessionJson({ host: "h1", id: "s1", stream_id: "st1", title: "Tab One" });
  const s2 = makeSessionJson({ host: "h1", id: "s2", stream_id: "st2", title: "Tab Two" });
  const st1 = makeStreamJson({ host: "h1", id: "st1", title: "Stream One", sessions: [s1] });
  const st2 = makeStreamJson({ host: "h1", id: "st2", title: "Stream Two", sessions: [s2] });

  const runner = createFakeRunner({
    sessions: { [s1.key]: s1, [s2.key]: s2 },
    streams: { [st1.key]: st1, [st2.key]: st2 },
    streamList: [st1, st2],
  });
  const coord = new StreamsCoordinator({ exec: runner.exec });

  const terminalList = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } },
    { address: "t2", state: "live", labels: { [LABEL_SESSION]: s2.key, [LABEL_STREAM]: st2.key } },
  ];
  const panes = [
    { pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } },
    { pane: "p2", tab: "tab2", terminal: "t2", program: { key: "pi", agent: true } },
  ];
  const agents = [
    { address: "t1", app: "pi", program: { key: "pi", agent: true } },
    { address: "t2", app: "pi", program: { key: "pi", agent: true } },
  ];

  // Even BEFORE any CLI call (empty sessions/streams maps), an enrolled tab resolves to Session
  // synchronously from Herdr labels (never flipping to Stream or All!).
  const coldLive = indexLive(
    { activeSpace: { id: "sp1", machine: null }, activeTabId: "tab1", visibleTerminals: ["t1"], focusedTerminal: "t1", terminalList, panes, agents },
    { sessions: coord.sessions }
  );
  const coldView = resolveSidebarView({
    preferredView: "session",
    sessions: coord.sessions,
    streams: coord.streams,
    live: coldLive,
  });
  assert.equal(coldView.view, "session");
  assert.equal(coldView.isEnrolled, true);
  assert.equal(coldView.sessionKey, s1.key);
  assert.equal(coldView.session, null);

  // Observe tab1 only — off-tab refresh populates sessions for t2.
  await coord.observe({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList,
    panes,
    agents,
  });
  assert.equal(coord.sessions.get(s2.key)?.key, s2.key);

  // Immediately upon switching to tab2, resolveSidebarView renders Session directly from normalized store.
  const v = resolveSidebarView({
    preferredView: "session",
    sessions: coord.sessions,
    streams: coord.streams,
    live: indexLive(
      { activeSpace: { id: "sp1", machine: null }, activeTabId: "tab2", visibleTerminals: ["t2"], focusedTerminal: "t2", terminalList, panes, agents },
      { sessions: coord.sessions }
    ),
  });
  assert.equal(v.view, "session");
  assert.equal(v.isEnrolled, true);
  assert.equal(v.session.key, s2.key);
  // streamTitle resolves from normalized streams map before stream show completes.
  assert.equal(coord.streamTitle(st2.key), "Stream Two");

  // Moving the active tab's session updates sessions and streams so Session view stays synced.
  const moveRes = await coord.moveSessionToStream({
    sessionKey: s1.key,
    sourceStreamKey: st1.key,
    targetStreamKey: st2.key,
    terminalList,
    panes,
    agents,
  });
  assert.equal(moveRes.ok, true);
  s1.stream_id = "st2";
  await coord.refreshAfterMutation({ sessionKey: s1.key, streamKey: st2.key });
  const afterMove = resolveSidebarView({
    preferredView: "session",
    sessions: coord.sessions,
    streams: coord.streams,
    live: indexLive(
      { activeSpace: { id: "sp1", machine: null }, activeTabId: "tab1", visibleTerminals: ["t1"], focusedTerminal: "t1", terminalList, panes, agents },
      { sessions: coord.sessions }
    ),
  });
  assert.equal(afterMove.view, "session");
  assert.equal(afterMove.stream?.key, st2.key);
});

test("invalid session show JSON preserves cached enrollment instead of flipping tab to unenrolled", async () => {
  const s1 = makeSessionJson({ host: "h1", id: "s1", stream_id: "st1", title: "Live Session" });
  const st1 = makeStreamJson({ host: "h1", id: "st1", title: "Live Stream", sessions: [s1] });
  let corruptNextShow = false;

  const coord = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "config") {
        return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      }
      if (args[0] === "session" && args[1] === "show") {
        if (corruptNextShow) {
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify(s1), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(st1), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ items: [st1], unreadable: [] }), stderr: "" };
    },
  });

  const snap = {
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [{ address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } }],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } }],
    agents: [{ address: "t1", app: "pi", program: { key: "pi", agent: true } }],
  };

  await coord.observe(snap);
  assert.equal(coord.sessions.get(s1.key)?.stream, st1.key);

  corruptNextShow = true;
  await coord.observe({ ...snap, force: true });
  assert.match(coord.readError ?? "", /invalid session show JSON/);
  assert.equal(coord.sessions.get(s1.key)?.key, s1.key);
});

test("transient hostStreams failure preserves cached items and hostStreamsEmptyMessage handles unloaded state", async () => {
  assert.equal(
    hostStreamsEmptyMessage({ error: null, streams: [], shown: [], unreadable: [], loaded: false }),
    "Loading Streams…"
  );

  const st1 = makeStreamJson({ host: "h1", id: "st1", title: "Cached Stream" });
  let failList = false;
  const coord = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "stream" && args[1] === "list") {
        if (failList) {
          return { code: 1, stdout: "", stderr: "temporary timeout" };
        }
        return { code: 0, stdout: JSON.stringify({ items: [st1], unreadable: [] }), stderr: "" };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });

  await coord.ensureHostStreams(true);
  assert.equal(coord.getStreamList().items.length, 1);
  assert.equal(coord.getStreamList().error, null);

  failList = true;
  await coord.ensureHostStreams(true);
  const listAfterFail = coord.getStreamList();
  assert.equal(listAfterFail.items.length, 1);
  assert.equal(listAfterFail.items[0].key, st1.key);
  assert.match(listAfterFail.error ?? "", /temporary timeout/);
  assert.equal(
    hostStreamsEmptyMessage({
      error: listAfterFail.error,
      streams: listAfterFail.items,
      shown: listAfterFail.items,
      unreadable: [],
      loaded: listAfterFail.loaded,
    }),
    null
  );
});

test("remote machine reconnect preserves cached remote sessions, syncContext clears previews synchronously, and summary upserts preserve detail", async () => {
  const sRem = makeSessionJson({
    host: "h-rem",
    id: "s1",
    stream_id: "st1",
    title: "Remote Work",
    recap: "Detailed recap",
  });
  const stRem = makeStreamJson({
    host: "h-rem",
    id: "st1",
    title: "Remote Stream",
    goal: "Full goal",
    sessions: [sRem],
  });
  const runner = createFakeRunner({
    sessions: { [sRem.key]: sRem },
    streams: { [stRem.key]: stRem },
    streamList: [stRem],
  });

  const prefChanges = [];
  const coord = new StreamsCoordinator({
    exec: runner.exec,
    initialPreferredView: "stream",
    initialHostScope: "all",
    onPreferenceChange: (k, v) => prefChanges.push([k, v]),
  });
  assert.equal(coord.preferredView, "stream");
  assert.equal(coord.hostScope, "all");

  await coord.setView("all");
  await coord.setView("all");
  await coord.setHostScope("local");
  assert.deepEqual(prefChanges, [
    ["preferredView", "all"],
    ["hostScope", "local"],
  ]);

  await coord.observe({
    activeSpace: { id: "retriever/sp1", machine: "retriever" },
    activeTabId: "retriever/tab1",
    visibleTerminals: ["retriever/t1"],
    focusedTerminal: "retriever/t1",
    terminalList: [
      {
        address: "retriever/t1",
        machine: "retriever",
        state: "live",
        labels: { [LABEL_SESSION]: sRem.key, [LABEL_STREAM]: stRem.key },
      },
    ],
    panes: [{ pane: "retriever/p1", tab: "retriever/tab1", terminal: "retriever/t1", program: { key: "pi", agent: true } }],
    agents: [{ address: "retriever/t1", app: "pi", program: { key: "pi", agent: true } }],
    machineList: [
      { name: null, layout: "ready" },
      { name: "retriever", layout: "ready" },
    ],
  });
  assert.equal(coord.sessions.get(sRem.key)?.detail, true);
  assert.equal(coord.streams.get(stRem.key)?.detail, true);

  // Normalized summary upserts (as returned by `session list --fields key,stream_id,title,status,recap,next`)
  // must preserve omitted detail fields (`recap`, `directory`, `updated_at_ms`, `goal`, `sessions`)
  // while honoring explicit `next: null` clears.
  const listSummary = normalizeSession({
    key: sRem.key,
    stream_id: "st1",
    title: "Updated Title",
    status: "waiting",
    next: "Waiting on CI",
  });
  coord._upsertSession(listSummary, { detail: false });
  assert.equal(coord.sessions.get(sRem.key)?.title, "Updated Title");
  assert.equal(coord.sessions.get(sRem.key)?.next, "Waiting on CI");
  assert.equal(coord.sessions.get(sRem.key)?.next_short, "Waiting on CI");
  assert.equal(coord.sessions.get(sRem.key)?.recap, "Detailed recap");
  assert.equal(coord.sessions.get(sRem.key)?.updated_at_ms, sRem.updated_at_ms);
  assert.deepEqual(coord.sessions.get(sRem.key)?.directory, sRem.directory);
  assert.equal(coord.sessions.get(sRem.key)?.detail, true);
  // Explicit `next: null` from a summary clears stale `next` / `next_short` while keeping `recap`,
  // even after shallow copying `{ ...summary }` (no non-enumerable Symbol dependency).
  const clearedSummary = {
    ...normalizeSession({
      key: sRem.key,
      stream_id: "st1",
      title: "Updated Title",
      status: "done",
      next: null,
    }),
  };
  coord._upsertSession(clearedSummary, { detail: false });
  assert.equal(coord.sessions.get(sRem.key)?.next, null);
  assert.equal(coord.sessions.get(sRem.key)?.next_short, null);
  assert.equal(coord.sessions.get(sRem.key)?.recap, "Detailed recap");
  // Summary-to-summary upsert also preserves cached fields omitted by a partial projection.
  const sumKey = "h2/pi/s-sum-only";
  coord._upsertSession(
    normalizeSession({
      key: sumKey,
      stream_id: "st1",
      title: "Summary Only",
      status: "active",
      recap: { text: "Cached recap", short: "Cached" },
      next: { text: "Initial next", short: "Init" },
    }),
    { detail: false }
  );
  coord._upsertSession(
    normalizeSession({
      key: sumKey,
      stream_id: "st1",
      title: "Summary Only",
      status: "waiting",
      next: { text: "Updated next", short: "Next" },
    }),
    { detail: false }
  );
  assert.equal(coord.sessions.get(sumKey)?.recap, "Cached recap");
  assert.equal(coord.sessions.get(sumKey)?.recap_short, "Cached");
  assert.equal(coord.sessions.get(sumKey)?.next, "Updated next");
  assert.equal(coord.sessions.get(sumKey)?.next_short, "Next");
  assert.equal(coord.sessions.get(sumKey)?.detail, false);
  coord.sessions.delete(sumKey);
  // Restore waiting status for downstream assertions.
  coord._upsertSession(listSummary, { detail: false });
  // sessionRowSubtitle prefers next_short, falling back to recap_short.
  assert.equal(sessionRowSubtitle({ next_short: "Review PR", recap_short: "CLI parser" }), "Review PR");
  assert.equal(sessionRowSubtitle({ next_short: null, recap_short: "CLI parser" }), "CLI parser");
  assert.equal(sessionRowSubtitle({ next_short: null, recap_short: null }), "");
  // getStreamSessions resolves live status/title directly from `sessions`.
  assert.equal(coord.getStreamSessions(stRem.key)[0]?.status, "waiting");
  assert.equal(coord.getStreamSessions(stRem.key)[0]?.title, "Updated Title");

  const streamSummary = normalizeStream({
    key: stRem.key,
    title: "Updated Stream",
    status: "waiting",
    active_sessions: 1,
    total_sessions: 1,
    last_activity_ms: 0,
  });
  coord._upsertStream(streamSummary, { detail: false });
  assert.equal(coord.streams.get(stRem.key)?.title, "Updated Stream");
  assert.equal(coord.streams.get(stRem.key)?.goal, "Full goal");
  assert.equal(coord.streams.get(stRem.key)?.sessions.length, 1);

  // syncContext preserves previews on same Space/Tab, and clears them on Space/Tab change.
  coord.previewStreamKey = "h-rem/other";
  coord.previewSessionKey = "h-rem/pi/other";
  const sameLive = indexLive(
    { activeSpace: { id: "retriever/sp1", machine: "retriever" }, activeTabId: "retriever/tab1", visibleTerminals: [] },
    { sessions: coord.sessions }
  );
  coord.syncContext(sameLive);
  assert.equal(coord.previewStreamKey, "h-rem/other");
  assert.equal(coord.previewSessionKey, "h-rem/pi/other");

  const nextLive = indexLive(
    { activeSpace: { id: "sp-local", machine: null }, activeTabId: "local-tab", visibleTerminals: [] },
    { sessions: coord.sessions }
  );
  coord.syncContext(nextLive);
  assert.equal(coord.previewStreamKey, null);
  assert.equal(coord.previewSessionKey, null);
  assert.equal(coord.activeMachine, null);

  // Temporarily disconnecting retriever keeps cached remote sessions intact.
  await coord.observe({
    activeSpace: { id: "sp-local", machine: null },
    activeTabId: "local-tab",
    visibleTerminals: [],
    focusedTerminal: null,
    terminalList: [],
    panes: [],
    agents: [],
    machineList: [
      { name: null, layout: "ready" },
      { name: "retriever", layout: "loading" },
    ],
  });
  assert.equal(coord.sessions.get(sRem.key)?.key, sRem.key);
});

test("Stage 1 edge cases: session survives stream show failure, force clears stale keys, in-flight list refetches on mutation, offline active remote sets list error", async () => {
  // 1. Successful session show followed by failed stream show preserves Session detail.
  const s1 = makeSessionJson({ host: "h1", id: "s1", stream_id: "st1", title: "Saved Sess" });
  let failStreamShow = true;
  let sessionNotFound = false;
  const coord1 = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "config") return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      if (args[0] === "session" && args[1] === "show") {
        if (sessionNotFound) {
          return {
            code: 1,
            stdout: "",
            stderr: JSON.stringify({ error: { kind: "not-found", message: "missing" } }),
          };
        }
        return { code: 0, stdout: JSON.stringify(s1), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show" && failStreamShow) {
        return { code: 1, stdout: "", stderr: "stream unreadable" };
      }
      return { code: 0, stdout: JSON.stringify({ items: [], unreadable: [] }), stderr: "" };
    },
  });
  const snap1 = {
    activeSpace: { id: "sp1", machine: null },
    activeTabId: "tab1",
    visibleTerminals: ["t1"],
    focusedTerminal: "t1",
    terminalList: [{ address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: "h1/st1" } }],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } }],
    agents: [{ address: "t1", app: "pi", program: { key: "pi", agent: true } }],
  };
  await coord1.observe(snap1);
  assert.equal(coord1.sessions.get(s1.key)?.key, s1.key);
  assert.equal(coord1.sessions.get(s1.key)?.detail, true);
  assert.match(coord1.readError ?? "", /stream unreadable/);

  // 2. Stale key marked by session show not-found recovers on force refresh.
  sessionNotFound = true;
  coord1.sessions.clear();
  await coord1.observe({ ...snap1, force: true });
  assert.equal(coord1.staleSessionKeys.has(s1.key), true);
  sessionNotFound = false;
  failStreamShow = false;
  await coord1.observe({ ...snap1, force: true });
  assert.equal(coord1.staleSessionKeys.has(s1.key), false);
  assert.equal(coord1.sessions.get(s1.key)?.key, s1.key);

  // 3. Label-only enrolled tab (uncached session, streams.stream label present) resolves Stream access.
  const coldLive = indexLive(snap1, { sessions: new Map() });
  const coldStreamView = resolveSidebarView({
    preferredView: "stream",
    sessions: new Map(),
    streams: new Map(),
    live: coldLive,
  });
  assert.equal(coldStreamView.view, "stream");
  assert.equal(coldStreamView.currentStreamKey, "h1/st1");
  assert.equal(coldStreamView.streamKey, "h1/st1");

  // 4. Mutation while setView("all") list fetch is in flight refetches so loaded does not deadlock.
  let releaseFirstList;
  const firstListGate = new Promise((r) => {
    releaseFirstList = r;
  });
  let listCalls = 0;
  const st2 = makeStreamJson({ host: "h1", id: "st2", title: "Ready Stream" });
  const coord2 = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "stream" && args[1] === "list") {
        listCalls += 1;
        if (listCalls === 1) return firstListGate;
        return { code: 0, stdout: JSON.stringify({ items: [st2], unreadable: [] }), stderr: "" };
      }
      if (args[0] === "session" && args[1] === "edit") return { code: 0, stdout: "{}", stderr: "" };
      return { code: 0, stdout: JSON.stringify(st2), stderr: "" };
    },
  });
  coord2.recordHostMachine("h1", null);
  const firstFetch = coord2.setView("all");
  await coord2.setSessionStatus("h1/pi/s1", "waiting", st2.key);
  releaseFirstList({ code: 0, stdout: JSON.stringify({ items: [], unreadable: [] }), stderr: "" });
  await firstFetch;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(listCalls, 2);
  assert.equal(coord2.getStreamList().loaded, true);
  assert.equal(coord2.getStreamList().items[0]?.key, st2.key);

  // 5. Offline active remote sets bucket error instead of leaving loaded:false, error:null forever.
  const coord3 = new StreamsCoordinator({
    exec: async () => ({ code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" }),
  });
  await coord3.observe({
    activeSpace: { id: "offline/sp1", machine: "offline" },
    activeTabId: "offline/tab1",
    visibleTerminals: [],
    terminalList: [],
    panes: [],
    agents: [],
    machineList: [
      { name: null, layout: "ready" },
      { name: "offline", layout: "unavailable" },
    ],
  });
  assert.match(coord3.getStreamList("offline", "local").error ?? "", /offline is unavailable/);

  // 6. contextSynced: true prevents a late observe() with a stale Space/Tab from clobbering a new preview.
  coord3.previewStreamKey = "h1/preview";
  coord3.lastSpaceTabKey = "sp-new:tab-new";
  await coord3.observe({
    activeSpace: { id: "sp-old", machine: null },
    activeTabId: "tab-old",
    visibleTerminals: [],
    terminalList: [],
    panes: [],
    agents: [],
    contextSynced: true,
  });
  assert.equal(coord3.previewStreamKey, "h1/preview");
});

test("Stage 2: scoped fetchers skip unchanged scopes, role-scoped notify wakes frames only on frame changes, and sessionForFramePane resolves O(1)", async () => {
  const s1 = makeSessionJson({ host: "h1", id: "s1", stream_id: "st1", title: "Active Sess", status: "active" });
  const s2 = makeSessionJson({ host: "h1", id: "s2", stream_id: "st2", title: "Off-tab Sess", status: "active" });
  const st1 = makeStreamJson({ host: "h1", id: "st1", title: "Stream One", sessions: [s1] });
  const st2 = makeStreamJson({ host: "h1", id: "st2", title: "Stream Two", sessions: [s2] });

  const execLog = [];
  const notifyScopes = [];
  const coord = new StreamsCoordinator({
    notify: (scope) => notifyScopes.push(scope),
    exec: async (_bin, args) => {
      execLog.push(args.slice(0, 3).join(" "));
      if (args[0] === "config") return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      if (args[0] === "session" && args[1] === "show") {
        const key = args[2];
        const sess = key === s1.key ? s1 : s2;
        return { code: 0, stdout: JSON.stringify(sess), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show") {
        const key = args[2];
        const st = key === st1.key ? st1 : st2;
        return { code: 0, stdout: JSON.stringify(st), stderr: "" };
      }
      if (args[0] === "session" && args[1] === "list") {
        return {
          code: 0,
          stdout: JSON.stringify({
            items: [{ key: s2.key, stream_id: "st2", title: s2.title, status: s2.status, recap: s2.recap, next: s2.next }],
          }),
          stderr: "",
        };
      }
      if (args[0] === "stream" && args[1] === "list") {
        return { code: 0, stdout: JSON.stringify({ items: [st1, st2], unreadable: [] }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  const makeSnap = ({ activeTab = "tab1", t1Saved = "1", t2Saved = "1" } = {}) => ({
    activeSpace: { id: "sp1", machine: null },
    activeTabId: activeTab,
    visibleTerminals: activeTab === "tab1" ? ["t1"] : activeTab === "tab2" ? ["t2"] : [],
    focusedTerminal: activeTab === "tab1" ? "t1" : activeTab === "tab2" ? "t2" : null,
    terminalList: [
      { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key, [LABEL_SAVED]: t1Saved } },
      { address: "t2", state: "live", labels: { [LABEL_SESSION]: s2.key, [LABEL_STREAM]: st2.key, [LABEL_SAVED]: t2Saved } },
    ],
    panes: [
      { pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } },
      { pane: "p2", tab: "tab2", terminal: "t2", program: { key: "pi", agent: true } },
    ],
    agents: [
      { address: "t1", app: "pi", program: { key: "pi", agent: true } },
      { address: "t2", app: "pi", program: { key: "pi", agent: true } },
    ],
  });

  // Initial load: populates both active (t1) and off-tab (t2) -> wakes "all" because frame sig changed.
  const snap1 = makeSnap({ activeTab: "tab1", t1Saved: "1", t2Saved: "1" });
  const peek1 = coord.peekObservationKey(snap1);
  assert.equal(typeof peek1, "string");
  await coord.observe(snap1);
  assert.equal(notifyScopes.includes("all"), true);

  // Off-tab save on t2 while active tab t1 is unchanged:
  // `_syncActiveTarget` MUST SKIP `session show` / `stream show` for t1; ONLY `session list` runs for t2!
  execLog.length = 0;
  notifyScopes.length = 0;
  s2.status = "waiting";
  await coord.observe(makeSnap({ activeTab: "tab1", t1Saved: "1", t2Saved: "2" }));
  assert.equal(execLog.some((c) => c.startsWith("session show")), false);
  assert.equal(execLog.some((c) => c.startsWith("stream show")), false);
  assert.equal(execLog.some((c) => c.startsWith("session list")), true);
  assert.equal(coord.sessions.get(s2.key)?.status, "waiting");
  // Frame sig changed (t2 status active -> waiting) -> wakes "all".
  assert.deepEqual(notifyScopes, ["all"]);

  // Sidebar-only UI actions MUST wake ONLY "sidebar", never "all".
  notifyScopes.length = 0;
  coord.reportActionError("Oops", "minor error");
  coord.clearActionError();
  assert.deepEqual(notifyScopes, ["sidebar", "sidebar"]);

  // Switching to unenrolled tab3 loads list once; switching to unenrolled tab4 reuses loaded list (0 stream list calls!).
  execLog.length = 0;
  await coord.observe(makeSnap({ activeTab: "tab3", t1Saved: "1", t2Saved: "2" }));
  execLog.length = 0;
  await coord.observe(makeSnap({ activeTab: "tab4", t1Saved: "1", t2Saved: "2" }));
  assert.equal(execLog.some((c) => c.startsWith("stream list")), false);

  // sessionForFramePane resolves enrolled Pi panes directly (including content.terminal) and ignores non-Pi shells.
  const resolved = sessionForFramePane({
    pane: { pane: "p1", tab: "tab1", content: { terminal: "t1" }, program: { key: "pi", agent: true } },
    terminalList: snap1.terminalList,
    agents: snap1.agents,
    staleSessionKeys: coord.staleSessionKeys,
    sessions: coord.sessions,
  });
  assert.equal(resolved?.sessionKey, s1.key);
  assert.equal(resolved?.session?.title, "Active Sess");
  assert.equal(
    sessionForFramePane({
      pane: { pane: "p-zsh", tab: "tab1", terminal: "t1", program: { key: "zsh", shell: true, agent: false } },
      terminalList: snap1.terminalList,
      agents: [],
      staleSessionKeys: coord.staleSessionKeys,
      sessions: coord.sessions,
    }),
    null
  );
});

test("Stage 2 review fixes: sibling save, non-Pi shell save, cold Space fallback, reconnect refetch, homeDir & stale frame wakeups, and tab-switch stability", async () => {
  // 1. Same-stream sibling save refreshes sibling AND active Stream instead of reverting from stale cache.
  const s1 = makeSessionJson({ host: "h1", id: "s1", stream_id: "st1", title: "Lead", status: "active" });
  const s2 = makeSessionJson({ host: "h1", id: "s2", stream_id: "st1", title: "Worker", status: "active" });
  const st1 = makeStreamJson({ host: "h1", id: "st1", title: "Shared Stream", sessions: [s1, s2] });

  const calls = [];
  const scopes = [];
  let failSessionShow = false;
  let sessionNotFound = false;
  const coord = new StreamsCoordinator({
    notify: (scope) => scopes.push(scope),
    exec: async (_bin, args, opts) => {
      calls.push({ on: opts?.on ?? null, cmd: args.slice(0, 3).join(" ") });
      if (args[0] === "config") return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      if (args[0] === "-c") return { code: 0, stdout: "/home/bits", stderr: "" };
      if (args[0] === "session" && args[1] === "show") {
        if (sessionNotFound) {
          return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "not-found", message: "gone" } }) };
        }
        if (failSessionShow) return { code: 1, stdout: "", stderr: "transient err" };
        return { code: 0, stdout: JSON.stringify(args[2] === s1.key ? s1 : s2), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify({ ...st1, sessions: sessionNotFound ? [s2] : [s1, s2] }), stderr: "" };
      }
      if (args[0] === "session" && args[1] === "list") {
        const list = sessionNotFound ? [s2] : [s1, s2];
        return {
          code: 0,
          stdout: JSON.stringify({
            items: list.map((s) => ({ key: s.key, stream_id: "st1", title: s.title, status: s.status, recap: s.recap, next: s.next })),
          }),
          stderr: "",
        };
      }
      if (args[0] === "stream" && args[1] === "list") {
        return { code: 0, stdout: JSON.stringify({ items: [st1], unreadable: [] }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  const mkSnap = ({ tab = "tab1", t1s = "1", t2s = "1", shSaved = null, streamLabel = st1.key } = {}) => ({
    activeSpace: { id: "sp1", machine: null, tabs: [{ id: "tab1" }, { id: "tab2" }, { id: "tab-unenrolled" }] },
    activeTabId: tab,
    visibleTerminals: tab === "tab1" ? ["t1"] : tab === "tab2" ? ["t2"] : [],
    focusedTerminal: tab === "tab1" ? "t1" : tab === "tab2" ? "t2" : null,
    terminalList: [
      { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, ...(streamLabel ? { [LABEL_STREAM]: streamLabel } : {}), [LABEL_SAVED]: t1s } },
      { address: "t2", state: "live", labels: { [LABEL_SESSION]: s2.key, ...(streamLabel ? { [LABEL_STREAM]: streamLabel } : {}), [LABEL_SAVED]: t2s } },
      ...(shSaved ? [{ address: "t-sh", state: "live", labels: { [LABEL_SAVED]: shSaved } }] : []),
    ],
    panes: [
      { pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } },
      { pane: "p2", tab: "tab2", terminal: "t2", program: { key: "pi", agent: true } },
    ],
    agents: [
      { address: "t1", app: "pi", program: { key: "pi", agent: true } },
      { address: "t2", app: "pi", program: { key: "pi", agent: true } },
    ],
  });

  await coord.observe(mkSnap());
  assert.equal(coord.sessions.get(s2.key)?.status, "active");

  // Sibling t2 changes status to waiting and saves: must update s2 (not revert!).
  s2.status = "waiting";
  calls.length = 0;
  await coord.observe(mkSnap({ t2s: "2" }));
  assert.equal(coord.sessions.get(s2.key)?.status, "waiting");
  assert.equal(calls.some((c) => c.cmd.startsWith("stream show")), true);

  // Switching Tab 1 -> Tab 2 -> Tab 1 without any saves runs ZERO off-tab session list calls (no ping-pong).
  calls.length = 0;
  await coord.observe(mkSnap({ tab: "tab2", t2s: "2" }));
  await coord.observe(mkSnap({ tab: "tab1", t2s: "2" }));
  assert.equal(calls.some((c) => c.cmd.startsWith("session list")), false);

  // 2. Non-Pi shell terminal `streams.saved` refreshes active target even when Pi tokens are unchanged!
  s1.title = "Edited from shell";
  calls.length = 0;
  await coord.observe(mkSnap({ t2s: "2", shSaved: "cli-99" }));
  assert.equal(calls.some((c) => c.cmd.startsWith("session show")), true);
  assert.equal(coord.sessions.get(s1.key)?.title, "Edited from shell");

  // 3. ensureHomeDir wakes "all" so remote pane headers shorten ~/ paths.
  scopes.length = 0;
  const homeDir = await coord.ensureHomeDir("retriever");
  assert.equal(homeDir, "/home/bits");
  assert.deepEqual(scopes, ["all"]);

  // 4. Marking a previously cached live session stale via `not-found` wakes "all" (frames clear pill).
  scopes.length = 0;
  sessionNotFound = true;
  await coord.observe({ ...mkSnap({ t2s: "2", shSaved: "cli-99" }), force: true });
  assert.equal(coord.staleSessionKeys.has(s1.key), true);
  assert.equal(scopes.includes("all"), true);

  // 5. Cold-boot unenrolled tab with off-tab Pi terminal lacking `streams.stream` label still fetches Space fallback Stream detail.
  sessionNotFound = false;
  const coordCold = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "config") return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      if (args[0] === "session" && args[1] === "list") {
        return { code: 0, stdout: JSON.stringify({ items: [{ key: s2.key, stream_id: "st1", title: s2.title, status: "active" }] }), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(st1), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "list") {
        return { code: 0, stdout: JSON.stringify({ items: [st1], unreadable: [] }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  await coordCold.observe(mkSnap({ tab: "tab-unenrolled", streamLabel: null }));
  assert.equal(coordCold.streams.get(st1.key)?.detail, true);

  // 6. Remote machine disconnect -> reconnect clears cached active/off-tab sigs so reconnect refetches.
  const sRem = makeSessionJson({ host: "h-rem", id: "sr1", stream_id: "str1", title: "Before" });
  const stRem = makeStreamJson({ host: "h-rem", id: "str1", title: "Remote", sessions: [sRem] });
  let remShowCalls = 0;
  const coordRem = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "config") return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      if (args[0] === "session" && args[1] === "show") {
        remShowCalls += 1;
        return { code: 0, stdout: JSON.stringify(sRem), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(stRem), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ items: [], unreadable: [] }), stderr: "" };
    },
  });
  const remSnap = (layout) => ({
    activeSpace: { id: "retriever/sp1", machine: "retriever" },
    activeTabId: "retriever/tab1",
    visibleTerminals: ["retriever/t1"],
    focusedTerminal: "retriever/t1",
    terminalList: [{ address: "retriever/t1", machine: "retriever", state: "live", labels: { [LABEL_SESSION]: sRem.key, [LABEL_STREAM]: stRem.key, [LABEL_SAVED]: "1" } }],
    panes: [{ pane: "retriever/p1", tab: "retriever/tab1", terminal: "retriever/t1", program: { key: "pi", agent: true } }],
    agents: [{ address: "retriever/t1", app: "pi", program: { key: "pi", agent: true } }],
    machineList: [
      { name: null, layout: "ready" },
      { name: "retriever", layout },
    ],
  });
  await coordRem.observe(remSnap("ready"));
  assert.equal(remShowCalls, 1);
  await coordRem.observe(remSnap("unavailable"));
  sRem.title = "After Reconnect";
  await coordRem.observe(remSnap("ready"));
  assert.equal(remShowCalls, 2);
  assert.equal(coordRem.sessions.get(sRem.key)?.title, "After Reconnect");
});

test("Unified token cache: zero CLI calls on visited tab switch, sibling detail invalidation, and stale fallback refetch", async () => {
  const s1 = makeSessionJson({ host: "h1", id: "s1", stream_id: "st1", title: "Tab 1", recap: "r1" });
  const s2 = makeSessionJson({ host: "h1", id: "s2", stream_id: "st1", title: "Tab 2", recap: "r2-old" });
  const st1 = makeStreamJson({ host: "h1", id: "st1", title: "Shared", sessions: [s1, s2] });
  const cmds = [];

  const coord = new StreamsCoordinator({
    staleFallbackMs: 1000,
    exec: async (_bin, args) => {
      cmds.push(args.slice(0, 3).join(" "));
      if (args[0] === "config") return { code: 0, stdout: JSON.stringify({ herdr: {} }), stderr: "" };
      if (args[0] === "session" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(args[2] === s1.key ? s1 : s2), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify({ ...st1, sessions: [s1, s2] }), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ items: [], unreadable: [] }), stderr: "" };
    },
  });

  const snap = ({ tab = "tab1", t1s = "1", t2s = "1", now = 100 } = {}) => ({
    activeSpace: { id: "sp1", machine: null, tabs: [{ id: "tab1" }, { id: "tab2" }] },
    activeTabId: tab,
    visibleTerminals: [tab === "tab1" ? "t1" : "t2"],
    focusedTerminal: tab === "tab1" ? "t1" : "t2",
    terminalList: [
      { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key, [LABEL_SAVED]: t1s } },
      { address: "t2", state: "live", labels: { [LABEL_SESSION]: s2.key, [LABEL_STREAM]: st1.key, [LABEL_SAVED]: t2s } },
    ],
    panes: [
      { pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } },
      { pane: "p2", tab: "tab2", terminal: "t2", program: { key: "pi", agent: true } },
    ],
    agents: [
      { address: "t1", app: "pi", program: { key: "pi", agent: true } },
      { address: "t2", app: "pi", program: { key: "pi", agent: true } },
    ],
    now,
  });

  // Visit Tab 1, then Tab 2 (only needs `session show s2`; `stream show st1` hits cache).
  await coord.observe(snap({ tab: "tab1", now: 100 }));
  cmds.length = 0;
  await coord.observe(snap({ tab: "tab2", now: 200 }));
  assert.deepEqual(cmds, [`session show ${s2.key}`]);

  // Switch Tab 2 -> Tab 1 -> Tab 2 with no saves: ZERO CLI calls!
  cmds.length = 0;
  await coord.observe(snap({ tab: "tab1", now: 300 }));
  await coord.observe(snap({ tab: "tab2", now: 400 }));
  assert.deepEqual(cmds, []);

  // While on Tab 1, sibling Tab 2 saves new status + recap:
  // `stream show st1` updates s2 summary (0 session list, 0 session show s1),
  // AND switching to Tab 2 afterwards still runs `session show s2` for fresh recap!
  await coord.observe(snap({ tab: "tab1", now: 450 }));
  s2.status = "waiting";
  s2.recap = "r2-fresh";
  cmds.length = 0;
  await coord.observe(snap({ tab: "tab1", t2s: "2", now: 500 }));
  assert.deepEqual(cmds, [`stream show ${st1.key}`]);
  assert.equal(coord.sessions.get(s2.key)?.status, "waiting");

  cmds.length = 0;
  await coord.observe(snap({ tab: "tab2", t2s: "2", now: 600 }));
  assert.deepEqual(cmds, [`session show ${s2.key}`]);
  assert.equal(coord.sessions.get(s2.key)?.recap, "r2-fresh");

  // Stale fallback timer elapses (now - 600 >= 1000): bumps global epoch and refetches!
  s2.title = "Tab 2 Refreshed";
  cmds.length = 0;
  await coord.observe(snap({ tab: "tab2", t2s: "2", now: 2000 }));
  assert.equal(cmds.includes(`session show ${s2.key}`), true);
  assert.equal(cmds.includes(`stream show ${st1.key}`), true);
  assert.equal(coord.sessions.get(s2.key)?.title, "Tab 2 Refreshed");
});

test("agy (antigravity) terminals match h1/agy sessions, reject cross-harness stale labels, and open via openStream", async () => {
  const sAgy = makeSessionJson({
    id: "agy-1",
    harness: "agy",
    stream_id: "st1",
    title: "Agy Lane",
    status: "active",
    directory: { path: "/work/agy", repository: null },
  });
  const sAgyParked = makeSessionJson({
    id: "agy-2",
    harness: "agy",
    stream_id: "st1",
    title: "Agy Parked",
    status: "parked",
    directory: { path: "/work/agy2", repository: null },
  });
  const st = makeStreamJson({
    id: "st1",
    title: "Mixed Stream",
    sessions: [
      { key: sAgy.key, harness: "agy", title: sAgy.title, status: "active" },
      { key: sAgyParked.key, harness: "agy", title: sAgyParked.title, status: "parked" },
    ],
  });

  // Bulk action recognizes active agy sessions as openable.
  const bulk = streamBulkActionState(st);
  assert.equal(bulk.canOpenActive, true);

  // runningSessionTerminals maps Herdr's "antigravity" app to agy, while rejecting stale cross-harness labels.
  const running = runningSessionTerminals({
    terminalList: [
      { address: "t-agy", state: "live", labels: { [LABEL_SESSION]: sAgy.key } },
      { address: "t-agy-stale-pi", state: "live", labels: { [LABEL_SESSION]: "h1/pi/old-pi" } },
      { address: "t-pi-stale-agy", state: "live", labels: { [LABEL_SESSION]: "h1/agy/old-agy" } },
    ],
    panes: [
      { pane: "p1", tab: "tab1", terminal: "t-agy", app: "antigravity", program: { key: "antigravity", agent: true } },
      { pane: "p2", tab: "tab1", terminal: "t-agy-stale-pi", app: "antigravity", program: { key: "antigravity", agent: true } },
      { pane: "p3", tab: "tab1", terminal: "t-pi-stale-agy", app: "pi", program: { key: "pi", agent: true } },
    ],
    agents: [
      { address: "t-agy", app: "antigravity" },
      { address: "t-agy-stale-pi", app: "antigravity" },
      { address: "t-pi-stale-agy", app: "pi" },
    ],
  });
  assert.deepEqual([...running.entries()], [["t-agy", sAgy.key]]);

  // openStream reuses running agy terminal and launches stopped parked agy session via herdr-app do.
  const appCalls = [];
  const runner = createFakeRunner({
    sessions: { [sAgy.key]: sAgy, [sAgyParked.key]: sAgyParked },
    streams: { [st.key]: st },
  });
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      if (bin === "herdr-app") {
        appCalls.push(args);
      }
      return runner.exec(bin, args, opts);
    },
  });
  const res = await coord.openWork({
    stream: st.key,
    spaces: [{ id: "sp-agy", name: st.title.text, machine: null, tabs: [{ id: "tab1" }] }],
    terminalList: [
      { address: "t-agy", state: "live", labels: { [LABEL_SESSION]: sAgy.key, [LABEL_STREAM]: st.key } },
    ],
    panes: [{ pane: "p1", tab: "tab1", terminal: "t-agy", app: "antigravity" }],
    agents: [{ address: "t-agy", app: "antigravity" }],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.reused, [{ session: sAgy.key, terminal: "t-agy", pane: "p1" }]);
  assert.equal(res.launched.length, 1);
  assert.equal(res.launched[0].session, sAgyParked.key);
  assert.equal(appCalls.length, 1);
  assert.equal(appCalls[0][1], "tab.new");
  assert.deepEqual(JSON.parse(appCalls[0][2]).argv, ["streams", "session", "resume", sAgyParked.key]);
});

test("AgentInfo.since blends live recency into open Session ordering and cue metadata", () => {
  const now = 1_700_000_600_000;
  const sOlderCatalog = normalizeSession(
    makeSessionJson({ id: "s1", title: "Older checkpoint, active agent", updated_at_ms: now - 30 * 60_000 })
  );
  const sNewerCatalog = normalizeSession(
    makeSessionJson({ id: "s2", title: "Newer checkpoint, quiet agent", updated_at_ms: now - 5 * 60_000 })
  );
  const sNoSince = normalizeSession(
    makeSessionJson({ id: "s3", title: "No agent since", updated_at_ms: now - 10 * 60_000 })
  );

  const live = indexLive(
    {
      panes: [
        { pane: "p1", tab: "tab1", terminal: "t1", program: { key: "pi", agent: true } },
        { pane: "p2", tab: "tab2", terminal: "t2", program: { key: "pi", agent: true } },
        { pane: "p3", tab: "tab3", terminal: "t3", program: { key: "pi", agent: true } },
      ],
      terminalList: [
        { id: "t1", labels: { [LABEL_SESSION]: sOlderCatalog.key, [LABEL_STREAM]: "h1/st1" } },
        { id: "t2", labels: { [LABEL_SESSION]: sNewerCatalog.key, [LABEL_STREAM]: "h1/st1" } },
        { id: "t3", labels: { [LABEL_SESSION]: sNoSince.key, [LABEL_STREAM]: "h1/st1" } },
      ],
      agents: [
        { address: "t1", status: "working", since: now - 60_000, program: { key: "pi", agent: true } },
        { address: "t2", status: "done", since: now - 15 * 60_000, program: { key: "pi", agent: true } },
        { address: "t3", status: "done", since: null, program: { key: "pi", agent: true } },
      ],
    },
    {}
  );

  // s1's live agent.since (1m ago) beats s1's catalog timestamp (30m ago) -> isLive: true.
  const a1 = sessionActivityTimestamp(sOlderCatalog, live.paneBySession.get(sOlderCatalog.key));
  assert.equal(a1.isLive, true);
  assert.equal(a1.ms, now - 60_000);
  assert.match(formatActivityTooltip(a1, now), /Live agent activity 1m ago \(catalog saved 30m ago\)/);

  // s2's agent.since (15m ago) is older than catalog timestamp (5m ago) -> isLive: false.
  const a2 = sessionActivityTimestamp(sNewerCatalog, live.paneBySession.get(sNewerCatalog.key));
  assert.equal(a2.isLive, false);
  assert.equal(a2.ms, sNewerCatalog.updated_at_ms);
  assert.equal(formatActivityTooltip(a2, now), "");

  // s3 has null since -> isLive: false, uses catalog timestamp.
  const a3 = sessionActivityTimestamp(sNoSince, live.paneBySession.get(sNoSince.key));
  assert.equal(a3.isLive, false);
  assert.equal(a3.ms, sNoSince.updated_at_ms);

  // Recent sort places s1 first (1m ago live), then s2 (5m ago catalog), then s3 (10m ago catalog).
  const groups = groupStreamSessions([sOlderCatalog, sNewerCatalog, sNoSince], {
    liveSessionKeys: live.liveSessionKeys,
    agentSinceBySession: live.agentSinceBySession,
    sort: "recent",
  });
  assert.deepEqual(
    groups.find((g) => g.id === "open")?.sessions.map((s) => s.id),
    ["s1", "s2", "s3"]
  );
});

test("openReference deduplicates open panes, refreshes native viewers in place, and prunes closed panes", async () => {
  let artifactBody = "# Version 1";
  const coord = new StreamsCoordinator({
    exec: async (_bin, args) => {
      if (args[0] === "config") {
        return {
          code: 0,
          stdout: JSON.stringify({
            naming: { tab: true },
            viewer: { mode: "native", placement: "pane-right" },
          }),
          stderr: "",
        };
      }
      if (args[0] === "artifact" && args[1] === "read") {
        return { code: 0, stdout: artifactBody, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  const livePanes = [{ pane: "p1", tab: "tab1", terminal: "t1", focused: true }];
  const runs = [];
  const run = (cmd, args) => {
    runs.push({ cmd, args });
    if (cmd === "pane.split" && args.mod === "streams") {
      livePanes.push({ pane: "p-native-1", tab: "tab1", terminal: null, mod: "streams", focused: true });
    } else if (cmd === "pane.split" && args.argv) {
      livePanes.push({ pane: "p-term-1", tab: "tab1", terminal: "t-viewer", focused: true });
    }
  };

  const artRef = { kind: "artifact", key: "h1/pi/s1/report.md", title: "report.md", filename: "report.md" };
  assert.equal(referenceKey(artRef), "artifact:h1/pi/s1/report.md");

  // 1. First click in native mode splits a new viewer pane and records a viewerToken.
  const first = await coord.openReference(artRef, {
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    getPanes: () => livePanes,
    run,
  });
  assert.equal(first.ok, true);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].cmd, "pane.split");
  const token = runs[0].args.props.viewerToken;
  assert.ok(token);

  // Simulate viewer.js mounting and registering its in-place update callback.
  const updates = [];
  coord.registerOpenViewer(token, {
    livePanes,
    update: (payload) => updates.push(payload),
  });

  // 2. Second click on same artifact re-reads fresh bytes, updates open viewer in place, and focuses pane (no split!).
  artifactBody = "# Version 2";
  const second = await coord.openReference(artRef, {
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    getPanes: () => livePanes,
    run,
  });
  assert.equal(second.ok, true);
  assert.equal(second.focused, true);
  assert.equal(second.paneId, "p-native-1");
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[1], { cmd: "pane.focus", args: { pane: "p-native-1" } });
  assert.deepEqual(updates, [{ content: "# Version 2", truncated: false }]);

  // 3. Explicit "Open in editor" uses terminal channel + `--mode editor`, opening a terminal pane instead of focusing native.
  const ed1 = await coord.openReference(artRef, {
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    mode: "editor",
    getPanes: () => livePanes,
    run,
  });
  assert.equal(ed1.ok, true);
  assert.equal(runs[2].cmd, "pane.split");
  assert.deepEqual(runs[2].args.argv, ["streams", "artifact", "view", "h1/pi/s1/report.md", "--mode", "editor"]);
  coord.syncOpenReferences(livePanes);

  // 4. Repeat "Open in editor" focuses the open terminal pane instead of spawning a second editor.
  const ed2 = await coord.openReference(artRef, {
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    mode: "editor",
    getPanes: () => livePanes,
    run,
  });
  assert.equal(ed2.ok, true);
  assert.equal(ed2.focused, true);
  assert.equal(ed2.paneId, "p-term-1");
  assert.deepEqual(runs[3], { cmd: "pane.focus", args: { pane: "p-term-1" } });

  // 5. Closing the native pane prunes the stale entry so the next click splits a fresh pane.
  livePanes.splice(
    livePanes.findIndex((p) => p.pane === "p-native-1"),
    1
  );
  coord.unregisterOpenViewer(token);
  const third = await coord.openReference(artRef, {
    activeSpaceId: "sp1",
    activeTabId: "tab1",
    targetPaneId: "p1",
    getPanes: () => livePanes,
    run,
  });
  assert.equal(third.ok, true);
  assert.equal(third.focused, undefined);
  assert.equal(runs[4].cmd, "pane.split");
});

test("Resume acceptance: double-click with silent agy boot creates one foreground named Space/Tab and focuses on repeat", async () => {
  const sAgy = makeSessionJson({
    id: "3d469f23",
    harness: "agy",
    stream_id: "st-mt",
    title: "transcribed Zoom script",
    status: "done",
    directory: { path: "/Users/alice/.dotfiles", repository: null },
  });
  const st = makeStreamJson({
    id: "st-mt",
    title: "Meeting Transcripts",
    status: "done",
    sessions: [sAgy],
  });

  const runner = createFakeRunner({
    sessions: { [sAgy.key]: sAgy },
    streams: { [st.key]: st },
  });
  const persistedBindings = [];
  const coord = new StreamsCoordinator({
    exec: runner.exec,
    onSpaceBindingsChange: (obj) => persistedBindings.push(obj),
  });
  coord.recordHostMachine("h1", null);

  const ran = [];
  // Click 1: no pre-existing Space -> space.new with Stream title, Session title, focus:true.
  const click1 = await coord.openWork(
    {
      stream: st.key,
      sessions: { kind: "selected", session_ids: [sAgy.key] },
      spaces: [],
      terminalList: [],
      panes: [],
      agents: [],
    },
    { run: (cmd, args) => ran.push({ cmd, args }) }
  );
  assert.equal(click1.ok, true);
  assert.equal(click1.launched.length, 1);
  assert.equal(click1.space, "sp-new-1");
  const appCalls1 = runner.calls.filter((c) => c.bin === "herdr-app");
  assert.equal(appCalls1.length, 1);
  assert.equal(appCalls1[0].args[1], "space.new");
  assert.deepEqual(JSON.parse(appCalls1[0].args[2]), {
    name: "Meeting Transcripts",
    tab: "transcribed Zoom script",
    folder: "/Users/alice/.dotfiles",
    argv: ["streams", "session", "resume", sAgy.key],
    machine: "",
    focus: true,
  });
  assert.deepEqual(persistedBindings.at(-1), { "sp-new-1": st.key });

  // Click 2a (immediate repeat before terminals() refreshes): focuses tracked pane, no second launch!
  const click2a = await coord.openWork(
    {
      stream: st.key,
      sessions: { kind: "selected", session_ids: [sAgy.key] },
      spaces: [],
      terminalList: [],
      panes: [],
      agents: [],
    },
    { run: (cmd, args) => ran.push({ cmd, args }) }
  );
  assert.equal(click2a.ok, true);
  assert.equal(click2a.launched.length, 0);
  assert.equal(click2a.reused.length, 1);
  assert.deepEqual(ran.at(-1), { cmd: "pane.focus", args: { pane: "p-new-1" } });

  // Click 2b (23s later, even after launchingSessions memory is cleared/reloaded, while agy still
  // has ZERO streams.session label and ZERO OSC 7501 status): argv detection still dedupes!
  coord.launchingSessions.clear();
  const click2b = await coord.openWork(
    {
      stream: st.key,
      sessions: { kind: "selected", session_ids: [sAgy.key] },
      spaces: [{ id: "sp-new-1", name: "Meeting Transcripts", machine: null, tabs: [{ id: "tb-new-1" }] }],
      terminalList: [
        {
          address: "t-new-1",
          state: "live",
          argv: ["streams", "session", "resume", sAgy.key],
          labels: {},
        },
      ],
      panes: [{ pane: "p-new-1", tab: "tb-new-1", terminal: "t-new-1" }],
      agents: [],
    },
    { run: (cmd, args) => ran.push({ cmd, args }) }
  );
  assert.equal(click2b.ok, true);
  assert.equal(click2b.launched.length, 0);
  assert.equal(click2b.reused.length, 1);
  assert.deepEqual(ran.at(-1), { cmd: "pane.focus", args: { pane: "p-new-1" } });
  assert.equal(runner.calls.filter((c) => c.bin === "herdr-app").length, 1);
});

test("Resume litmus test: two Sessions from same Stream land in the same Space (new binding, existing single-Stream, or name+dir match)", async () => {
  const s1 = makeSessionJson({
    id: "s1",
    stream_id: "st1",
    title: "First Task",
    status: "parked",
    directory: { path: "/work/repo", repository: { root: "/work/repo" } },
  });
  const s2 = makeSessionJson({
    id: "s2",
    stream_id: "st1",
    title: "Second Task",
    status: "parked",
    directory: { path: "/work/repo/sub", repository: { root: "/work/repo" } },
  });
  const st = makeStreamJson({ id: "st1", title: "Billing API", sessions: [s1, s2] });

  // Case A: No existing Space -> s1 creates sp-new-1, s2 immediately opens in sp-new-1 via tab.new (even before spaces() updates).
  {
    const runner = createFakeRunner({
      sessions: { [s1.key]: s1, [s2.key]: s2 },
      streams: { [st.key]: st },
    });
    const coord = new StreamsCoordinator({ exec: runner.exec });
    coord.recordHostMachine("h1", null);

    const r1 = await coord.openWork({
      stream: st.key,
      sessions: { kind: "selected", session_ids: [s1.key] },
    });
    const r2 = await coord.openWork({
      stream: st.key,
      sessions: { kind: "selected", session_ids: [s2.key] },
    });
    assert.equal(r1.space, "sp-new-1");
    assert.equal(r2.space, "sp-new-1");
    const appCalls = runner.calls.filter((c) => c.bin === "herdr-app");
    assert.equal(appCalls[0].args[1], "space.new");
    assert.equal(appCalls[1].args[1], "tab.new");
    assert.equal(JSON.parse(appCalls[1].args[2]).space, "sp-new-1");
  }

  // Case B: Name + directory/repo match finds an existing Space even with no live Stream labels.
  {
    const found = findTargetSpaceForStream({
      streamKey: st.key,
      streamTitle: "Billing API",
      sessionCwd: "/work/repo/sub",
      sessionRepoRoot: "/work/repo",
      targetMachine: null,
      spaces: [
        { id: "sp-other", name: "worknotes", folder: "/work/notes", machine: null, tabs: [] },
        { id: "sp-match", name: "billing api", folder: "/work/repo", machine: null, tabs: [] },
      ],
      panes: [],
      terminalList: [],
    });
    assert.equal(found, "sp-match");
  }

  // Case C: Single-Stream Space beats multi-Stream Space when both have live terminals for the Stream.
  {
    const found = findTargetSpaceForStream({
      streamKey: st.key,
      streamTitle: "Billing API",
      targetMachine: null,
      spaces: [
        { id: "sp-mixed", name: "worknotes", machine: null, tabs: [{ id: "tb-m1" }, { id: "tb-m2" }] },
        { id: "sp-dedicated", name: "Billing API", machine: null, tabs: [{ id: "tb-d1" }] },
      ],
      panes: [
        { pane: "pm1", tab: "tb-m1", terminal: "tm1", program: { key: "pi", agent: true } },
        { pane: "pm2", tab: "tb-m2", terminal: "tm2", program: { key: "pi", agent: true } },
        { pane: "pd1", tab: "tb-d1", terminal: "td1", program: { key: "pi", agent: true } },
      ],
      terminalList: [
        { address: "tm1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st.key } },
        { address: "tm2", state: "live", labels: { [LABEL_SESSION]: "h1/pi/other", [LABEL_STREAM]: "h1/st-other" } },
        { address: "td1", state: "live", labels: { [LABEL_SESSION]: s2.key, [LABEL_STREAM]: st.key } },
      ],
    });
    assert.equal(found, "sp-dedicated");
  }
});

test("Resume dedupe: bulk + single race on same key, stale shell and switched conversation do not block Resume", async () => {
  const s1 = makeSessionJson({ id: "s1", stream_id: "st1", title: "One", status: "active", directory: { path: "/w/1" } });
  const s2 = makeSessionJson({ id: "s2", stream_id: "st1", title: "Two", status: "active", directory: { path: "/w/2" } });
  const st = makeStreamJson({ id: "st1", title: "Race Stream", sessions: [s1, s2] });

  // Bulk open pauses on s1's space.new while a single resume arrives for s1 -> no duplicate!
  let releaseFirstLaunch;
  const firstLaunchGate = new Promise((r) => {
    releaseFirstLaunch = r;
  });
  let notifyFirstLaunchStarted;
  const firstLaunchStarted = new Promise((r) => {
    notifyFirstLaunchStarted = r;
  });
  let launchCount = 0;

  const baseRunner = createFakeRunner({
    sessions: { [s1.key]: s1, [s2.key]: s2 },
    streams: { [st.key]: st },
  });
  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts) => {
      if (bin === "herdr-app" && args[0] === "do") {
        launchCount += 1;
        if (launchCount === 1) {
          notifyFirstLaunchStarted();
          await firstLaunchGate;
        }
      }
      return baseRunner.exec(bin, args, opts);
    },
  });
  coord.recordHostMachine("h1", null);

  const bulkPromise = coord.openWork({ stream: st.key, sessions: { kind: "only_active" } });
  await firstLaunchStarted;
  // Single resume for s1 while bulk is launching s1 -> rejected as duplicate via shared resume:<key> pending guard!
  const singleRace = await coord.openWork({
    stream: st.key,
    sessions: { kind: "selected", session_ids: [s1.key] },
  });
  assert.equal(singleRace.ok, false);
  assert.equal(singleRace.duplicate, true);
  releaseFirstLaunch();
  const bulkRes = await bulkPromise;
  assert.equal(bulkRes.ok, true);
  assert.equal(launchCount, 2);

  // Stale shell (e.g. recovered kept zsh) must NOT block Resume.
  assert.equal(
    findActiveOrLaunchingSessionTarget({
      sessionKey: s1.key,
      terminalList: [
        {
          address: "t-shell",
          state: "live",
          argv: ["streams", "session", "resume", s1.key],
          labels: { [LABEL_SESSION]: s1.key },
          program: { key: "zsh", shell: true, agent: false },
        },
      ],
      panes: [{ pane: "p-shell", tab: "tb1", terminal: "t-shell", program: { key: "zsh", shell: true } }],
    }),
    null
  );

  // Conversation switched away (streams.session cleared or changed) must NOT block Resume.
  assert.equal(
    findActiveOrLaunchingSessionTarget({
      sessionKey: s1.key,
      terminalList: [
        {
          address: "t-switched",
          state: "live",
          argv: ["streams", "session", "resume", s1.key],
          labels: { [LABEL_SESSION]: "" },
          program: { key: "pi", shell: false, agent: true },
        },
      ],
      panes: [{ pane: "p-sw", tab: "tb1", terminal: "t-switched", program: { key: "pi", agent: true } }],
    }),
    null
  );
  assert.equal(isResumeArgvForSession(["/usr/local/bin/streams", "session", "resume", s1.key], s1.key), true);
  assert.equal(isResumeArgvForSession(["zsh"], s1.key), false);
});

test("Space & Tab naming sync obeys docs/name-ownership.md (all single-Stream Spaces, skip multi-Stream, first-pane-only tabs, respect naming flags)", async () => {
  const sQ4 = makeSessionJson({ id: "s-q4", stream_id: "st-q4", title: "Chief of Staff" });
  const sTool = makeSessionJson({ id: "s-tool", stream_id: "st-tool", title: "Rex vs herdr-app" });
  const sWide = makeSessionJson({ id: "s-wide", stream_id: "st-wide", title: "Retriever Plan" });
  const sBound = makeSessionJson({ id: "s-bound", stream_id: "st-bound", title: "Zoom script" });

  const sessions = new Map([
    [sQ4.key, normalizeSession(sQ4)],
    [sTool.key, normalizeSession(sTool)],
    [sWide.key, normalizeSession(sWide)],
    [sBound.key, normalizeSession(sBound)],
  ]);
  const streams = new Map([
    ["h1/st-q4", normalizeStream(makeStreamJson({ id: "st-q4", title: "Q4 decisions" }))],
    ["h1/st-tool", normalizeStream(makeStreamJson({ id: "st-tool", title: "Tooling" }))],
    ["h1/st-wide", normalizeStream(makeStreamJson({ id: "st-wide", title: "Spanwide: Retriever" }))],
    ["h1/st-bound", normalizeStream(makeStreamJson({ id: "st-bound", title: "Meeting Transcripts" }))],
  ]);

  const spaces = [
    {
      id: "sp-worknotes",
      name: "worknotes",
      machine: null,
      tabs: [
        { id: "tb-q4", name: "1" },
        { id: "tb-tool", name: "Rex vs herdr-app" },
      ],
    },
    {
      id: "sp-wide",
      name: "wide events",
      machine: null,
      tabs: [{ id: "tb-wide", name: "Old Split Tab" }],
    },
    {
      id: "sp-bound",
      name: ".dotfiles",
      machine: null,
      tabs: [{ id: "tb-bound", name: "1" }],
    },
  ];
  const panes = [
    { pane: "p-q4", tab: "tb-q4", terminal: "t-q4", program: { key: "pi", agent: true } },
    { pane: "p-tool", tab: "tb-tool", terminal: "t-tool", program: { key: "pi", agent: true } },
    // tb-wide has a shell as its FIRST layout pane and enrolled Pi as SECOND pane -> must NOT rename tb-wide!
    { pane: "p-wide-sh", tab: "tb-wide", terminal: "t-wide-sh", program: { key: "zsh", shell: true } },
    { pane: "p-wide-pi", tab: "tb-wide", terminal: "t-wide-pi", program: { key: "pi", agent: true } },
    { pane: "p-bound", tab: "tb-bound", terminal: "t-bound" },
  ];
  const terminalList = [
    { address: "t-q4", state: "live", labels: { [LABEL_SESSION]: sQ4.key, [LABEL_STREAM]: "h1/st-q4" } },
    { address: "t-tool", state: "live", labels: { [LABEL_SESSION]: sTool.key, [LABEL_STREAM]: "h1/st-tool" } },
    { address: "t-wide-sh", state: "live", labels: {} },
    { address: "t-wide-pi", state: "live", labels: { [LABEL_SESSION]: sWide.key, [LABEL_STREAM]: "h1/st-wide" } },
    { address: "t-bound", state: "live", labels: {} },
  ];
  const runningByTerm = runningSessionTerminals({ terminalList, panes });

  // Tab naming: renames tb-q4 (first pane is enrolled Pi); skips tb-tool (already matches) and tb-wide (first pane is shell).
  assert.deepEqual(
    resolveTabRenameTargets({ spaces, panes, runningByTerm, sessions, tabNaming: true }),
    [{ tabId: "tb-q4", currentName: "1", desiredName: "Chief of Staff" }]
  );
  assert.deepEqual(
    resolveTabRenameTargets({ spaces, panes, runningByTerm, sessions, tabNaming: false }),
    []
  );
  assert.equal(
    resolveTabRenameTarget({
      activeTab: { id: "tb-wide", name: "Old Split Tab" },
      visibleTerminals: ["t-wide-sh", "t-wide-pi"],
      runningByTerm,
      sessions,
      tabNaming: true,
    }),
    null
  );

  // Space naming: renames single-Stream sp-wide AND explicitly bound sp-bound, skips multi-Stream sp-worknotes.
  const spaceBindings = new Map([["sp-bound", "h1/st-bound"]]);
  assert.deepEqual(
    resolveSpaceRenameTargets({
      spaces,
      panes,
      terminalList,
      runningByTerm,
      sessions,
      streams,
      spaceBindings,
      workspaceNaming: true,
    }),
    [
      { spaceId: "sp-wide", currentName: "wide events", desiredName: "Spanwide: Retriever" },
      { spaceId: "sp-bound", currentName: ".dotfiles", desiredName: "Meeting Transcripts" },
    ]
  );
  assert.deepEqual(
    resolveSpaceRenameTargets({
      spaces,
      panes,
      terminalList,
      runningByTerm,
      sessions,
      streams,
      spaceBindings,
      workspaceNaming: false,
    }),
    []
  );

  // Config flags disable creation-time space/tab naming cleanly.
  const runnerNoName = createFakeRunner({
    sessions: { [sBound.key]: sBound },
    streams: { ["h1/st-bound"]: makeStreamJson({ id: "st-bound", title: "Meeting Transcripts", sessions: [sBound] }) },
    herdrConfig: { naming: { tab: false, workspace: false }, viewer: { mode: "native", placement: "pane-right" } },
  });
  const coordNoName = new StreamsCoordinator({ exec: runnerNoName.exec });
  coordNoName.recordHostMachine("h1", null);
  await coordNoName.openWork({
    stream: "h1/st-bound",
    sessions: { kind: "selected", session_ids: [sBound.key] },
  });
  assert.equal(coordNoName.tabNaming, false);
  assert.equal(coordNoName.workspaceNaming, false);
  const createPayload = JSON.parse(
    runnerNoName.calls.find((c) => c.bin === "herdr-app" && c.args[1] === "space.new").args[2]
  );
  assert.equal(Object.hasOwn(createPayload, "name"), false);
  assert.equal(Object.hasOwn(createPayload, "tab"), false);
});

test("resolveStreamSpaceMap, resolveSessionSpaceStatus, foldersDiffer, and Space-aware buildMoveCandidates", () => {
  assert.equal(foldersDiffer("/a/repo", "/a/repo"), false);
  assert.equal(foldersDiffer("/a/repo", "/a/repo/sub"), false);
  assert.equal(foldersDiffer("/a/repo/", "/a/repo"), false);
  assert.equal(foldersDiffer("/a/repo", "/a/other"), true);
  assert.equal(foldersDiffer(null, "/a/repo"), false);

  const sA1 = normalizeSession(makeSessionJson({ id: "sa1", stream_id: "stA", title: "A1", directory: { path: "/w/repo-a" } }));
  const sB1 = normalizeSession(makeSessionJson({ id: "sb1", stream_id: "stB", title: "B1", directory: { path: "/w/repo-a" } }));
  const sB2 = normalizeSession(makeSessionJson({ id: "sb2", stream_id: "stB", title: "B2", directory: { path: "/w/repo-b" } }));
  const sC1 = normalizeSession(makeSessionJson({ id: "sc1", stream_id: "stC", title: "C1", directory: { path: "/w/repo-a" } }));
  const sessions = new Map([
    [sA1.key, sA1],
    [sB1.key, sB1],
    [sB2.key, sB2],
    [sC1.key, sC1],
  ]);

  // spA holds sA1 (stA) + stranded sB1 (stB) + sC1 (stC); spB is dedicated to stB in a different folder.
  const spaces = [
    { id: "spA", name: "Stream Alpha", folder: "/w/repo-a", machine: null, tabs: [{ id: "tbA1" }, { id: "tbB1" }, { id: "tbC1" }] },
    { id: "spB", name: "wt-beta", folder: "/w/repo-b", machine: null, tabs: [{ id: "tbB2" }] },
  ];
  const panes = [
    { pane: "pA1", tab: "tbA1", terminal: "tA1", cwd: "/w/repo-a", program: { key: "pi", agent: true } },
    { pane: "pB1", tab: "tbB1", terminal: "tB1", cwd: "/w/repo-a", program: { key: "pi", agent: true } },
    { pane: "pC1", tab: "tbC1", terminal: "tC1", cwd: "/w/repo-a", program: { key: "pi", agent: true } },
    { pane: "pB2", tab: "tbB2", terminal: "tB2", cwd: "/w/repo-b", program: { key: "pi", agent: true } },
  ];
  const terminalList = [
    { address: "tA1", state: "live", labels: { [LABEL_SESSION]: sA1.key, [LABEL_STREAM]: "h1/stA" } },
    { address: "tB1", state: "live", labels: { [LABEL_SESSION]: sB1.key, [LABEL_STREAM]: "h1/stB" } },
    { address: "tC1", state: "live", labels: { [LABEL_SESSION]: sC1.key, [LABEL_STREAM]: "h1/stC" } },
    { address: "tB2", state: "live", labels: { [LABEL_SESSION]: sB2.key, [LABEL_STREAM]: "h1/stB" } },
  ];

  const { spaceByStream } = resolveStreamSpaceMap({ spaces, panes, terminalList, sessions });
  // stB prefers single-Stream spB over multi-Stream spA.
  assert.equal(spaceByStream.get("h1/stB")?.id, "spB");
  assert.equal(spaceByStream.get("h1/stB")?.name, "wt-beta");
  assert.equal(spaceByStream.get("h1/stA")?.id, "spA");
  assert.equal(spaceByStream.get("h1/stA")?.isShared, true);

  // sB1 in spA while stB lives in spB -> other-space with foldersDiffer=true.
  const b1Status = resolveSessionSpaceStatus({
    sessionKey: sB1.key,
    streamKey: "h1/stB",
    spaces,
    panes,
    terminalList,
    sessions,
  });
  assert.equal(b1Status?.kind, "other-space");
  assert.equal(b1Status?.currentSpace.id, "spA");
  assert.equal(b1Status?.targetSpace.id, "spB");
  assert.equal(b1Status?.foldersDiffer, true);

  // sB2 in spB (dedicated primary Space for stB) -> null even while sB1 is stranded in spA!
  const cleanStatus = resolveSessionSpaceStatus({
    sessionKey: sB2.key,
    streamKey: "h1/stB",
    spaces,
    panes,
    terminalList,
    sessions,
  });
  assert.equal(cleanStatus, null);

  // sC1 shares spA with stA & stB and has no other Space -> shared-space.
  const c1Status = resolveSessionSpaceStatus({
    sessionKey: sC1.key,
    streamKey: "h1/stC",
    spaces,
    panes,
    terminalList,
    sessions,
  });
  assert.equal(c1Status?.kind, "shared-space");
  assert.equal(c1Status?.otherStreamCount, 2);

  // buildMoveCandidates annotates space, isSameSpace, foldersDiffer, and matches Space name in query.
  const candidates = buildMoveCandidates({
    sourceStreamKey: "h1/stA",
    hostId: "h1",
    streams: [
      normalizeStream(makeStreamJson({ id: "stA", title: "Stream Alpha" })),
      normalizeStream(makeStreamJson({ id: "stB", title: "Stream Beta" })),
      normalizeStream(makeStreamJson({ id: "stC", title: "Stream Gamma" })),
    ],
    openCounts: new Map([["h1/stB", 2], ["h1/stC", 1]]),
    spaceByStream,
    currentSpaceId: "spA",
    sessionDirectory: "/w/repo-a",
    query: "",
  });
  const candB = candidates.find((c) => c.stream.key === "h1/stB");
  const candC = candidates.find((c) => c.stream.key === "h1/stC");
  assert.equal(candB?.space?.id, "spB");
  assert.equal(candB?.isSameSpace, false);
  assert.equal(candB?.foldersDiffer, true);
  assert.equal(candC?.space?.id, "spA");
  assert.equal(candC?.isSameSpace, true);
  assert.equal(candC?.foldersDiffer, false);

  // Query matches Space name ("wt-beta") even when Stream title doesn't contain it.
  const bySpaceQuery = buildMoveCandidates({
    sourceStreamKey: "h1/stA",
    hostId: "h1",
    streams: [
      normalizeStream(makeStreamJson({ id: "stB", title: "Stream Beta" })),
      normalizeStream(makeStreamJson({ id: "stC", title: "Stream Gamma" })),
    ],
    spaceByStream,
    query: "wt-beta",
  });
  assert.deepEqual(bySpaceQuery.map((c) => c.stream.key), ["h1/stB"]);
});

test("createStreamAndMoveSession creates Stream on owning host, moves Session, relabels live terminal, and updates lists", async () => {
  const s1 = makeSessionJson({ id: "s1", stream_id: "st1", title: "Split out work", status: "active" });
  const st1 = makeStreamJson({ id: "st1", title: "Original", sessions: [s1] });
  const createdSt = makeStreamJson({ id: "st-new", title: "Tab management", sessions: [] });

  const calls = [];
  const streamsMap = { [st1.key]: st1 };
  const sessionsMap = { [s1.key]: s1 };

  const coord = new StreamsCoordinator({
    exec: async (bin, args, opts = {}) => {
      calls.push({ bin, args, on: opts.on ?? null });
      if (bin === "streams" && args[0] === "stream" && args[1] === "create") {
        streamsMap[createdSt.key] = { ...createdSt, sessions: [] };
        return { code: 0, stdout: JSON.stringify(createdSt), stderr: "" };
      }
      if (bin === "streams" && args[0] === "session" && args[1] === "edit") {
        const targetKey = args[4];
        const moved = { ...sessionsMap[s1.key], stream: targetKey, stream_id: "st-new" };
        sessionsMap[s1.key] = moved;
        streamsMap[st1.key] = { ...st1, sessions: [], total_sessions: 0, active_sessions: 0 };
        streamsMap[targetKey] = { ...createdSt, sessions: [moved], total_sessions: 1, active_sessions: 1 };
        return { code: 0, stdout: JSON.stringify(moved), stderr: "" };
      }
      if (bin === "streams" && args[0] === "session" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(sessionsMap[args[2]]), stderr: "" };
      }
      if (bin === "streams" && args[0] === "stream" && args[1] === "show") {
        return { code: 0, stdout: JSON.stringify(streamsMap[args[2]]), stderr: "" };
      }
      if (bin === "hc" && args[0] === "label") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  });
  coord.recordHostMachine("h1", null);
  coord.sessions.set(s1.key, normalizeSession(s1));
  coord.streams.set(st1.key, normalizeStream(st1));
  const localBucket = coord._getListEntry(null, "local");
  localBucket.keys = [st1.key];
  localBucket.loaded = true;

  const res = await coord.createStreamAndMoveSession({
    sessionKey: s1.key,
    sourceStreamKey: st1.key,
    title: "  Tab management  ",
    panes: [{ pane: "p1", tab: "tb1", terminal: "t1", program: { key: "pi", agent: true } }],
    terminalList: [{ address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } }],
  });

  assert.equal(res.ok, true);
  assert.equal(res.streamKey, createdSt.key);
  assert.equal(coord.sessions.get(s1.key)?.stream, createdSt.key);
  assert.equal(coord.streams.get(createdSt.key)?.title, "Tab management");
  assert.ok(localBucket.keys.includes(createdSt.key), "new Stream should be added to loaded local list");
  assert.ok(
    calls.some((c) => c.bin === "streams" && c.args[0] === "stream" && c.args[1] === "create" && c.args[3] === "Tab management")
  );
  assert.ok(
    calls.some((c) => c.bin === "streams" && c.args[0] === "session" && c.args[1] === "edit" && c.args[4] === createdSt.key)
  );
  assert.ok(
    calls.some((c) => c.bin === "hc" && c.args[0] === "label" && c.args[1] === "t1" && c.args[2] === `${LABEL_STREAM}=${createdSt.key}`)
  );

  // Empty title rejected without calling CLI.
  const emptyRes = await coord.createStreamAndMoveSession({
    sessionKey: s1.key,
    sourceStreamKey: createdSt.key,
    title: "   ",
  });
  assert.equal(emptyRes.ok, false);
});

