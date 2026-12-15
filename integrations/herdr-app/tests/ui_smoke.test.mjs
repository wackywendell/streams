// Smoke tests for the split herdr-app UI modules (main, runtime, frame, sidebar,
// view_all, view_stream, view_session, viewer, popovers, ui) using stubbed gpui/herdr modules.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const mockEnv = {
  checking: false,
  props: {},
  spaces: [],
  panes: [],
  terminals: [],
  agents: [],
  machines: [{ name: null, layout: "ready" }],
  focused: null,
  layout: null,
  window: { active: true },
  settings: { font_family: "JetBrains Mono", font_size: 14 },
  shared: new Map(),
  runs: [],
  overlays: [],
  closedOverlays: [],
  toasts: [],
  commandResolvers: [],
  exec: async () => ({ code: 0, stdout: JSON.stringify({ items: [], unreadable: [] }), stderr: "" }),
};

function makeNode(tag, initial = {}) {
  const node = {
    tag,
    _id: null,
    _children: [],
    handlers: {},
    props: { ...initial },
    calls: [],
  };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop === "id") return (val) => { target._id = val; return proxy; };
      if (prop === "child") return (c) => { if (c != null) target._children.push(c); return proxy; };
      if (prop === "children") return (arr) => { for (const c of arr ?? []) if (c != null) target._children.push(c); return proxy; };
      if (prop === "when") return (cond, fn) => (cond ? fn(proxy) ?? proxy : proxy);
      if (prop === "trigger") return (t) => { target._children.push(t); return proxy; };
      if (prop === "content") return (c) => { target._children.push(c); return proxy; };
      if (prop === "on_click") return (fn) => { target.handlers.click = fn; return proxy; };
      if (prop === "on_mouse_down") return (...args) => { target.handlers.mouse_down = args.at(-1); return proxy; };
      if (prop === "on_key_down") return (fn) => { target.handlers.key_down = fn; return proxy; };
      if (prop === "on_hover") return (fn) => { target.handlers.hover = fn; return proxy; };
      if (prop in target) return target[prop];
      return (...args) => {
        target.calls.push([prop, ...args]);
        // Execute hover/style callback builders so any ReferenceError inside them fires too.
        if (prop === "hover" && typeof args[0] === "function") {
          args[0](proxy);
        }
        return proxy;
      };
    },
  });
  return proxy;
}

function findEl(root, id) {
  if (!root || typeof root !== "object") return null;
  if (root._id === id) return root;
  for (const child of root._children ?? []) {
    const found = findEl(child, id);
    if (found) return found;
  }
  return null;
}

