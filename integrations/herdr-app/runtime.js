// Herdr runtime integration: coordinator singleton, view subscription waiters,
// desktop snapshot collection, layout helpers, and observation scheduling.

import {
  spaces,
  panes,
  terminals,
  agents,
  machines,
  focused,
  props,
  run,
  home,
  layout,
  window as herdrWindow,
  checking,
  exec,
  shared,
  setShared,
  nextCommand,
  notify as herdrNotify,
} from "herdr";
import {
  indexLive,
  resolveTabRenameTargets,
  resolveSpaceRenameTargets,
  runningSessionTerminals,
  StreamsCoordinator,
} from "./state.js";

let lastWindowActive = false;
let lastWindowVisible = true;
let lastScheduledObsKey = null;
let pendingMoveRequest = null;
const lastTabRenameAttempts = new Map();
const lastSpaceRenameAttempts = new Map();
let mountedSidebars = 0;
const mountedFrames = new Set();

const sidebarWaiters = new Set();
const frameWaiters = new Set();

export function queueMoveRequest(req) {
  pendingMoveRequest = req ?? null;
}

export function consumeMoveRequest() {
  const req = pendingMoveRequest;
  pendingMoveRequest = null;
  return req;
}

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter((child) => !child.hidden);
    children = [visible.find((child) => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

export function isStreamsSidebarVisible(node) {
  if (!node || node.hidden) return false;
  if (node.type === "block") {
    return node.content?.mod === "streams" && node.id !== "streams-frame";
  }
  if (node.type === "stack") {
    const active = (node.children ?? []).find((c) => c.id === node.active);
    return active ? isStreamsSidebarVisible(active) : false;
  }
  for (const child of node.children ?? []) {
    if (isStreamsSidebarVisible(child)) return true;
  }
  return false;
}

export function registerSidebarMount() {
  mountedSidebars += 1;
}

export function unregisterSidebarMount() {
  mountedSidebars = Math.max(0, mountedSidebars - 1);
}

export function registerFrameMount(view) {
  if (view) mountedFrames.add(view);
}

export function unregisterFrameMount(view) {
  if (view) mountedFrames.delete(view);
}

export function shouldHandleModCommand(view) {
  if (!view) return false;
  if (view._role === "sidebar") {
    return isSidebarDrivingObserve();
  }
  if (view._role === "frame") {
    if (isSidebarDrivingObserve()) return false;
    const focusedPane = (() => {
      try {
        return focused()?.pane ?? null;
      } catch {
        return null;
      }
    })();
    if (focusedPane && view._framePaneId === focusedPane) return true;
    const hasFocusedFrame =
      Boolean(focusedPane) &&
      [...mountedFrames].some((v) => v._framePaneId === focusedPane);
    if (hasFocusedFrame) return false;
    const firstFrame = mountedFrames.values().next().value;
    return firstFrame ? firstFrame === view : true;
  }
  return false;
}

function resolveStreamsPanelTarget(rawProps = {}) {
  const root = (() => {
    try {
      return layout();
    } catch {
      return null;
    }
  })();
  const panel = findNode(root, "panel");
  const body = findNode(root, "panel-body");
  if (!panel || !body) return null;
  const children = Array.isArray(body.children) ? body.children : [];
  const panelId =
    rawProps?.panel_id ??
    children.find((child) => child.content?.mod === "streams")?.id ??
    "streams";
  if (!children.some((child) => child.id === panelId)) return null;
  return { panel, body, panelId };
}

export function showStreamsPanel(rawProps = {}) {
  const target = resolveStreamsPanelTarget(rawProps);
  if (!target) return false;
  if (target.body.active !== target.panelId) {
    run("layout.select", { id: "panel-body", child: target.panelId });
  }
  if (target.panel.hidden) {
    run("layout.show", { id: "panel" });
  }
  return true;
}

export function toggleStreamsPanel(rawProps = {}) {
  const target = resolveStreamsPanelTarget(rawProps);
  if (!target) return false;
  if (target.panel.hidden || target.body.active !== target.panelId) {
    run("layout.select", { id: "panel-body", child: target.panelId });
    if (target.panel.hidden) {
      run("layout.show", { id: "panel" });
    }
  } else {
    run("layout.hide", { id: "panel" });
  }
  return true;
}

export function handleStreamsCommand(view, cx, command, rawProps = {}) {
  if (command !== "toggle" && command !== "refresh" && command !== "move") return false;
  if (!shouldHandleModCommand(view)) return false;
  if (command === "toggle") {
    return toggleStreamsPanel(rawProps);
  }
  if (command === "refresh") {
    scheduleObserve(view, cx, collectSnapshot(), { force: true, reloadConfig: true });
    return true;
  }
  if (command === "move") {
    const snap = collectSnapshot();
    const live = indexLive(snap, {
      sessions: coordinator.sessions,
      staleSessionKeys: coordinator.staleSessionKeys,
      lastFocusedStreamBySpace: coordinator.lastFocusedStreamBySpace,
    });
    let sessionKey = live.activeSessionKey ?? null;
    let sourceStreamKey = live.activeStreamKey ?? null;
    if (!sessionKey && view._role === "sidebar" && coordinator.previewSessionKey) {
      sessionKey = coordinator.previewSessionKey;
      sourceStreamKey =
        coordinator.sessions.get(sessionKey)?.stream ?? coordinator.previewStreamKey ?? null;
    }
    if (!sessionKey) {
      coordinator.notifyToast?.({
        title: "No enrolled Session",
        body: "Focus an enrolled Session tab to move it to another Stream.",
        level: "info",
      });
      return true;
    }
    const cached = coordinator.sessions.get(sessionKey) ?? null;
    const foreignHost = coordinator.foreignHostBadge(
      cached ?? { key: sessionKey },
      snap.activeSpace?.machine
    );
    if (foreignHost && foreignHost.state !== "online") {
      coordinator.notifyToast?.({
        title: "Session is read-only",
        body: foreignHost.tooltip || "Session host is offline.",
        level: "warning",
      });
      return true;
    }
    queueMoveRequest({
      sessionKey,
      sourceStreamKey: cached?.stream ?? sourceStreamKey,
      sessionTitle: cached?.title ?? "",
    });
    const shown = showStreamsPanel(rawProps);
    if (!shown && view._role !== "sidebar") {
      consumeMoveRequest();
      coordinator.notifyToast?.({
        title: "Streams panel unavailable",
        body: "Add the Streams sidebar panel to this layout to move Sessions.",
        level: "warning",
      });
      return false;
    }
    notifyStreamsViews("sidebar");
    if (view._role === "sidebar") {
      cx?.notify?.();
    }
    return true;
  }
  return false;
}

export function startCommandLoop(view, cx, rawProps = {}) {
  if (checking() || typeof nextCommand !== "function" || !cx?.spawn) return null;
  return cx.spawn(async (asyncCx) => {
    for (;;) {
      let cmd;
      try {
        cmd = await nextCommand();
      } catch {
        return;
      }
      if (typeof cmd !== "string" || !cmd) return;
      handleStreamsCommand(view, asyncCx, cmd, props() ?? rawProps);
    }
  });
}

export function isSidebarDrivingObserve() {
  if (mountedSidebars === 0) return false;
  try {
    return isStreamsSidebarVisible(layout());
  } catch {
    return false;
  }
}

function wakeWaiters(set) {
  if (set.size === 0) return;
  const waiters = [...set];
  set.clear();
  for (const resolve of waiters) {
    resolve();
  }
}

export function notifyStreamsViews(scope = "sidebar") {
  if (checking()) return;
  if (scope === "frame") {
    wakeWaiters(frameWaiters);
    return;
  }
  wakeWaiters(sidebarWaiters);
  if (scope === "all") {
    wakeWaiters(frameWaiters);
  }
}

export function waiterSetForRole(role) {
  return role === "sidebar" ? sidebarWaiters : frameWaiters;
}

function readSharedString(key) {
  if (checking()) return null;
  try {
    const val = shared(key);
    return typeof val === "string" ? val : null;
  } catch {
    return null;
  }
}

function readSharedObject(key) {
  if (checking()) return null;
  try {
    const val = shared(key);
    return val && typeof val === "object" && !Array.isArray(val) ? val : null;
  } catch {
    return null;
  }
}

export const coordinator = new StreamsCoordinator({
  exec: (cmd, args, opts = {}) =>
    exec(cmd, args, {
      timeout: 30000,
      ...(opts?.on ? { on: opts.on } : {}),
    }),
  publishShared: (key, value) => setShared(key, value),
  notifyToast: (n) => herdrNotify(n),
  initialPreferredView: readSharedString("streams.preferredView") ?? "session",
  initialHostScope: readSharedString("streams.hostScope") ?? "local",
  initialSpaceBindings: readSharedObject("streams.spaceBindings"),
  onPreferenceChange: (key, value) => {
    if (checking()) return;
    try {
      setShared(`streams.${key}`, value);
    } catch {
      // Non-fatal in check/test mode
    }
  },
  onSpaceBindingsChange: (bindings) => {
    if (checking()) return;
    try {
      setShared("streams.spaceBindings", bindings);
    } catch {
      // Non-fatal in check/test mode
    }
  },
  homeDir: (() => {
    try {
      return home();
    } catch {
      return null;
    }
  })(),
  notify: (scope) => {
    notifyStreamsViews(scope);
  },
});

export function syncConfiguredBin() {
  const configuredBin = props()?.streams_bin;
  if (configuredBin && coordinator.streamsBin !== configuredBin) {
    coordinator.streamsBin = configuredBin;
  }
}

export function folder(cwd, machine = null) {
  if (!cwd) return "";
  const h = coordinator.homeDirFor(machine);
  if (!h) return cwd;
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export function collectSnapshot() {
  const allSpaces = spaces();
  const activeSpace = allSpaces.find((s) => s.active) ?? null;
  const activeTab = activeSpace?.tabs?.find((t) => t.active) ?? null;
  const allPanes = panes();
  coordinator.syncOpenReferences(allPanes);
  const visibleTerminals = activeTab
    ? allPanes
        .filter((p) => p.tab === activeTab.id && p.terminal)
        .map((p) => p.terminal)
    : [];
  const liveTerminals = allPanes
    .filter((p) => p.terminal && p.program?.agent)
    .map((p) => p.terminal);
  const focus = focused();
  const focusedPane = focus?.pane ? allPanes.find((p) => p.pane === focus.pane) : null;
  const focusedTerminal =
    focusedPane?.program?.agent && focusedPane?.terminal
      ? focusedPane.terminal
      : focus?.agent ?? null;
  const allAgents = agents();
  const machineList = (() => {
    try {
      return typeof machines === "function" ? machines() : [];
    } catch {
      return [];
    }
  })();
  return {
    allSpaces,
    activeSpace,
    activeTab,
    activeTabId: activeTab?.id ?? null,
    visibleTerminals,
    liveTerminals,
    panes: allPanes,
    agents: allAgents,
    terminalList: terminals(),
    machineList,
    focusedTerminal,
  };
}

export function resetRuntimeStateForTest() {
  lastWindowActive = false;
  lastWindowVisible = true;
  lastScheduledObsKey = null;
  pendingMoveRequest = null;
  lastTabRenameAttempts.clear();
  lastSpaceRenameAttempts.clear();
  mountedSidebars = 0;
  mountedFrames.clear();
  sidebarWaiters.clear();
  frameWaiters.clear();
  coordinator.openReferences.clear();
  coordinator.spaceBindings.clear();
  coordinator._spaceBindingCreatedAt.clear();
  coordinator.launchingSessions.clear();
}

export function syncSpaceAndTabNames(snap) {
  if (!snap) return;
  const runningByTerm = runningSessionTerminals({
    ...snap,
    staleSessionKeys: coordinator.staleSessionKeys,
  });
  const isMachineReady = (machine) => coordinator.isMachineReady(machine);

  const tabTargets = resolveTabRenameTargets({
    spaces: snap.allSpaces ?? [],
    panes: snap.panes ?? [],
    runningByTerm,
    sessions: coordinator.sessions,
    tabNaming: coordinator.tabNaming,
    isMachineReady,
  });
  const neededTabIds = new Set(tabTargets.map((t) => t.tabId));
  for (const tabId of [...lastTabRenameAttempts.keys()]) {
    if (!neededTabIds.has(tabId)) lastTabRenameAttempts.delete(tabId);
  }
  for (const target of tabTargets) {
    const key = `${target.currentName}\0${target.desiredName}`;
    if (lastTabRenameAttempts.get(target.tabId) === key) continue;
    lastTabRenameAttempts.set(target.tabId, key);
    run("tab.rename", { id: target.tabId, name: target.desiredName });
  }

  const spaceTargets = resolveSpaceRenameTargets({
    spaces: snap.allSpaces ?? [],
    panes: snap.panes ?? [],
    terminalList: snap.terminalList ?? [],
    runningByTerm,
    sessions: coordinator.sessions,
    streams: coordinator.streams,
    spaceBindings: coordinator.spaceBindings,
    workspaceNaming: coordinator.workspaceNaming,
    isMachineReady,
  });
  const neededSpaceIds = new Set(spaceTargets.map((s) => s.spaceId));
  for (const spaceId of [...lastSpaceRenameAttempts.keys()]) {
    if (!neededSpaceIds.has(spaceId)) lastSpaceRenameAttempts.delete(spaceId);
  }
  for (const target of spaceTargets) {
    const key = `${target.currentName}\0${target.desiredName}`;
    if (lastSpaceRenameAttempts.get(target.spaceId) === key) continue;
    lastSpaceRenameAttempts.set(target.spaceId, key);
    run("space.rename", { id: target.spaceId, name: target.desiredName });
  }
}

export function syncActiveTabName(snap) {
  return syncSpaceAndTabNames(snap);
}

export function scheduleObserve(view, cx, snap, opts = {}) {
  if (checking()) return;
  const force = typeof opts === "boolean" ? opts : Boolean(opts?.force);
  const reloadConfig = typeof opts === "object" && Boolean(opts?.reloadConfig);
  const live = typeof opts === "object" ? opts?.live ?? null : null;
  syncConfiguredBin();
  const win = herdrWindow();
  const isWinActive = Boolean(win?.active);
  const windowActivated = isWinActive && !lastWindowActive;
  lastWindowActive = isWinActive;
  const isWinVisible = win?.visible !== false;
  const windowRevealed = isWinVisible && !lastWindowVisible;
  lastWindowVisible = isWinVisible;
  const obsKey = coordinator.peekObservationKey(snap, live);
  const stale =
    coordinator.staleFallbackMs > 0 &&
    coordinator.lastCompletedAt > 0 &&
    Date.now() - coordinator.lastCompletedAt >= coordinator.staleFallbackMs;
  if (
    !force &&
    !reloadConfig &&
    !((windowActivated || windowRevealed) && stale) &&
    obsKey === lastScheduledObsKey &&
    (coordinator.lastCompletedAt > 0 ||
      coordinator.readError ||
      coordinator.lastFailedKey !== null ||
      coordinator.inFlightKey !== null)
  ) {
    return;
  }
  lastScheduledObsKey = obsKey;
  const runObserve = async () => {
    await coordinator.observe({
      ...snap,
      force,
      reloadConfig,
      contextSynced: view._role === "sidebar",
    });
    syncActiveTabName(collectSnapshot());
  };
  if (cx?.spawn) {
    view._observeTask = cx.spawn(runObserve);
  } else {
    void runObserve();
  }
}