globalThis.__STREAMS_UI_TEST_ENV__ = { mockEnv, makeNode };

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
      return { url: `stub:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:gpui-kit") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const { makeNode } = globalThis.__STREAMS_UI_TEST_ENV__;
          export class View {}
          export const div = () => makeNode("div");
          export const svg = (path) => makeNode("svg", { path });
          export const image = (path) => makeNode("image", { path });
        `,
      };
    }
    if (url === "stub:gpui-base") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const { makeNode } = globalThis.__STREAMS_UI_TEST_ENV__;
          export const h_flex = () => makeNode("h_flex");
          export const v_flex = () => makeNode("v_flex");
          export const ScrollHandle = { new: () => ({}) };
          export const Popover = { new: (id) => makeNode("popover", { id }).id(id) };
          export const Editor = { new: (st) => makeNode("editor", { st }) };
          export const EditorState = {
            new: (opts) => ({
              opts,
              softWrap: Boolean(opts?.soft_wrap),
              set_soft_wrap(v) { this.softWrap = Boolean(v); },
              release() {},
            }),
          };
          export const TextView = { markdown: (id, md) => makeNode("markdown", { id, md }).id(id) };
          export const Input = { new: (st) => makeNode("input", { st }) };
          export const InputState = {
            new: (opts) => ({
              _val: "",
              _handlers: {},
              value() { return this._val; },
              set_value(v) { this._val = v; },
              set_selected_range() {},
              focus() {},
              on(ev, fn) { this._handlers[ev] = fn; },
              release() {},
            }),
          };
        `,
      };
    }
    if (url === "stub:herdr") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const { mockEnv } = globalThis.__STREAMS_UI_TEST_ENV__;
          export const spaces = () => mockEnv.spaces;
          export const panes = () => mockEnv.panes;
          export const terminals = () => mockEnv.terminals;
          export const agents = () => mockEnv.agents;
          export const machines = () => mockEnv.machines;
          export const focused = () => mockEnv.focused;
          export const props = () => mockEnv.props;
          export const run = (cmd, args) => mockEnv.runs.push({ cmd, args });
          export const openOverlay = (opts) => mockEnv.overlays.push(opts);
          export const closeOverlay = (id) => mockEnv.closedOverlays.push(id);
          export const theme = () => ({
            background: "#111", chrome: "#181818", raised: "#222", popover: "#242424",
            hover: "#2a2a2a", selected: "#303030", border: "#333", foreground: "#eee",
            muted: "#aaa", dim: "#777", accent: "#4af", working: "#fa0", blocked: "#f44",
            done: "#4d4", ansi1: "#f44", ansi2: "#4d4", ansi3: "#fa0", ansi4: "#48f",
            ansi5: "#c4f", ansi6: "#4dd",
          });
          export const settings = () => mockEnv.settings;
          export const home = () => "/Users/test";
          export const layout = () => mockEnv.layout;
          export const window = () => mockEnv.window;
          export const checking = () => mockEnv.checking;
          export const exec = (cmd, args, opts) => mockEnv.exec(cmd, args, opts);
          export const shared = (k) => mockEnv.shared.get(k);
          export const setShared = (k, v) => mockEnv.shared.set(k, v);
          export const nextCommand = () =>
            new Promise((resolve) => mockEnv.commandResolvers.push(resolve));
          export const notify = (n) => mockEnv.toasts.push(n);
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { default: StreamsMod } = await import("../main.js");
const {
  coordinator,
  isStreamsSidebarVisible,
  isSidebarDrivingObserve,
  registerSidebarMount,
  unregisterSidebarMount,
  waiterSetForRole,
  notifyStreamsViews,
  paneFrame,
  folder,
  collectSnapshot,
  syncSpaceAndTabNames,
  resetRuntimeStateForTest,
} = await import("../runtime.js");
const { icon, statusStyle } = await import("../ui.js");
const { programInk } = await import("../frame.js");
const { LABEL_SESSION, LABEL_STREAM } = await import("../state.js");

function makeCx() {
  return {
    focus_handle: () => ({ focus() {} }),
    spawn: (fn) => {
      const p = Promise.resolve().then(() => fn({ notify() {}, open_url() {} }));
      return { cancel() {}, promise: p };
    },
    notify() {},
    stop_propagation() {},
    write_to_clipboard() {},
  };
}

test("UI smoke: sidebar renders All, Stream, and Session views without ReferenceErrors", async () => {
  const s1 = {
    key: "h1/pi/s1",
    host_id: "h1",
    id: "s1",
    stream_id: "st1",
    stream: "h1/st1",
    title: "Refactor UI",
    status: "active",
    recap: "Split modules cleanly",
    recap_short: "Split modules",
    next: "Run final checks",
    next_short: "Run checks",
    references: [{ kind: "link", url: "https://example.com", title: "Spec" }],
    artifacts: [],
    updated_at_ms: Date.now() - 60_000,
    detail: true,
  };
  const st1 = {
    key: "h1/st1",
    host_id: "h1",
    id: "st1",
    title: "Flash Reload",
    status: "active",
    goal: "Eliminate flashes",
    goal_short: "Eliminate flashes",
    sessions: [s1],
    sessionKeys: [s1.key],
    active_sessions: 1,
    total_sessions: 1,
    last_activity_ms: Date.now(),
    unreadable: [],
    detail: true,
  };
  coordinator.sessions.set(s1.key, s1);
  coordinator.streams.set(st1.key, st1);
  coordinator.recordHostMachine("h1", null);
  const bucket = coordinator._getListEntry(null, "local");
  bucket.keys = [st1.key];
  bucket.loaded = true;
  coordinator.lastCompletedAt = Date.now();

  mockEnv.spaces = [{ id: "sp1", machine: null, active: true, tabs: [{ id: "tab1", active: true, name: "tab" }] }];
  mockEnv.panes = [
    { pane: "p1", tab: "tab1", terminal: "t1", focused: true, cwd: "/Users/test/repo", program: { key: "pi", name: "pi", agent: true } },
    { pane: "p2", tab: "tab1", terminal: "t2", focused: false, cwd: "/Users/test/repo", program: { key: "zsh", name: "zsh", shell: true } },
  ];
  mockEnv.terminals = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } },
    { address: "t2", state: "live", labels: {} },
  ];
  mockEnv.agents = [{ address: "t1", app: "pi", program: { key: "pi", agent: true } }];
  mockEnv.focused = { pane: "p1" };
  mockEnv.layout = {
    id: "root",
    type: "row",
    children: [
      {
        id: "panel",
        type: "column",
        hidden: false,
        children: [
          {
            id: "panel-body",
            type: "stack",
            active: "streams",
            children: [{ id: "streams", type: "block", content: { mod: "streams" } }],
          },
        ],
      },
    ],
  };

  const cx = makeCx();
  mockEnv.props = { label: "Streams" };
  const sidebar = new StreamsMod();
  sidebar.init(mockEnv.props, cx);

  // Session view: Recap renders before Next.
  coordinator.preferredView = "session";
  const sessTree = sidebar.render(cx);
  assert.ok(findEl(sessTree, "session-header-title"));
  const collectText = (node, out = []) => {
    if (typeof node === "string") out.push(node);
    else if (node && Array.isArray(node._children)) {
      for (const child of node._children) collectText(child, out);
    }
    return out;
  };
  const texts = collectText(sessTree);
  const recapIdx = texts.indexOf("Recap");
  const nextIdx = texts.indexOf("Next");
  assert.ok(recapIdx >= 0 && nextIdx > recapIdx, `expected Recap before Next in ${JSON.stringify(texts)}`);
  assert.ok(texts.includes("Split modules cleanly"));
  assert.ok(texts.includes("Run final checks"));

  // Stream view: Session row subtitle prefers next_short and falls back to recap_short.
  coordinator.preferredView = "stream";
  const streamTree = sidebar.render(cx);
  assert.ok(findEl(streamTree, "stream-header-title"));
  const rowEl = findEl(streamTree, "stream-session-s1");
  assert.ok(rowEl);
  const rowTexts = collectText(rowEl);
  assert.ok(rowTexts.includes("Run checks"), `expected next_short subtitle in ${JSON.stringify(rowTexts)}`);
  s1.next = null;
  s1.next_short = null;
  const fallbackRowTexts = collectText(findEl(sidebar.render(cx), "stream-session-s1"));
  assert.ok(fallbackRowTexts.includes("Split modules"), `expected recap_short fallback in ${JSON.stringify(fallbackRowTexts)}`);
  s1.next = "Run final checks";
  s1.next_short = "Run checks";

  // All view (including when currentStream is null -> verifies Stage 1 spaceStreamKey fix!)
  coordinator.preferredView = "all";
  const allTree = sidebar.render(cx);
  assert.ok(findEl(allTree, `host-stream-${st1.key}`));

  await sidebar.close();
});

test("UI smoke: frame pill click (panel & popup fallback), viewer, popup, visibility, and role-scoped wakeups", async () => {
  const cx = makeCx();
  mockEnv.runs.length = 0;
  mockEnv.overlays.length = 0;

  // Frame role with NO sidebar panel -> clicking session pill opens popup overlay with live Session data.
  mockEnv.layout = { id: "root", type: "row", children: [] };
  mockEnv.props = { pane: "p1", terminal: "t1" };
  const frame = new StreamsMod();
  frame.init(mockEnv.props, cx);
  const frameTree = frame.render(cx);
  const pill = findEl(frameTree, "ph-stream-p1");
  assert.ok(pill, "enrolled multi-pane tab should render session pill");
  // Update prose in coordinator without re-rendering frame; pill click must read fresh prose.
  const updated = { ...coordinator.sessions.get("h1/pi/s1"), recap: "Updated recap prose", next: "Updated next step" };
  coordinator.sessions.set("h1/pi/s1", updated);
  pill.handlers.click({}, cx);
  assert.equal(mockEnv.overlays.length, 1);
  assert.equal(mockEnv.overlays[0].props.kind, "session-popup");
  assert.equal(mockEnv.overlays[0].props.space_id, "sp1");
  assert.equal(mockEnv.overlays[0].props.session.recap, "Updated recap prose");
  assert.equal(mockEnv.overlays[0].props.session.next, "Updated next step");
  await frame.close();

  // Popup role
  mockEnv.props = { kind: "session-popup", session: coordinator.sessions.get("h1/pi/s1"), stream_title: "Flash Reload", overlay: "ov1" };
  const popup = new StreamsMod();
  popup.init(mockEnv.props, cx);
  const popupTree = popup.render(cx);
  assert.ok(findEl(popupTree, "popup-close"));
  await popup.close();

  // Viewer role (markdown + code editor)
  mockEnv.props = { kind: "reference-viewer", filename: "notes.md", title: "Notes", content: "# Hello", overlay: "ov2", truncated: true, reference: { kind: "document", path: "notes.md" } };
  const viewer = new StreamsMod();
  viewer.init(mockEnv.props, cx);
  const mdTree = viewer.render(cx);
  assert.ok(findEl(mdTree, "streams-md-viewer"));
  assert.ok(findEl(mdTree, "streams-viewer-close"));
  mockEnv.props = { kind: "reference-viewer", filename: "main.rs", title: "main.rs", content: "fn main() {}" };
  viewer.render(cx);
  assert.ok(viewer._editorState);
  await viewer.close();

  // Layout visibility & sidebar driving guard (catches hidden panel / inactive Files tab!)
  const hiddenLayout = {
    id: "panel",
    type: "column",
    hidden: true,
    children: [{ id: "panel-body", type: "stack", active: "streams", children: [{ id: "streams", type: "block", content: { mod: "streams" } }] }],
  };
  const filesActiveLayout = {
    id: "panel",
    type: "column",
    hidden: false,
    children: [{ id: "panel-body", type: "stack", active: "files", children: [{ id: "streams", type: "block", content: { mod: "streams" } }] }],
  };
  const visibleLayout = {
    id: "panel",
    type: "column",
    hidden: false,
    children: [{ id: "panel-body", type: "stack", active: "streams", children: [{ id: "streams", type: "block", content: { mod: "streams" } }] }],
  };
  assert.equal(isStreamsSidebarVisible(hiddenLayout), false);
  assert.equal(isStreamsSidebarVisible(filesActiveLayout), false);
  assert.equal(isStreamsSidebarVisible(visibleLayout), true);

  registerSidebarMount();
  mockEnv.layout = hiddenLayout;
  assert.equal(isSidebarDrivingObserve(), false);
  mockEnv.layout = visibleLayout;
  assert.equal(isSidebarDrivingObserve(), true);
  unregisterSidebarMount();
  assert.equal(isSidebarDrivingObserve(), false);

  // Role-scoped wakeups: "sidebar" wakes ONLY sidebarWaiters, "all" wakes both.
  let sidebarWoken = 0;
  let frameWoken = 0;
  waiterSetForRole("sidebar").add(() => { sidebarWoken += 1; });
  waiterSetForRole("frame").add(() => { frameWoken += 1; });
  notifyStreamsViews("sidebar");
  assert.equal(sidebarWoken, 1);
  assert.equal(frameWoken, 0);
  waiterSetForRole("sidebar").add(() => { sidebarWoken += 1; });
  notifyStreamsViews("all");
  assert.equal(sidebarWoken, 2);
  assert.equal(frameWoken, 1);
  resetRuntimeStateForTest();
});

test("UI helpers: paneFrame (real layout + hidden/stack), icon tint, statusStyle, folder boundary, focus.agent", () => {
  resetRuntimeStateForTest();
  // Real layouts/streams.json paneFrame resolution
  const realLayout = JSON.parse(
    readFileSync(new URL("../layouts/streams.json", import.meta.url), "utf8")
  );
  const pf = paneFrame(realLayout.root ?? realLayout);
  assert.ok(pf, "paneFrame must find content.pane in layouts/streams.json");
  assert.equal(pf.header?.content?.mod, "streams");
  assert.equal(pf.header?.program_background, true);
  assert.equal(pf.header?.height, 32);

  // Hidden/inactive stack node must be ignored by paneFrame
  assert.equal(
    paneFrame({
      id: "stack",
      type: "stack",
      active: "a",
      children: [
        { id: "a", type: "block", content: { mod: "other" } },
        { id: "b", type: "block", content: { tab: true, pane: { header: { position: "bottom" } } } },
      ],
    }),
    null
  );

  // icon() uses p.tint (not icon_kind)
  const tinted = icon({ icon: "icons/pi.svg", tint: true }, 14, "#fff");
  assert.equal(tinted.tag, "svg");
  const untinted = icon({ icon: "icons/app.png", tint: false }, 14, "#fff");
  assert.equal(untinted.tag, "image");
  assert.equal(icon({}, 14, "#fff"), null);

  // statusStyle preserves working/offline/done/parked labels and theme colors
  const t = { ansi2: "#0f0", working: "#fa0", blocked: "#f00", done: "#4d4", dim: "#777" };
  assert.deepEqual(statusStyle("offline", t), { color: "#777", symbol: "○", label: "offline" });
  assert.deepEqual(statusStyle("working", t), { color: "#fa0", symbol: "●", label: "working" });
  assert.deepEqual(statusStyle("done", t), { color: "#4d4", symbol: "✓", label: "done" });
  assert.deepEqual(statusStyle("parked", t), { color: "#777", symbol: "○", label: "parked" });

  // folder() enforces '/' boundary after homeDir
  assert.equal(folder("/Users/test"), "~");
  assert.equal(folder("/Users/test/repo"), "~/repo");
  assert.equal(folder("/Users/test2/repo"), "/Users/test2/repo");

  // collectSnapshot falls back to focus.agent when focused pane is null
  mockEnv.spaces = [{ id: "sp1", machine: null, active: true, tabs: [{ id: "tab1", active: true }] }];
  mockEnv.panes = [];
  mockEnv.focused = { agent: "t-agent-block" };
  assert.equal(collectSnapshot().focusedTerminal, "t-agent-block");
  resetRuntimeStateForTest();
});

test("UI smoke: fallback timer skips hidden windows and frame respects program_background", async () => {
  resetRuntimeStateForTest();

  // 1. Sidebar fallback timer respects herdrWindow()?.visible === false.
  let timerCb = null;
  let observeCalls = 0;
  const origObserve = coordinator.observe.bind(coordinator);
  coordinator.observe = async () => {
    observeCalls += 1;
  };
  try {
    mockEnv.spaces = [{ id: "sp1", machine: null, active: true, tabs: [{ id: "tab1", active: true }] }];
    mockEnv.panes = [];
    mockEnv.terminals = [];
    mockEnv.agents = [];
    mockEnv.focused = null;
    mockEnv.layout = { id: "root", type: "row", children: [] };
    mockEnv.props = { label: "Streams" };
    mockEnv.window = { active: false, visible: false };

    const cx = {
      ...makeCx(),
      timer: {
        every: (_ms, cb) => {
          timerCb = cb;
          return { cancel() {} };
        },
      },
    };
    const sidebar = new StreamsMod();
    sidebar.init(mockEnv.props, cx);
    await new Promise((r) => setTimeout(r, 0));
    const afterInit = observeCalls;
    assert.ok(timerCb, "sidebar should register STALE_FALLBACK_MS timer");

    // Hidden window -> timer tick is a no-op.
    timerCb(cx);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(observeCalls, afterInit);

    // Visible window -> timer tick triggers forced observe.
    mockEnv.window = { active: false, visible: true };
    timerCb(cx);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(observeCalls, afterInit + 1);

    // Older Herdr without `visible` field -> treated as visible.
    mockEnv.window = { active: true };
    timerCb(cx);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(observeCalls, afterInit + 2);

    await sidebar.close();
  } finally {
    coordinator.observe = origObserve;
  }

  // 2. programInk computes contrasting ink for dark/light backgrounds and falls back on invalid values.
  const base = { foreground: "#eee", muted: "#aaa", dim: "#777", hover: "#222", accent: "#4af", ansi2: "#4d4" };
  const onBlack = programInk(base, "#000000");
  assert.equal(onBlack.foreground, "#ffffff");
  const onWhite = programInk(base, "#ffffff");
  assert.equal(onWhite.foreground, "#000000");
  assert.equal(programInk(base, "not-a-color"), base);

  // 3. renderFrame omits bg and border when program_background is set, and draws them when null.
  mockEnv.layout = {
    id: "root",
    type: "block",
    content: { tab: "active", pane: { header: { position: "top", program_background: true } } },
  };
  mockEnv.props = { pane: "p1", terminal: "t1" };
  mockEnv.panes = [
    {
      pane: "p1",
      tab: "tab1",
      terminal: "t1",
      focused: true,
      cwd: "/Users/test/repo",
      program: { key: "vim", name: "vim" },
      program_background: "#000000",
    },
  ];
  const frame = new StreamsMod();
  const cx = makeCx();
  frame.init(mockEnv.props, cx);
  const optedIn = frame.render(cx);
  assert.equal(optedIn.calls.some(([m]) => m === "bg"), false);
  assert.equal(optedIn.calls.some(([m]) => m === "border_b" || m === "border_t"), false);

  mockEnv.panes[0].program_background = null;
  const standard = frame.render(cx);
  assert.equal(standard.calls.some(([m]) => m === "bg"), true);
  assert.equal(standard.calls.some(([m]) => m === "border_b"), true);

  await frame.close();
  mockEnv.window = { active: true };
  resetRuntimeStateForTest();
});

test("command palette streams.toggle and streams.refresh deduplicate across sidebar and split frames", async () => {
  resetRuntimeStateForTest();
  mockEnv.runs = [];
  mockEnv.commandResolvers = [];
  mockEnv.spaces = [{ id: "sp1", active: true, tabs: [{ id: "tab1", active: true }] }];
  mockEnv.panes = [
    { pane: "p1", tab: "tab1", terminal: "t1", focused: true },
    { pane: "p2", tab: "tab1", terminal: "t2", focused: false },
  ];
  mockEnv.focused = { pane: "p1" };
  mockEnv.layout = {
    id: "root",
    type: "row",
    children: [
      {
        id: "panel",
        type: "column",
        hidden: true,
        children: [
          {
            id: "panel-body",
            type: "stack",
            active: "files",
            children: [
              { id: "files", type: "block", content: { mod: "files" } },
              { id: "streams", type: "block", content: { mod: "streams", props: { label: "Streams", icon: "≋" } } },
            ],
          },
        ],
      },
    ],
  };

  const deliverAll = async (cmd) => {
    const waiters = mockEnv.commandResolvers.splice(0);
    for (const resolve of waiters) resolve(cmd);
    await new Promise((r) => setTimeout(r, 0));
  };

  const origObserve = coordinator.observe.bind(coordinator);
  let forcedRefreshes = 0;
  coordinator.observe = async (opts) => {
    if (opts?.force) forcedRefreshes += 1;
    return null;
  };

  try {
    const cx = makeCx();
    mockEnv.props = { pane: "p1", terminal: "t1" };
    const f1 = new StreamsMod();
    f1.init(mockEnv.props, cx);
    mockEnv.props = { pane: "p2", terminal: "t2" };
    const f2 = new StreamsMod();
    f2.init(mockEnv.props, cx);
    await new Promise((r) => setTimeout(r, 0));

    // Unknown command ("focus") is ignored cleanly.
    await deliverAll("focus");
    assert.equal(mockEnv.runs.length, 0);

    // 1. Panel hidden with 2 split frames -> only focused frame runs layout.select + layout.show once!
    await deliverAll("toggle");
    assert.deepEqual(mockEnv.runs, [
      { cmd: "layout.select", args: { id: "panel-body", child: "streams" } },
      { cmd: "layout.show", args: { id: "panel" } },
    ]);

    // 2. Panel shown on streams with sidebar + 2 frames -> only sidebar runs layout.hide once!
    mockEnv.runs = [];
    mockEnv.layout.children[0].hidden = false;
    mockEnv.layout.children[0].children[0].active = "streams";
    mockEnv.props = { label: "Streams" };
    const sidebar = new StreamsMod();
    sidebar.init(mockEnv.props, cx);
    await new Promise((r) => setTimeout(r, 0));
    await deliverAll("toggle");
    assert.deepEqual(mockEnv.runs, [{ cmd: "layout.hide", args: { id: "panel" } }]);

    // 3. Refresh triggers forced observe once across all shown copies.
    forcedRefreshes = 0;
    await deliverAll("refresh");
    assert.equal(forcedRefreshes, 1);

    // 4. Layout without panel node is a clean no-op.
    mockEnv.runs = [];
    mockEnv.layout = { id: "root", type: "row", children: [] };
    await deliverAll("toggle");
    assert.deepEqual(mockEnv.runs, []);

    await sidebar.close();
    await f1.close();
    await f2.close();
  } finally {
    coordinator.observe = origObserve;
    mockEnv.commandResolvers = [];
    resetRuntimeStateForTest();
  }
});

test("native viewer matches settings font_size, toggles Markdown Source/Preview and Wrap, and streams.json parses cleanly", async () => {
  resetRuntimeStateForTest();
  mockEnv.settings = { font_family: "JetBrains Mono", font_size: 15 };
  mockEnv.layout = JSON.parse(
    readFileSync(new URL("../layouts/streams.json", import.meta.url), "utf8")
  );
  // Verify standalone streams.json uses v0.1.19 sheet layout, program_background, and streams-tabs.
  const frameCfg = paneFrame(mockEnv.layout);
  assert.equal(frameCfg?.header?.content?.mod, "streams");
  assert.equal(frameCfg?.header?.program_background, true);
  assert.match(JSON.stringify(mockEnv.layout), /"mod":"streams-tabs"/);

  // Markdown reference starts in Preview (no Wrap button) and switches to Source (markdown Editor + Wrap).
  mockEnv.props = {
    kind: "reference-viewer",
    title: "Plan",
    filename: "plan.md",
    content: "# Heading\n\nBody text",
  };
  const cx = makeCx();
  const viewer = new StreamsMod();
  viewer.init(mockEnv.props, cx);
  let tree = viewer.render(cx);
  assert.ok(findEl(tree, "streams-md-viewer"), "Markdown starts in Preview");
  assert.ok(findEl(tree, "streams-viewer-md-toggle"), "Source/Preview toggle present");
  assert.equal(findEl(tree, "streams-viewer-wrap-toggle"), null, "Wrap toggle hidden in Markdown preview");

  // Click Source -> initializes readonly markdown EditorState at terminal font_size and shows Wrap toggle.
  findEl(tree, "streams-viewer-md-toggle").handlers.click({}, cx);
  tree = viewer.render(cx);
  assert.equal(viewer._editorState?.opts?.language, "markdown");
  assert.equal(viewer._editorState?.opts?.font_size, 15);
  assert.equal(viewer._editorState?.opts?.readonly, true);
  assert.equal(viewer._editorState?.softWrap, false);
  assert.ok(viewer._editorState?.opts?.syntax?.heading);

  const wrapBtn = findEl(tree, "streams-viewer-wrap-toggle");
  assert.ok(wrapBtn, "Wrap toggle appears in Source editor");
  wrapBtn.handlers.click({}, cx);
  assert.equal(viewer.viewerSoftWrap, true);
  assert.equal(viewer._editorState?.softWrap, true);

  await viewer.close();
  mockEnv.settings = { font_family: "JetBrains Mono", font_size: 14 };
  resetRuntimeStateForTest();
});

test("syncSpaceAndTabNames dispatches space.rename for single-Stream Spaces and tab.rename for first-pane tabs without spamming", () => {
  resetRuntimeStateForTest();
  coordinator.tabNaming = true;
  coordinator.workspaceNaming = true;
  coordinator.sessions.set("h1/pi/s1", {
    key: "h1/pi/s1",
    stream: "h1/st1",
    title: "Session One",
  });
  coordinator.sessions.set("h1/pi/s2", {
    key: "h1/pi/s2",
    stream: "h1/st2",
    title: "Session Two",
  });
  coordinator.streams.set("h1/st1", { key: "h1/st1", title: "Stream Alpha" });
  coordinator.streams.set("h1/st2", { key: "h1/st2", title: "Stream Beta" });

  mockEnv.runs = [];
  mockEnv.spaces = [
    { id: "sp-single", name: "old-folder", machine: null, active: true, tabs: [{ id: "tb1", name: "1", active: true }] },
    {
      id: "sp-mixed",
      name: "worknotes",
      machine: null,
      active: false,
      tabs: [
        { id: "tb-m1", name: "1", active: true },
        { id: "tb-m2", name: "2", active: false },
      ],
    },
  ];
  mockEnv.panes = [
    { pane: "p1", tab: "tb1", terminal: "t1", program: { key: "pi", agent: true } },
    { pane: "pm1", tab: "tb-m1", terminal: "tm1", program: { key: "pi", agent: true } },
    { pane: "pm2", tab: "tb-m2", terminal: "tm2", program: { key: "pi", agent: true } },
  ];
  mockEnv.terminals = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: "h1/pi/s1", [LABEL_STREAM]: "h1/st1" } },
    { address: "tm1", state: "live", labels: { [LABEL_SESSION]: "h1/pi/s1", [LABEL_STREAM]: "h1/st1" } },
    { address: "tm2", state: "live", labels: { [LABEL_SESSION]: "h1/pi/s2", [LABEL_STREAM]: "h1/st2" } },
  ];
  mockEnv.agents = [
    { address: "t1", program: { key: "pi", agent: true } },
    { address: "tm1", program: { key: "pi", agent: true } },
    { address: "tm2", program: { key: "pi", agent: true } },
  ];

  const snap = collectSnapshot();
  syncSpaceAndTabNames(snap);
  assert.deepEqual(mockEnv.runs, [
    { cmd: "tab.rename", args: { id: "tb1", name: "Session One" } },
    { cmd: "tab.rename", args: { id: "tb-m1", name: "Session One" } },
    { cmd: "tab.rename", args: { id: "tb-m2", name: "Session Two" } },
    { cmd: "space.rename", args: { id: "sp-single", name: "Stream Alpha" } },
  ]);

  // Repeat call before herdr-app echoes the rename must not spam duplicate commands.
  mockEnv.runs = [];
  syncSpaceAndTabNames(snap);
  assert.deepEqual(mockEnv.runs, []);

  resetRuntimeStateForTest();
});

test("renderSidebar shows and dismisses streams.report_error warning banner even on unenrolled tabs", () => {
  resetRuntimeStateForTest();
  mockEnv.spaces = [
    { id: "sp-err", name: "work", machine: null, active: true, tabs: [{ id: "tb-err", name: "1", active: true }] },
  ];
  mockEnv.panes = [
    { pane: "p-err", tab: "tb-err", terminal: "t-err", focused: true, program: { key: "agy", agent: true } },
  ];
  mockEnv.terminals = [
    {
      address: "t-err",
      state: "live",
      labels: { "streams.report_error": "agy timed out after 120000ms" },
    },
  ];
  mockEnv.agents = [{ address: "t-err", program: { key: "agy", agent: true } }];
  mockEnv.focused = { pane: "p-err", terminal: "t-err", tab: "tb-err", space: "sp-err" };

  const cx = makeCx();
  mockEnv.props = { label: "Streams" };
  const sidebar = new StreamsMod();
  sidebar.init(mockEnv.props, cx);

  const tree = sidebar.render(cx);
  const dismissBtn = findEl(tree, "streams-error-dismiss");
  assert.ok(dismissBtn, "expected report_error banner to render with dismiss button");
  assert.match(JSON.stringify(tree), /Reporting failed/);
  assert.match(JSON.stringify(tree), /agy timed out after 120000ms/);

  // Dismiss hides the same error without mutating hc labels.
  dismissBtn.handlers.click({}, cx);
  const treeAfterDismiss = sidebar.render(cx);
  assert.equal(findEl(treeAfterDismiss, "streams-error-dismiss"), null);

  // A new error message on the same terminal reappears automatically.
  mockEnv.terminals[0].labels["streams.report_error"] = "new inference error";
  const treeNewError = sidebar.render(cx);
  assert.ok(findEl(treeNewError, "streams-error-dismiss"));
  assert.match(JSON.stringify(treeNewError), /new inference error/);

  resetRuntimeStateForTest();
});

test("Session view Move button, Space-aware Move popover with Create New Stream, Space mismatch strip, and streams.move palette command", async () => {
  resetRuntimeStateForTest();
  coordinator.sessions.clear();
  coordinator.streams.clear();
  coordinator.lists.clear();
  coordinator.recordHostMachine("h1", null);

  const collectText = (node, out = []) => {
    if (typeof node === "string") out.push(node);
    else if (node && Array.isArray(node._children)) {
      for (const child of node._children) collectText(child, out);
    }
    return out;
  };

  const s1 = {
    key: "h1/pi/s1",
    host_id: "h1",
    id: "s1",
    stream_id: "st1",
    stream: "h1/st1",
    title: "Refactor UI",
    status: "active",
    directory: "/Users/test/repo-a",
    references: [],
    artifacts: [],
    updated_at_ms: Date.now() - 30_000,
    detail: true,
  };
  const s2 = {
    key: "h1/pi/s2",
    host_id: "h1",
    id: "s2",
    stream_id: "st2",
    stream: "h1/st2",
    title: "Beta Session",
    status: "active",
    directory: "/Users/test/repo-b",
    references: [],
    artifacts: [],
    updated_at_ms: Date.now() - 10_000,
    detail: true,
  };
  const st1 = {
    key: "h1/st1",
    host_id: "h1",
    id: "st1",
    title: "Alpha Stream",
    status: "active",
    sessions: [s1],
    sessionKeys: [s1.key],
    active_sessions: 1,
    total_sessions: 1,
    last_activity_ms: Date.now(),
    detail: true,
  };
  const st2 = {
    key: "h1/st2",
    host_id: "h1",
    id: "st2",
    title: "Beta Stream",
    status: "active",
    sessions: [s2],
    sessionKeys: [s2.key],
    active_sessions: 1,
    total_sessions: 1,
    last_activity_ms: Date.now(),
    detail: true,
  };
  coordinator.sessions.set(s1.key, s1);
  coordinator.sessions.set(s2.key, s2);
  coordinator.streams.set(st1.key, st1);
  coordinator.streams.set(st2.key, st2);
  const bucket = coordinator._getListEntry(null, "local");
  bucket.keys = [st1.key, st2.key];
  bucket.loaded = true;
  coordinator.lastCompletedAt = Date.now();

  mockEnv.runs = [];
  mockEnv.toasts = [];
  mockEnv.commandResolvers = [];
  mockEnv.spaces = [
    { id: "sp1", name: "Alpha Space", folder: "/Users/test/repo-a", machine: null, active: true, tabs: [{ id: "tab1", active: true }] },
    { id: "sp2", name: "wt-beta", folder: "/Users/test/repo-b", machine: null, active: false, tabs: [{ id: "tab2", active: true }] },
  ];
  mockEnv.panes = [
    { pane: "p1", tab: "tab1", terminal: "t1", focused: true, cwd: "/Users/test/repo-a", program: { key: "pi", name: "pi", agent: true } },
    { pane: "p2", tab: "tab2", terminal: "t2", focused: false, cwd: "/Users/test/repo-b", program: { key: "pi", name: "pi", agent: true } },
  ];
  mockEnv.terminals = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: s1.key, [LABEL_STREAM]: st1.key } },
    { address: "t2", state: "live", labels: { [LABEL_SESSION]: s2.key, [LABEL_STREAM]: st2.key } },
  ];
  mockEnv.agents = [
    { address: "t1", app: "pi", program: { key: "pi", agent: true } },
    { address: "t2", app: "pi", program: { key: "pi", agent: true } },
  ];
  mockEnv.focused = { pane: "p1" };
  mockEnv.layout = {
    id: "root",
    type: "row",
    children: [
      {
        id: "panel",
        type: "column",
        hidden: false,
        children: [
          {
            id: "panel-body",
            type: "stack",
            active: "streams",
            children: [{ id: "streams", type: "block", content: { mod: "streams" } }],
          },
        ],
      },
    ],
  };

  const cx = makeCx();
  mockEnv.props = { label: "Streams" };
  const sidebar = new StreamsMod();
  sidebar.init(mockEnv.props, cx);
  coordinator.preferredView = "session";

  // 1. Clean single-Stream Space renders Move… button & ⋮ menu, with NO mismatch banner.
  let tree = sidebar.render(cx);
  const moveBtn = findEl(tree, "session-stream-move-btn");
  assert.ok(moveBtn, "Session view should render Move… button");
  assert.ok(findEl(tree, "session-menu-btn"), "Session view should render ⋮ actions menu");
  assert.equal(findEl(tree, "session-space-mismatch"), null);
  assert.equal(findEl(tree, "session-space-shared"), null);

  // 2. Clicking Move… opens Move popover showing Space name & folder difference for Beta Stream.
  moveBtn.handlers.click({}, cx);
  tree = sidebar.render(cx);
  const pop = findEl(tree, "session-move-pop-s1-panel");
  assert.ok(pop, "Move popover should open from Session view");
  const popTexts = collectText(pop);
  assert.ok(popTexts.includes("Beta Stream"));
  assert.ok(popTexts.some((txt) => txt.includes("Space: wt-beta")), `expected Space name in ${JSON.stringify(popTexts)}`);
  assert.ok(popTexts.some((txt) => txt.includes("Different folder")), `expected folder warning in ${JSON.stringify(popTexts)}`);

  // 3. Typing a new stream name offers "+ Create" option, switches confirm button to "Create & Move", and invokes createStreamAndMoveSession.
  let createdTitle = null;
  const origCreate = coordinator.createStreamAndMoveSession.bind(coordinator);
  coordinator.createStreamAndMoveSession = async (opts) => {
    createdTitle = opts.title;
    return { ok: true, streamKey: "h1/st-new" };
  };
  try {
    sidebar.moveSearchInput.set_value("Brand New Stream");
    tree = sidebar.render(cx);
    const createRow = findEl(tree, "session-move-pop-s1-create");
    assert.ok(createRow, "Typing non-empty query should show + Create option");
    const confirmBtn = findEl(tree, "session-move-pop-s1-confirm");
    assert.ok(collectText(confirmBtn).includes("Create & Move"));
    confirmBtn.handlers.click({}, cx);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(createdTitle, "Brand New Stream");
  } finally {
    coordinator.createStreamAndMoveSession = origCreate;
  }

  // 4. Stranded tab: s1 now belongs to st2 while still open in sp1 -> mismatch strip + Go to space runs space.select.
  s1.stream = st2.key;
  s1.stream_id = st2.id;
  mockEnv.terminals[0].labels[LABEL_STREAM] = st2.key;
  tree = sidebar.render(cx);
  const mismatch = findEl(tree, "session-space-mismatch");
  assert.ok(mismatch, "Stranded tab should render session-space-mismatch strip");
  const goBtn = findEl(tree, "session-space-go");
  assert.ok(goBtn);
  mockEnv.runs = [];
  goBtn.handlers.click({}, cx);
  assert.deepEqual(mockEnv.runs, [{ cmd: "space.select", args: { id: "sp2" } }]);

  // 5. Command palette streams.move in All view opens Move popover anchored to sidebar header without changing preferredView.
  coordinator.preferredView = "all";
  sidebar.render(cx);
  const deliverAll = async (cmd) => {
    const waiters = mockEnv.commandResolvers.splice(0);
    for (const resolve of waiters) resolve(cmd);
    await new Promise((r) => setTimeout(r, 0));
  };
  await deliverAll("move");
  tree = sidebar.render(cx);
  assert.equal(coordinator.preferredView, "all", "streams.move should preserve preferredView");
  assert.ok(findEl(tree, "streams-header-move-pop-panel"), "All view should anchor Move popover to header");

  // 6. Command palette streams.move on unenrolled tab notifies toast cleanly.
  sidebar.interaction = null;
  mockEnv.terminals[0].labels = {};
  mockEnv.toasts = [];
  await deliverAll("move");
  assert.equal(mockEnv.toasts.length, 1);
  assert.equal(mockEnv.toasts[0].title, "No enrolled Session");

  await sidebar.close();
  resetRuntimeStateForTest();
});

test("UI smoke: Session view shows ↗ only on confirmed local document rows in system mode", async () => {
  resetRuntimeStateForTest();
  const collectText = (node, out = []) => {
    if (typeof node === "string") out.push(node);
    else if (node && Array.isArray(node._children)) {
      for (const child of node._children) collectText(child, out);
    }
    return out;
  };
  const makeDocSession = (hostId, id, title) => ({
    key: `${hostId}/pi/${id}`,
    host_id: hostId,
    id,
    stream_id: "st1",
    stream: `${hostId}/st1`,
    title,
    status: "active",
    recap: "Checking docs",
    recap_short: "Checking docs",
    next: null,
    next_short: null,
    references: {
      "docs/plan.md": {
        kind: "document",
        name: "Plan",
        purpose: "Design plan",
        role: "brief",
        status: "active",
        manual: true,
      },
    },
    artifacts: {},
    updated_at_ms: Date.now(),
    detail: true,
  });

  const localSess = makeDocSession("h-local", "s-local", "Local Session");
  const remoteSess = makeDocSession("h-rem", "s-rem", "Remote Session");
  const unmappedSess = makeDocSession("h-unknown", "s-unmapped", "Unmapped Session");
  const stLocal = {
    key: "h-local/st1",
    host_id: "h-local",
    id: "st1",
    title: "Local Stream",
    status: "active",
    sessions: [localSess],
    sessionKeys: [localSess.key],
    active_sessions: 1,
    total_sessions: 1,
    last_activity_ms: Date.now(),
    unreadable: [],
    detail: true,
  };
  const stRemote = {
    key: "h-rem/st1",
    host_id: "h-rem",
    id: "st1",
    title: "Remote Stream",
    status: "active",
    sessions: [remoteSess],
    sessionKeys: [remoteSess.key],
    active_sessions: 1,
    total_sessions: 1,
    last_activity_ms: Date.now(),
    unreadable: [],
    detail: true,
  };
  const stUnmapped = {
    key: "h-unknown/st1",
    host_id: "h-unknown",
    id: "st1",
    title: "Unmapped Stream",
    status: "active",
    sessions: [unmappedSess],
    sessionKeys: [unmappedSess.key],
    active_sessions: 1,
    total_sessions: 1,
    last_activity_ms: Date.now(),
    unreadable: [],
    detail: true,
  };

  for (const s of [localSess, remoteSess, unmappedSess]) coordinator.sessions.set(s.key, s);
  for (const st of [stLocal, stRemote, stUnmapped]) coordinator.streams.set(st.key, st);
  coordinator.recordHostMachine("h-local", null);
  coordinator.recordHostMachine("h-rem", "retriever");
  coordinator.herdrConfig = {
    ...coordinator.herdrConfig,
    viewer_mode: "system",
  };
  coordinator.configLoaded = true;
  coordinator.lastCompletedAt = Date.now();

  mockEnv.commandResolvers = [];
  mockEnv.spaces = [{ id: "sp1", machine: null, active: true, tabs: [{ id: "tab1", active: true, name: "tab" }] }];
  mockEnv.panes = [
    { pane: "p1", tab: "tab1", terminal: "t1", focused: true, cwd: "/Users/test/repo", program: { key: "pi", name: "pi", agent: true } },
  ];
  mockEnv.agents = [{ address: "t1", app: "pi", program: { key: "pi", agent: true } }];
  mockEnv.focused = { pane: "p1" };
  mockEnv.layout = {
    id: "root",
    type: "row",
    children: [
      {
        id: "panel",
        type: "column",
        hidden: false,
        children: [
          {
            id: "panel-body",
            type: "stack",
            active: "streams",
            children: [{ id: "streams", type: "block", content: { mod: "streams" } }],
          },
        ],
      },
    ],
  };

  const cx = makeCx();
  mockEnv.props = { label: "Streams" };
  const sidebar = new StreamsMod();
  sidebar.init(mockEnv.props, cx);
  await new Promise((r) => setTimeout(r, 0));

  // 1. Confirmed local Session document row renders ↗ in system mode.
  mockEnv.terminals = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: localSess.key, [LABEL_STREAM]: stLocal.key } },
  ];
  coordinator.preferredView = "session";
  let tree = sidebar.render(cx);
  let docRow = findEl(tree, "doc-docs/plan.md");
  assert.ok(docRow, "Local document row should render");
  assert.ok(collectText(docRow).includes("↗"), "Local document row should display ↗ in system mode");

  // 2. Remote Session document row omits ↗ even when viewer_mode === "system".
  mockEnv.terminals = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: remoteSess.key, [LABEL_STREAM]: stRemote.key } },
  ];
  tree = sidebar.render(cx);
  docRow = findEl(tree, "doc-docs/plan.md");
  assert.ok(docRow, "Remote document row should render");
  assert.equal(collectText(docRow).includes("↗"), false, "Remote document row must omit ↗");

  // 3. Unmapped third-host Session document row also omits ↗ on a local Space.
  mockEnv.terminals = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: unmappedSess.key, [LABEL_STREAM]: stUnmapped.key } },
  ];
  tree = sidebar.render(cx);
  docRow = findEl(tree, "doc-docs/plan.md");
  assert.ok(docRow, "Unmapped-host document row should render");
  assert.equal(collectText(docRow).includes("↗"), false, "Unmapped-host document row must omit ↗");

  // 4. Local Session document row omits ↗ when viewer_mode is not "system".
  coordinator.herdrConfig = { ...coordinator.herdrConfig, viewer_mode: "editor" };
  mockEnv.terminals = [
    { address: "t1", state: "live", labels: { [LABEL_SESSION]: localSess.key, [LABEL_STREAM]: stLocal.key } },
  ];
  tree = sidebar.render(cx);
  docRow = findEl(tree, "doc-docs/plan.md");
  assert.ok(docRow, "Local document row should render in editor mode");
  assert.equal(collectText(docRow).includes("↗"), false, "Local document row must omit ↗ in editor mode");

  // 5. Clicking Refresh (↻) and delivering `streams.refresh` both pass `reloadConfig: true`,
  //    re-reading `streams config get herdr --json` and toggling ↗ accordingly.
  const origExec = mockEnv.exec;
  let configCalls = 0;
  let servedMode = "system";
  mockEnv.exec = async (_bin, args) => {
    if (args[0] === "config" && args[1] === "get" && args[2] === "herdr") {
      configCalls += 1;
      return {
        code: 0,
        stdout: JSON.stringify({ herdr: { viewer: { mode: servedMode, placement: "pane-right" } } }),
        stderr: "",
      };
    }
    if (args[0] === "session" && args[1] === "show") {
      return { code: 0, stdout: JSON.stringify(localSess), stderr: "" };
    }
    if (args[0] === "stream" && args[1] === "show") {
      return { code: 0, stdout: JSON.stringify(stLocal), stderr: "" };
    }
    return { code: 0, stdout: JSON.stringify({ items: [stLocal], unreadable: [] }), stderr: "" };
  };
  try {
    const refreshBtn = findEl(tree, "streams-refresh");
    assert.ok(refreshBtn, "Sidebar header should render Refresh button");
    refreshBtn.handlers.click({}, cx);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(configCalls, 1, "Clicking Refresh button must re-read herdr config");
    assert.equal(coordinator.herdrConfig.viewer_mode, "system");
    tree = sidebar.render(cx);
    docRow = findEl(tree, "doc-docs/plan.md");
    assert.ok(collectText(docRow).includes("↗"), "↗ should appear after Refresh reloads system mode");

    servedMode = "editor";
    const waiters = mockEnv.commandResolvers.splice(0);
    for (const resolve of waiters) resolve("refresh");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(configCalls, 2, "Delivering streams.refresh must re-read herdr config");
    assert.equal(coordinator.herdrConfig.viewer_mode, "editor");
    tree = sidebar.render(cx);
    docRow = findEl(tree, "doc-docs/plan.md");
    assert.equal(
      collectText(docRow).includes("↗"),
      false,
      "↗ should clear after streams.refresh reloads editor mode"
    );
  } finally {
    mockEnv.exec = origExec;
  }

  await sidebar.close();
  resetRuntimeStateForTest();
});
