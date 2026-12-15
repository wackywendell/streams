/**
 * Pure projections for the herdr-app Streams mod: label constants, record normalization,
 * indexing, grouping, sidebar views and reference presentation. No I/O and no gpui-kit / herdr
 * imports, so unit tests exercise every rule directly. `StreamsCoordinator` (state.js) owns state.
 */

export const LABEL_SESSION = "streams.session";
export const LABEL_STREAM = "streams.stream";
export const LABEL_SAVED = "streams.saved";
export const LABEL_REPORT_ERROR = "streams.report_error";
export const LABEL_HERDR_SPACE = "herdr.space";
export const LABEL_HERDR_TAB = "herdr.tab";
export const SHARED_TERMINAL_MARKS_KEY = "terminal.marks";

export const SESSION_STATUSES = ["active", "waiting", "blocked", "parked", "done", "closed"];

export const STALE_FALLBACK_MS = 5 * 60 * 1000;
export const MAX_NATIVE_VIEW_BYTES = 400_000;

export const HOST_STREAM_LIST_FIELDS = "key,title,goal,status,active_sessions,total_sessions,last_activity_ms";

const ROLE_ORDER = {
  deliverable: 0,
  dependency: 1,
  brief: 2,
  background: 3,
};

/** Extract plain text from a format-6 Title/Goal/TextPair object or a plain string. */
export function textOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.text === "string") return value.text;
  return "";
}

/** Extract short text (falling back to full text) from a format-6 Goal/TextPair object or string. */
export function shortOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (typeof value.short === "string" && value.short.length > 0) return value.short;
    if (typeof value.text === "string") return value.text;
  }
  return "";
}

/** Normalize a format-6 Stream record (from `stream show` or `stream list`) into a consistent shape. */
export function normalizeStream(raw) {
  if (!raw || typeof raw !== "object") return null;
  const key =
    typeof raw.key === "string"
      ? raw.key
      : raw.host_id && raw.id
        ? `${raw.host_id}/${raw.id}`
        : "";
  const id = typeof raw.id === "string" ? raw.id : key.includes("/") ? key.split("/").slice(1).join("/") : key;
  const hostId = typeof raw.host_id === "string" ? raw.host_id : key.includes("/") ? key.split("/")[0] : "";
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions
        .map((s) =>
          s && typeof s === "object"
            ? normalizeSession({
                ...s,
                host_id: s.host_id || hostId,
                stream_id: s.stream_id || id,
              })
            : null
        )
        .filter(Boolean)
    : [];
  const activeSessions = sessions.filter(
    (s) => s.status === "active" || s.status === "waiting" || s.status === "blocked"
  ).length;
  return {
    key,
    id,
    host_id: hostId,
    title: textOf(raw.title),
    title_manual: Boolean(raw.title?.manual),
    goal: raw.goal ? textOf(raw.goal) : null,
    goal_short: raw.goal ? shortOf(raw.goal) : null,
    status: raw.status ?? "parked",
    sessions,
    active_sessions: typeof raw.active_sessions === "number" ? raw.active_sessions : activeSessions,
    total_sessions: typeof raw.total_sessions === "number" ? raw.total_sessions : sessions.length,
    unreadable: Array.isArray(raw.unreadable) ? raw.unreadable : [],
    last_activity_ms: raw.last_activity_ms ?? raw.updated_at_ms ?? 0,
    updated_at_ms: raw.updated_at_ms ?? raw.last_activity_ms ?? 0,
    revision: raw.revision ?? 0,
  };
}

/** Subtitle for a Session row in the Stream roster: actionable next step first, falling back to recap. */
export function sessionRowSubtitle(session) {
  if (!session) return "";
  return session.next_short || session.recap_short || "";
}

/**
 * Normalize a format-6 Session record (from `session show`, `session list`, or `stream.sessions`).
 * Omitted `recap`/`next` keys stay `undefined` so summary upserts preserve cached detail fields
 * without confusing an omitted projection with an explicit `null` clear.
 */
export function normalizeSession(raw) {
  if (!raw || typeof raw !== "object") return null;
  const key =
    typeof raw.key === "string"
      ? raw.key
      : raw.host_id && raw.harness && raw.id
        ? `${raw.host_id}/${raw.harness}/${raw.id}`
        : "";
  const parts = key.split("/");
  const hostId = typeof raw.host_id === "string" ? raw.host_id : parts.length === 3 ? parts[0] : "";
  const harness = typeof raw.harness === "string" ? raw.harness : parts.length === 3 ? parts[1] : "";
  const id = typeof raw.id === "string" ? raw.id : parts.length === 3 ? parts[2] : key;
  const streamId = typeof raw.stream_id === "string" ? raw.stream_id : "";
  const streamKey = hostId && streamId ? `${hostId}/${streamId}` : streamId;
  const hasRecap = Object.hasOwn(raw, "recap") && raw.recap !== undefined;
  const hasNext = Object.hasOwn(raw, "next") && raw.next !== undefined;
  return {
    key,
    host_id: hostId,
    harness,
    id,
    stream_id: streamId,
    stream: streamKey,
    title: textOf(raw.title),
    title_manual: Boolean(raw.title?.manual),
    status: raw.status ?? "parked",
    recap: hasRecap ? (raw.recap ? textOf(raw.recap) : null) : undefined,
    recap_short: hasRecap ? (raw.recap ? shortOf(raw.recap) : null) : undefined,
    next: hasNext ? (raw.next ? textOf(raw.next) : null) : undefined,
    next_short: hasNext ? (raw.next ? shortOf(raw.next) : null) : undefined,
    directory: raw.directory ?? null,
    references: raw.references && typeof raw.references === "object" ? raw.references : {},
    artifacts: raw.artifacts && typeof raw.artifacts === "object" ? raw.artifacts : {},
    document_files: raw.document_files && typeof raw.document_files === "object" ? raw.document_files : {},
    updated_at_ms: raw.updated_at_ms ?? 0,
    revision: raw.revision ?? 0,
  };
}

/**
 * Determine whether an enrolled session is actually live in its terminal/pane,
 * surfacing "offline" when an active/waiting record no longer has a live agent.
 */
export function effectiveSessionStatus(session, { pane = null, terminal = null, agent = null } = {}) {
  if (!session) return "unknown";
  const status = session.status;
  if (status === "done" || status === "parked" || status === "closed") return status;
  if (terminal?.state && terminal.state !== "live") return "offline";
  if (pane?.program && !pane.program.agent && !agent) return "offline";
  return status;
}

/**
 * The short sidebar notice for records a listing or Stream view could not read: one entry per
 * record with the repair Streams chose for its kind. Null when every record was read.
 */
export function unreadableNotice(unreadable) {
  if (!Array.isArray(unreadable) || unreadable.length === 0) return null;
  const count = unreadable.length;
  return {
    title: `${count} unreadable record${count === 1 ? " is" : "s are"} not shown`,
    records: unreadable.map((record) => ({
      label: `${record.path}: ${record.cause}`,
      repair: record.repair,
    })),
  };
}

/**
 * What the host Stream list says when it shows no rows, or null when it shows some. A failed
 * listing names its error; otherwise the message says whether a filter, unreadable records or
 * an empty catalog left the list empty.
 */
export function hostStreamsEmptyMessage({
  error,
  streams,
  shown,
  unreadable,
  scope = "local",
  loaded = true,
}) {
  if (shown.length > 0) return null;
  if (error) return `Streams are unavailable: ${error}`;
  if (!loaded) return "Loading Streams…";
  if (streams.length > 0) return "No matching Streams.";
  if (scope === "all") {
    if (unreadable.length > 0) return "No readable Streams in the catalog.";
    return "No Streams in the catalog.";
  }
  if (unreadable.length > 0) return "No readable Streams on this host.";
  return "No Streams on this host.";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Format a compact relative age ("now", "12m", "3h", "2d", or "Nov 16").
 */
export function formatRelativeAge(ms, now = Date.now()) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  const diff = Math.max(0, now - ms);
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  const d = new Date(ms);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/**
 * Parse a terminal object or address string into `{ address, machine, localId }`.
 * Local terminals return `machine: null` and `address === localId` (e.g. `"t1"`).
 * Remote terminals return `machine: "retriever"`, `localId: "t8p"`, `address: "retriever/t8p"`.
 */
export function parseTerminalAddress(term) {
  if (!term) return null;
  if (typeof term === "string") {
    const addr = term.trim();
    if (addr.length === 0) return null;
    const slash = addr.indexOf("/");
    if (slash === -1) {
      return { address: addr, machine: null, localId: addr };
    }
    const machine = addr.slice(0, slash);
    const localId = addr.slice(slash + 1);
    if (!machine || !localId) return null;
    return { address: addr, machine, localId };
  }
  const rawAddr = term.address ?? term.id;
  if (typeof rawAddr !== "string" || rawAddr.trim().length === 0) return null;
  const trimmed = rawAddr.trim();
  const explicitMachine =
    typeof term.machine === "string" && term.machine.trim().length > 0
      ? term.machine.trim()
      : null;
  const slash = trimmed.indexOf("/");
  if (slash !== -1) {
    const machine = trimmed.slice(0, slash);
    const localId = trimmed.slice(slash + 1);
    if (!machine || !localId) return null;
    return { address: trimmed, machine, localId };
  }
  if (explicitMachine) {
    return {
      address: `${explicitMachine}/${trimmed}`,
      machine: explicitMachine,
      localId: trimmed,
    };
  }
  return { address: trimmed, machine: null, localId: trimmed };
}

/** Extract the owning Streams host_id prefix from a Stream or Session key. */
export function recordHostId(key) {
  if (typeof key !== "string" || key.length === 0) return null;
  const slash = key.indexOf("/");
  if (slash <= 0) return null;
  return key.slice(0, slash);
}

/** Qualify a raw remote space/tab/pane/terminal ID with `<machine>/` for desktop herdr-app APIs. */
export function qualifyForMachine(id, machine = null) {
  if (typeof id !== "string" || id.length === 0) return id ?? null;
  if (!machine) return id;
  return id.includes("/") ? id : `${machine}/${id}`;
}

/** Strip a leading `<machine>/` prefix so remote `hc` labels stay unqualified. */
export function unqualifyForMachine(id, machine = null) {
  if (typeof id !== "string" || id.length === 0) return id ?? null;
  if (!machine) return id;
  const prefix = `${machine}/`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

export const OPENABLE_HARNESSES = new Set(["pi", "agy"]);

function normalizeHarnessFromAgentKind(kind) {
  if (typeof kind !== "string") return null;
  const lower = kind.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "pi") return "pi";
  if (lower === "antigravity" || lower === "agy") return "agy";
  if (lower === "claude" || lower === "claude-code") return "claude";
  if (lower === "codex") return "codex";
  return lower;
}

function harnessFromSessionKey(sessionKey) {
  if (typeof sessionKey !== "string") return null;
  const parts = sessionKey.trim().split("/");
  if (parts.length === 3 && parts[1]) return parts[1].toLowerCase();
  if (parts.length === 2 && parts[0]) return parts[0].toLowerCase();
  return null;
}

function isLiveEnrolledTerminal(term, pane, ag, sessionKey) {
  if (!term || (term.state && term.state !== "live")) return false;
  const explicitKind =
    (typeof ag?.app === "string" && ag.app) ||
    (typeof ag?.program?.key === "string" && ag.program.key) ||
    (typeof ag?.agent === "string" && ag.agent) ||
    (typeof pane?.app === "string" && pane.app) ||
    (typeof pane?.program?.key === "string" && pane.program.key) ||
    (typeof pane?.program?.agent === "string" && pane.program.agent) ||
    (typeof term?.app === "string" && term.app) ||
    (typeof term?.program?.key === "string" && term.program.key) ||
    (typeof term?.agent === "string" && term.agent) ||
    null;
  const hasAgentBool = Boolean(
    ag?.program?.agent === true ||
      pane?.program?.agent === true ||
      term?.program?.agent === true
  );
  if (!explicitKind) return hasAgentBool;
  const liveHarness = normalizeHarnessFromAgentKind(explicitKind);
  if (!liveHarness || !OPENABLE_HARNESSES.has(liveHarness)) return false;
  const sessionHarness = harnessFromSessionKey(sessionKey);
  return !sessionHarness || sessionHarness === liveHarness;
}

/**
 * Build a map of terminalKey -> sessionKey for local and remote terminals that carry a non-empty
 * `streams.session` label AND have a matching live agent reported by Herdr.
 */
export function runningSessionTerminals({
  terminalList = [],
  panes = [],
  agents = [],
  staleSessionKeys = null,
} = {}) {
  const paneByTerm = new Map();
  for (const pane of panes ?? []) {
    if (pane?.terminal) paneByTerm.set(pane.terminal, pane);
  }
  const agentByTerm = new Map();
  for (const ag of agents ?? []) {
    const addr = ag?.address ?? ag?.terminal;
    if (addr) agentByTerm.set(addr, ag);
  }

  const running = new Map();
  for (const term of terminalList ?? []) {
    const parsed = parseTerminalAddress(term);
    if (!parsed) continue;
    const addr = parsed.address;
    const sessionKey = term.labels?.[LABEL_SESSION];
    if (typeof sessionKey !== "string" || sessionKey.trim().length === 0) continue;
    const trimmed = sessionKey.trim();
    if (!isLiveEnrolledTerminal(term, paneByTerm.get(addr), agentByTerm.get(addr), trimmed)) continue;
    if (staleSessionKeys?.has?.(trimmed)) continue;
    running.set(addr, trimmed);
  }
  return running;
}

function isInteractiveShell(pane, term) {
  return Boolean(pane?.program?.shell === true || term?.program?.shell === true);
}

/**
 * Return true when `argv` is a `streams [session] resume <sessionKey>` invocation.
 */
export function isResumeArgvForSession(argv, sessionKey) {
  if (!Array.isArray(argv) || !sessionKey || argv.length < 3) return false;
  const bin = typeof argv[0] === "string" ? argv[0].trim() : "";
  const base = bin.includes("/") ? bin.slice(bin.lastIndexOf("/") + 1) : bin;
  if (base !== "streams") return false;
  if (argv.at(-1) !== sessionKey) return false;
  if (argv.length >= 4 && argv.at(-3) === "session" && argv.at(-2) === "resume") return true;
  if (argv.length >= 3 && argv.at(-2) === "resume") return true;
  return false;
}

function isLiveTerminalForSession(term, pane, ag, sessionKey) {
  if (!term || (term.state && term.state !== "live")) return false;
  if (isInteractiveShell(pane, term)) return false;
  const labels = term.labels;
  if (labels && Object.hasOwn(labels, LABEL_SESSION)) {
    const raw = labels[LABEL_SESSION];
    return typeof raw === "string" && raw.trim() === sessionKey;
  }
  const hasLiveAgent = Boolean(
    ag?.app ||
      ag?.program?.agent === true ||
      pane?.app ||
      pane?.program?.agent === true ||
      term?.app ||
      term?.program?.agent === true
  );
  if (hasLiveAgent) return false;
  return isResumeArgvForSession(term.argv, sessionKey);
}

/**
 * Find an existing live enrolled pane OR a live launching terminal for `sessionKey` so repeated
 * Resume clicks focus the existing pane instead of spawning duplicates while an agent boots.
 */
export function findActiveOrLaunchingSessionTarget({
  sessionKey,
  targetMachine = null,
  panes = [],
  terminalList = [],
  agents = [],
  trackedLaunch = null,
} = {}) {
  if (!sessionKey) return null;
  const enrolled = findLivePaneForSession({ sessionKey, panes, terminalList, agents });
  if (enrolled) {
    return {
      kind: "enrolled",
      pane: enrolled.pane ?? null,
      terminal: enrolled.terminal ?? null,
      tab: enrolled.tab ?? null,
    };
  }

  const paneByTerm = new Map();
  for (const pane of panes ?? []) {
    const addr = parseTerminalAddress(pane?.terminal ?? pane?.content?.terminal)?.address;
    if (addr && !paneByTerm.has(addr)) paneByTerm.set(addr, pane);
  }
  const agentByTerm = new Map();
  for (const ag of agents ?? []) {
    const addr = parseTerminalAddress(ag?.address ?? ag?.terminal)?.address;
    if (addr && !agentByTerm.has(addr)) agentByTerm.set(addr, ag);
  }
  const termByAddr = new Map();
  for (const term of terminalList ?? []) {
    const parsed = parseTerminalAddress(term);
    if (parsed) termByAddr.set(parsed.address, term);
  }

  if (trackedLaunch?.terminal) {
    const addr = parseTerminalAddress(trackedLaunch.terminal)?.address ?? trackedLaunch.terminal;
    const term = termByAddr.get(addr);
    if (term) {
      if (isLiveTerminalForSession(term, paneByTerm.get(addr), agentByTerm.get(addr), sessionKey)) {
        const pane = paneByTerm.get(addr);
        return {
          kind: "launching",
          pane: pane?.pane ?? trackedLaunch.pane ?? null,
          terminal: addr,
          tab: pane?.tab ?? trackedLaunch.tab ?? null,
        };
      }
    } else if (!trackedLaunch.seenInTerminals) {
      return {
        kind: "launching",
        pane: trackedLaunch.pane ?? null,
        terminal: addr,
        tab: trackedLaunch.tab ?? null,
      };
    }
  }

  const machine = targetMachine ?? null;
  for (const term of terminalList ?? []) {
    const parsed = parseTerminalAddress(term);
    if (!parsed || parsed.machine !== machine) continue;
    const addr = parsed.address;
    if (!isLiveTerminalForSession(term, paneByTerm.get(addr), agentByTerm.get(addr), sessionKey)) {
      continue;
    }
    const pane = paneByTerm.get(addr);
    return {
      kind: "launching",
      pane: pane?.pane ?? null,
      terminal: addr,
      tab: pane?.tab ?? null,
    };
  }
  return null;
}

function normalizePath(pathStr) {
  if (typeof pathStr !== "string") return null;
  const trimmed = pathStr.trim();
  if (!trimmed) return null;
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function pathMatchesDirectory(candidatePath, sessionCwd, sessionRepoRoot) {
  const normCandidate = normalizePath(candidatePath);
  if (!normCandidate) return false;
  const normCwd = normalizePath(sessionCwd);
  if (normCwd && normCandidate === normCwd) return true;
  const normRepo = normalizePath(sessionRepoRoot);
  if (normRepo) {
    if (normCandidate === normRepo || normCandidate.startsWith(`${normRepo}/`)) return true;
  }
  return false;
}

/**
 * True when two known directory paths do not match and neither is an ancestor of the other.
 */
export function foldersDiffer(spaceFolder, sessionDir) {
  const normSpace = normalizePath(spaceFolder);
  const normSession = normalizePath(sessionDir);
  if (!normSpace || !normSession) return false;
  if (normSpace === normSession) return false;
  if (normSession.startsWith(`${normSpace}/`) || normSpace.startsWith(`${normSession}/`)) {
    return false;
  }
  return true;
}

/**
 * Single-pass map of live Herdr Spaces to enrolled Streams on `targetMachine`, plus the
 * primary live Space for each Stream (preferring explicit bindings, then single-Stream Spaces,
 * then multi-Stream Spaces).
 */
export function resolveStreamSpaceMap({
  spaces = [],
  panes = [],
  terminalList = [],
  agents = [],
  sessions = null,
  spaceBindings = null,
  targetMachine = null,
} = {}) {
  const machine = targetMachine ?? null;
  const liveSpaces = (spaces ?? []).filter((s) => s?.id && (s.machine ?? null) === machine);
  const spaceById = new Map(liveSpaces.map((s) => [s.id, s]));
  const tabToSpace = new Map();
  for (const space of liveSpaces) {
    for (const tab of space.tabs ?? []) {
      const tabId = typeof tab === "string" ? tab : tab?.id;
      if (tabId) tabToSpace.set(tabId, space.id);
    }
  }

  const termByAddr = new Map();
  for (const term of terminalList ?? []) {
    const parsed = parseTerminalAddress(term);
    if (parsed && parsed.machine === machine) termByAddr.set(parsed.address, term);
  }

  const paneByTerm = new Map();
  for (const pane of panes ?? []) {
    if (!pane) continue;
    const addr = parseTerminalAddress(pane.terminal ?? pane.content?.terminal)?.address;
    if (addr && !paneByTerm.has(addr)) paneByTerm.set(addr, pane);
  }

  const runningByTerm = runningSessionTerminals({ terminalList, panes, agents });
  const streamsBySpace = new Map();
  const recordSpaceStream = (spaceId, stKey) => {
    if (!spaceId || !stKey || !spaceById.has(spaceId)) return;
    let set = streamsBySpace.get(spaceId);
    if (!set) {
      set = new Set();
      streamsBySpace.set(spaceId, set);
    }
    set.add(stKey);
  };

  for (const [addr, term] of termByAddr) {
    if (term.state && term.state !== "live") continue;
    const pane = paneByTerm.get(addr);
    if (isInteractiveShell(pane, term)) continue;
    const sk = runningByTerm.get(addr) ?? term.labels?.[LABEL_SESSION]?.trim() ?? null;
    const stKey =
      (sk ? sessions?.get?.(sk)?.stream : null) ?? term.labels?.[LABEL_STREAM]?.trim() ?? null;
    if (!stKey) continue;
    const paneSpaceId = pane?.tab ? tabToSpace.get(pane.tab) : null;
    const labelSpaceRaw = term.labels?.[LABEL_HERDR_SPACE]?.trim() ?? null;
    const spaceId =
      paneSpaceId ?? (labelSpaceRaw ? qualifyForMachine(labelSpaceRaw, machine) : null);
    recordSpaceStream(spaceId, stKey);
  }

  const toSummary = (space) => ({
    id: space.id,
    name: space.name ?? "",
    folder: space.folder ?? null,
    isShared: (streamsBySpace.get(space.id)?.size ?? 0) > 1,
  });

  const spaceByStream = new Map();
  if (spaceBindings) {
    const entries =
      spaceBindings instanceof Map ? spaceBindings.entries() : Object.entries(spaceBindings);
    for (const [spaceId, boundStream] of entries) {
      if (boundStream && !spaceByStream.has(boundStream) && spaceById.has(spaceId)) {
        spaceByStream.set(boundStream, toSummary(spaceById.get(spaceId)));
      }
    }
  }

  // Prefer single-Stream Spaces over multi-Stream Spaces.
  for (const space of liveSpaces) {
    const stSet = streamsBySpace.get(space.id);
    if (!stSet || stSet.size !== 1) continue;
    const onlyStream = stSet.values().next().value;
    if (onlyStream && !spaceByStream.has(onlyStream)) {
      spaceByStream.set(onlyStream, toSummary(space));
    }
  }
  for (const space of liveSpaces) {
    const stSet = streamsBySpace.get(space.id);
    if (!stSet || stSet.size <= 1) continue;
    for (const stKey of stSet) {
      if (!spaceByStream.has(stKey)) {
        spaceByStream.set(stKey, toSummary(space));
      }
    }
  }

  return { spaceById, tabToSpace, streamsBySpace, spaceByStream };
}

/**
 * Determine whether a live Session's tab is sitting outside its Stream's live Space or
 * sharing a Space with another Stream. Returns null when the Session is not live or already
 * occupies a clean single-Stream Space for its Stream.
 */
export function resolveSessionSpaceStatus({
  sessionKey,
  streamKey,
  sessionDirectory = null,
  spaces = [],
  panes = [],
  terminalList = [],
  agents = [],
  sessions = null,
  spaceBindings = null,
  targetMachine = null,
} = {}) {
  if (!sessionKey || !streamKey) return null;
  const liveMatch = findLivePaneForSession({ sessionKey, panes, terminalList, agents });
  if (!liveMatch?.tab) return null;

  const { spaceById, tabToSpace, streamsBySpace, spaceByStream } = resolveStreamSpaceMap({
    spaces,
    panes,
    terminalList,
    agents,
    sessions,
    spaceBindings,
    targetMachine,
  });

  const currentSpaceId = tabToSpace.get(liveMatch.tab) ?? null;
  const currentSpace = currentSpaceId ? spaceById.get(currentSpaceId) ?? null : null;
  if (!currentSpace) return null;

  const paneObj = (panes ?? []).find((p) => p?.pane === liveMatch.pane) ?? null;
  const sessionDir =
    paneObj?.cwd ?? sessionDirectory ?? sessions?.get?.(sessionKey)?.directory ?? null;

  const currentStreams = streamsBySpace.get(currentSpace.id) ?? new Set();
  const bindingFor = (spaceId) => {
    if (!spaceBindings || !spaceId) return null;
    if (spaceBindings instanceof Map) return spaceBindings.get(spaceId) ?? null;
    return typeof spaceBindings[spaceId] === "string" ? spaceBindings[spaceId] : null;
  };
  const currentBoundStream = bindingFor(currentSpace.id);
  const otherStreamCount = [...currentStreams].filter((k) => k !== streamKey).length;
  const isSharedSpace =
    otherStreamCount > 0 || (Boolean(currentBoundStream) && currentBoundStream !== streamKey);

  const primarySpace = spaceByStream.get(streamKey) ?? null;
  let targetSpace = primarySpace && primarySpace.id !== currentSpace.id ? primarySpace : null;
  if (!targetSpace) {
    // Also detect when the same Stream is split across two dedicated single-Stream Spaces.
    for (const space of spaceById.values()) {
      if (space.id === currentSpace.id) continue;
      const stSet = streamsBySpace.get(space.id);
      if (stSet && stSet.size === 1 && stSet.has(streamKey)) {
        targetSpace = {
          id: space.id,
          name: space.name ?? "",
          folder: space.folder ?? null,
        };
        break;
      }
    }
  }
  const currentSummary = {
    id: currentSpace.id,
    name: currentSpace.name ?? "",
    folder: currentSpace.folder ?? null,
  };
  if (targetSpace) {
    return {
      kind: "other-space",
      currentSpace: currentSummary,
      targetSpace: {
        id: targetSpace.id,
        name: targetSpace.name ?? "",
        folder: targetSpace.folder ?? null,
      },
      isSharedSpace,
      otherStreamCount,
      foldersDiffer: foldersDiffer(targetSpace.folder, sessionDir),
      sessionDir,
    };
  }
  if (isSharedSpace) {
    return {
      kind: "shared-space",
      currentSpace: currentSummary,
      targetSpace: null,
      isSharedSpace: true,
      otherStreamCount,
      foldersDiffer: false,
      sessionDir,
    };
  }
  return null;
}

/**
 * Find the unqualified space key for `streamKey` from the `herdr.space` label of any terminal
 * on `machine` (`null` for local) labelled `streams.stream=<streamKey>`. Returns null when none exists.
 */
export function findSpaceForStream(terminalList, streamKey, machine = null) {
  if (!streamKey || !Array.isArray(terminalList)) return null;
  const targetMachine = machine ?? null;
  for (const term of terminalList) {
    const parsed = parseTerminalAddress(term);
    if (!parsed || parsed.machine !== targetMachine) continue;
    if (term.state && term.state !== "live") continue;
    if (term.labels?.[LABEL_STREAM] !== streamKey) continue;
    const space = term.labels?.[LABEL_HERDR_SPACE];
    if (typeof space === "string" && space.trim().length > 0) {
      return unqualifyForMachine(space.trim(), targetMachine);
    }
  }
  return null;
}

/**
 * Resolve the desktop-qualified Space ID where a resumed Session for `streamKey` should open:
 *   1. A live Space explicitly bound to `streamKey` in `spaceBindings`
 *   2. A live Space on `targetMachine` already holding a live terminal for `streamKey`
 *      (preferring a single-Stream Space when multiple match)
 *   3. A live Space on `targetMachine` whose name matches `streamTitle` and whose folder
 *      matches `sessionCwd` or `sessionRepoRoot` (and not occupied by another Stream)
 *   4. Otherwise null (caller creates a new Space via `space.new`).
 */
export function findTargetSpaceForStream({
  streamKey,
  streamTitle = "",
  sessionCwd = null,
  sessionRepoRoot = null,
  targetMachine = null,
  spaces = [],
  panes = [],
  terminalList = [],
  agents = [],
  sessions = null,
  spaceBindings = null,
} = {}) {
  if (!streamKey) return null;
  const machine = targetMachine ?? null;
  const liveSpaces = (spaces ?? []).filter((s) => s?.id && (s.machine ?? null) === machine);
  const liveSpaceById = new Map(liveSpaces.map((s) => [s.id, s]));

  // 1. Explicit Space binding (created by Streams via `space.new`).
  if (spaceBindings) {
    const entries =
      spaceBindings instanceof Map ? spaceBindings.entries() : Object.entries(spaceBindings);
    for (const [spaceId, boundStream] of entries) {
      if (boundStream === streamKey && liveSpaceById.has(spaceId)) {
        return spaceId;
      }
    }
  }

  // Fallback when caller has no `spaces()` snapshot (e.g. headless test with only `terminalList`).
  if (liveSpaces.length === 0) {
    const fromLabel = findSpaceForStream(terminalList, streamKey, machine);
    return fromLabel ? qualifyForMachine(fromLabel, machine) : null;
  }

  const tabToSpace = new Map();
  for (const space of liveSpaces) {
    for (const tab of space.tabs ?? []) {
      const tabId = typeof tab === "string" ? tab : tab?.id;
      if (tabId) tabToSpace.set(tabId, space.id);
    }
  }
  const termByAddr = new Map();
  for (const term of terminalList ?? []) {
    const parsed = parseTerminalAddress(term);
    if (parsed && parsed.machine === machine) termByAddr.set(parsed.address, term);
  }
  const paneByTerm = new Map();
  const panesBySpace = new Map();
  for (const pane of panes ?? []) {
    if (!pane) continue;
    const addr = parseTerminalAddress(pane.terminal ?? pane.content?.terminal)?.address;
    if (addr && !paneByTerm.has(addr)) paneByTerm.set(addr, pane);
    const spaceId = pane.tab ? tabToSpace.get(pane.tab) : null;
    if (spaceId) {
      const list = panesBySpace.get(spaceId) ?? [];
      list.push(pane);
      panesBySpace.set(spaceId, list);
    }
  }

  const runningByTerm = runningSessionTerminals({ terminalList, panes, agents });
  const streamsBySpace = new Map();
  const recordSpaceStream = (spaceId, stKey) => {
    if (!spaceId || !stKey || !liveSpaceById.has(spaceId)) return;
    let set = streamsBySpace.get(spaceId);
    if (!set) {
      set = new Set();
      streamsBySpace.set(spaceId, set);
    }
    set.add(stKey);
  };

  for (const [addr, term] of termByAddr) {
    if (term.state && term.state !== "live") continue;
    const pane = paneByTerm.get(addr);
    if (isInteractiveShell(pane, term)) continue;
    const sk = runningByTerm.get(addr) ?? term.labels?.[LABEL_SESSION]?.trim() ?? null;
    const stKey =
      (sk ? sessions?.get?.(sk)?.stream : null) ?? term.labels?.[LABEL_STREAM]?.trim() ?? null;
    if (!stKey) continue;
    const paneSpaceId = pane?.tab ? tabToSpace.get(pane.tab) : null;
    const labelSpaceRaw = term.labels?.[LABEL_HERDR_SPACE]?.trim() ?? null;
    const spaceId =
      paneSpaceId ?? (labelSpaceRaw ? qualifyForMachine(labelSpaceRaw, machine) : null);
    recordSpaceStream(spaceId, stKey);
  }

  // 2. Existing Space with a live terminal for this Stream (preferring single-Stream Spaces).
  let firstMultiMatch = null;
  for (const space of liveSpaces) {
    const stSet = streamsBySpace.get(space.id);
    if (!stSet || !stSet.has(streamKey)) continue;
    if (stSet.size === 1) return space.id;
    if (!firstMultiMatch) firstMultiMatch = space.id;
  }
  if (firstMultiMatch) return firstMultiMatch;

  // 3. Name + dir/repo match (excluding Spaces occupied by other Streams).
  const targetName = typeof streamTitle === "string" ? streamTitle.trim().toLowerCase() : "";
  if (targetName && (sessionCwd || sessionRepoRoot)) {
    for (const space of liveSpaces) {
      const stSet = streamsBySpace.get(space.id);
      if (stSet && stSet.size > 0 && !stSet.has(streamKey)) continue;
      if ((space.name ?? "").trim().toLowerCase() !== targetName) continue;
      const spaceFolders = [space.folder];
      for (const pane of panesBySpace.get(space.id) ?? []) {
        if (pane.cwd) spaceFolders.push(pane.cwd);
      }
      if (spaceFolders.some((f) => pathMatchesDirectory(f, sessionCwd, sessionRepoRoot))) {
        return space.id;
      }
    }
  }

  return null;
}

/**
 * Single synchronous pass over a Herdr desktop snapshot, computing every live lookup needed
 * by `renderFrame`, `renderSidebar`, `resolveSidebarView`, and background fetchers.
 */
export function indexLive(
  snap = {},
  { sessions = null, staleSessionKeys = null, lastFocusedStreamBySpace = null } = {}
) {
  const {
    allSpaces = null,
    spaces = [],
    activeSpace = null,
    activeTab = null,
    activeTabId = activeTab?.id ?? null,
    visibleTerminals = [],
    focusedTerminal = null,
    terminalList = [],
    panes = [],
    agents = [],
  } = snap ?? {};
  const spaceList = allSpaces ?? spaces ?? [];

  const termByAddr = new Map();
  const savedTokensByTerm = new Map();
  for (const term of terminalList ?? []) {
    const parsed = parseTerminalAddress(term);
    if (!parsed) continue;
    termByAddr.set(parsed.address, term);
    const tok = term.labels?.[LABEL_SAVED];
    if (typeof tok === "string" && tok.length > 0) {
      savedTokensByTerm.set(parsed.address, tok);
    }
  }

  const paneByTerm = new Map();
  const panesByTab = new Map();
  for (const pane of panes ?? []) {
    if (!pane) continue;
    const addr = parseTerminalAddress(pane.terminal ?? pane.content?.terminal)?.address;
    if (addr && !paneByTerm.has(addr)) paneByTerm.set(addr, pane);
    if (pane.tab) {
      const list = panesByTab.get(pane.tab) ?? [];
      list.push(pane);
      panesByTab.set(pane.tab, list);
    }
  }

  const agentByAddr = new Map();
  for (const agent of agents ?? []) {
    const addr = parseTerminalAddress(agent?.address)?.address;
    if (addr && !agentByAddr.has(addr)) agentByAddr.set(addr, agent);
  }

  const runningByTerm = runningSessionTerminals({
    terminalList,
    panes,
    agents,
    staleSessionKeys,
  });

  const streamKeyForTerm = (addr, sessionKey) => {
    const cachedStream = sessionKey ? sessions?.get?.(sessionKey)?.stream : null;
    if (cachedStream) return cachedStream;
    const label = termByAddr.get(addr)?.labels?.[LABEL_STREAM];
    return typeof label === "string" && label.trim() ? label.trim() : null;
  };

  const paneBySession = new Map();
  const agentSinceBySession = new Map();
  const openCountByStream = new Map();
  const liveSessionKeys = new Set();
  for (const [addr, sessionKey] of runningByTerm) {
    liveSessionKeys.add(sessionKey);
    const agent = agentByAddr.get(addr) ?? null;
    const agentSince =
      typeof agent?.since === "number" && Number.isFinite(agent.since) && agent.since > 0
        ? agent.since
        : null;
    if (agentSince !== null) {
      const prevSince = agentSinceBySession.get(sessionKey) ?? 0;
      if (agentSince > prevSince) agentSinceBySession.set(sessionKey, agentSince);
    }
    const pane = paneByTerm.get(addr);
    if (pane && !paneBySession.has(sessionKey)) {
      paneBySession.set(sessionKey, {
        pane: pane.pane,
        terminal: addr,
        tab: pane.tab ?? null,
        agentSince,
      });
    }
    const streamKey = streamKeyForTerm(addr, sessionKey);
    if (streamKey) {
      openCountByStream.set(streamKey, (openCountByStream.get(streamKey) ?? 0) + 1);
    }
  }

  const visible = tabTerminals(visibleTerminals);
  let activeTerm = null;
  if (focusedTerminal && visible.includes(focusedTerminal) && runningByTerm.has(focusedTerminal)) {
    activeTerm = focusedTerminal;
  } else {
    for (const addr of visible) {
      if (runningByTerm.has(addr)) {
        activeTerm = addr;
        break;
      }
    }
  }
  const activeSessionKey = activeTerm ? runningByTerm.get(activeTerm) ?? null : null;
  const activeStreamKey = activeTerm ? streamKeyForTerm(activeTerm, activeSessionKey) : null;

  let activeReportError = null;
  const errorCheckOrder = [];
  if (focusedTerminal && visible.includes(focusedTerminal)) errorCheckOrder.push(focusedTerminal);
  if (activeTerm && !errorCheckOrder.includes(activeTerm)) errorCheckOrder.push(activeTerm);
  for (const addr of visible) {
    if (!errorCheckOrder.includes(addr)) errorCheckOrder.push(addr);
  }
  for (const addr of errorCheckOrder) {
    const term = termByAddr.get(addr);
    if (!term || (term.state && term.state !== "live")) continue;
    const rawError = term.labels?.[LABEL_REPORT_ERROR];
    if (typeof rawError === "string" && rawError.trim().length > 0) {
      activeReportError = { terminal: addr, message: rawError.trim() };
      break;
    }
  }

  let spaceStreamKey = null;
  if (
    activeSpace &&
    Array.isArray(activeSpace.tabs) &&
    activeSpace.tabs.length > 0 &&
    runningByTerm.size > 0
  ) {
    const liveSpaceStreams = new Set();
    for (const tab of activeSpace.tabs) {
      const tabId = typeof tab === "string" ? tab : tab?.id;
      if (!tabId) continue;
      for (const pane of panesByTab.get(tabId) ?? []) {
        const addr = parseTerminalAddress(pane.terminal ?? pane.content?.terminal)?.address;
        if (!addr || !runningByTerm.has(addr)) continue;
        const sk = streamKeyForTerm(addr, runningByTerm.get(addr));
        if (sk) liveSpaceStreams.add(sk);
      }
    }
    if (liveSpaceStreams.size > 0) {
      const lastFocused = lastFocusedStreamBySpace?.get?.(activeSpace.id) ?? null;
      spaceStreamKey =
        lastFocused && liveSpaceStreams.has(lastFocused)
          ? lastFocused
          : liveSpaceStreams.values().next().value ?? null;
    }
  }

  return {
    spaces: spaceList,
    activeSpace,
    activeTab,
    activeTabId,
    visibleTerminals: visible,
    focusedTerminal,
    termByAddr,
    paneByTerm,
    panesByTab,
    runningByTerm,
    paneBySession,
    agentSinceBySession,
    openCountByStream,
    liveSessionKeys,
    savedTokensByTerm,
    activeTerm,
    activeSessionKey,
    activeStreamKey,
    activeReportError,
    spaceStreamKey,
  };
}

/**
 * Resolve the enrolled Session (if any) for a single pane frame in O(panes/terminals) without
 * indexing the entire workspace.
 */
export function sessionForFramePane({
  pane,
  terminalList = [],
  agents = [],
  staleSessionKeys = null,
  sessions = null,
} = {}) {
  const addr = parseTerminalAddress(pane?.terminal ?? pane?.content?.terminal)?.address;
  if (!addr) return null;
  const term = (terminalList ?? []).find((t) => parseTerminalAddress(t)?.address === addr) ?? null;
  if (!term) return null;
  const rawKey = term.labels?.[LABEL_SESSION];
  if (typeof rawKey !== "string" || rawKey.trim().length === 0) return null;
  const sessionKey = rawKey.trim();
  if (staleSessionKeys?.has?.(sessionKey)) return null;
  const liveAgent = (agents ?? []).find((a) => parseTerminalAddress(a)?.address === addr) ?? null;
  if (!isLiveEnrolledTerminal(term, pane, liveAgent, sessionKey)) return null;
  return {
    sessionKey,
    session: sessions?.get?.(sessionKey) ?? null,
    terminal: term,
    agent: liveAgent,
  };
}

/**
 * Filter and sort target Streams for the "Move to stream…" popover.
 * Only lists same-host Streams (excluding the current source Stream), non-archived first,
 * open Streams first, then most recently active.
 */
export function buildMoveCandidates({
  sourceStreamKey,
  hostId = null,
  streams = [],
  openCounts = new Map(),
  spaceByStream = null,
  currentSpaceId = null,
  sessionDirectory = null,
  query = "",
} = {}) {
  const q = (query ?? "").trim().toLowerCase();
  const list = [];
  for (const item of streams ?? []) {
    if (!item?.key || item.key === sourceStreamKey) continue;
    if (hostId && item.host_id && item.host_id !== hostId) continue;
    if (q) {
      const spaceName = spaceByStream?.get?.(item.key)?.name ?? "";
      const hay = `${item.title ?? ""} ${item.goal ?? ""} ${item.id ?? ""} ${spaceName}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    const openCount = openCounts?.get?.(item.key) ?? 0;
    const space = spaceByStream?.get?.(item.key) ?? null;
    const isSameSpace = Boolean(currentSpaceId && space?.id === currentSpaceId);
    const diffFolder = Boolean(
      space?.folder && sessionDirectory && foldersDiffer(space.folder, sessionDirectory)
    );
    list.push({
      stream: item,
      openCount,
      isOpen: openCount > 0,
      isArchived: item.status === "done" || item.status === "closed",
      space,
      isSameSpace,
      foldersDiffer: diffFolder,
    });
  }
  list.sort((a, b) => {
    if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
    if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
    return (b.stream.last_activity_ms ?? 0) - (a.stream.last_activity_ms ?? 0);
  });
  return list;
}

/**
 * Find a live enrolled pane belonging to `streamKey`, preferring a Space's active Tab when
 * enrolled in `streamKey` and otherwise picking the first live enrolled pane in layout order.
 */
export function findLivePaneForStream({
  streamKey,
  spaces = [],
  panes = [],
  terminalList = [],
  agents = [],
  sessions = null,
} = {}) {
  if (!streamKey) return null;
  const live = indexLive({ spaces, panes, terminalList, agents }, { sessions });
  const matchingTerms = new Set();
  for (const [addr, sk] of live.runningByTerm) {
    const cachedStream = sessions?.get?.(sk)?.stream ?? null;
    const labelStream = live.termByAddr.get(addr)?.labels?.[LABEL_STREAM]?.trim() ?? null;
    if (cachedStream === streamKey || labelStream === streamKey) {
      matchingTerms.add(addr);
    }
  }
  if (matchingTerms.size === 0) return null;

  const activeTabIds = new Set();
  for (const space of spaces ?? []) {
    const activeTab = space?.tabs?.find?.((t) => t.active);
    if (activeTab?.id) activeTabIds.add(activeTab.id);
  }

  let firstMatch = null;
  for (const pane of panes ?? []) {
    if (!pane?.terminal || !matchingTerms.has(pane.terminal)) continue;
    const candidate = { pane: pane.pane, terminal: pane.terminal, tab: pane.tab ?? null };
    if (!firstMatch) firstMatch = candidate;
    if (pane.tab && activeTabIds.has(pane.tab)) {
      return candidate;
    }
  }
  return firstMatch;
}

/**
 * Find a live enrolled pane currently running `sessionKey`.
 */
export function findLivePaneForSession({
  sessionKey,
  panes = [],
  terminalList = [],
  agents = [],
} = {}) {
  if (!sessionKey) return null;
  return indexLive({ panes, terminalList, agents }).paneBySession.get(sessionKey) ?? null;
}

/**
 * Translate a Streams work status into a generic, Streams-agnostic `terminal.marks` entry.
 */
export function statusToTerminalMark(status) {
  switch (status) {
    case "active":
      return { symbol: "●", color: "ansi2", attention: true, label: "Active", source: "streams" };
    case "waiting":
      return { symbol: "●", color: "working", attention: true, label: "Waiting", source: "streams" };
    case "blocked":
      return { symbol: "●", color: "blocked", attention: true, label: "Blocked", source: "streams" };
    case "done":
      return { symbol: "✓", color: "done", attention: false, label: "Done", source: "streams" };
    case "parked":
      return { symbol: "○", color: "dim", attention: false, label: "Parked", source: "streams" };
    case "closed":
      return { symbol: "×", color: "dim", attention: false, label: "Closed", source: "streams" };
    default:
      return null;
  }
}

/**
 * Build the generic `terminal.marks` shared-state payload keyed by terminal address,
 * keeping tab bar and sidebar consumers orthogonal to Streams.
 */
export function buildSharedTerminalMarks({ sessions, running, staleSessionKeys = null } = {}) {
  const result = {};
  if (!sessions || !running) return result;
  const addrs = [...running.keys()].sort();
  for (const addr of addrs) {
    const sessionKey = running.get(addr);
    if (!sessionKey || staleSessionKeys?.has?.(sessionKey)) continue;
    const session = sessions.get(sessionKey);
    if (!session) continue;
    const mark = statusToTerminalMark(session.status ?? "parked");
    if (mark) result[addr] = mark;
  }
  return result;
}

/**
 * Partition a Stream's Sessions by openness first, then archive:
 *  - `open`: every Session with a live open terminal (regardless of status, so finished-but-open
 *    tabs remain visible and easy to jump to or close)
 *  - `not_open`: unopened active, waiting, blocked, and parked Sessions
 *  - `done_closed`: unopened done and closed Sessions (collapsed by default)
 *
 * Within each group, rows sort by `recent` (most recent first, using `updated_at_ms` or CLI
 * recency order) or `alpha` (case-insensitive title A–Z).
 */
/**
 * Blend catalog `updated_at_ms` with live `AgentInfo.since` (epoch ms) so open Sessions reflect
 * recent agent state transitions between checkpoints while signaling when the live timestamp is
 * fresher than the last catalog write.
 */
export function sessionActivityTimestamp(session, liveEntry = null) {
  const catalogMs =
    typeof session?.updated_at_ms === "number" &&
    Number.isFinite(session.updated_at_ms) &&
    session.updated_at_ms > 0
      ? session.updated_at_ms
      : 0;
  const rawSince =
    typeof liveEntry === "number" ? liveEntry : liveEntry?.agentSince ?? liveEntry?.since ?? null;
  const liveMs =
    typeof rawSince === "number" && Number.isFinite(rawSince) && rawSince > 0 ? rawSince : null;
  const isLive = Boolean(liveMs !== null && liveMs > catalogMs);
  return {
    ms: isLive ? liveMs : catalogMs,
    isLive,
    catalogMs,
    liveMs,
  };
}

/**
 * Format a tooltip explaining a live-agent recency timestamp alongside the last catalog save.
 */
export function formatActivityTooltip(activity, now = Date.now()) {
  if (!activity?.isLive || !activity.liveMs) return "";
  const liveAge = formatRelativeAge(activity.liveMs, now);
  const livePart =
    liveAge === "now" ? "Live agent activity just now" : `Live agent activity ${liveAge} ago`;
  if (activity.catalogMs > 0) {
    const catAge = formatRelativeAge(activity.catalogMs, now);
    const catPart = catAge === "now" ? "catalog saved just now" : `catalog saved ${catAge} ago`;
    return `${livePart} (${catPart})`;
  }
  return livePart;
}

export function groupStreamSessions(
  sessions = [],
  {
    liveSessionKeys = new Set(),
    agentSinceBySession = null,
    currentSessionKey = null,
    sort = "recent",
  } = {}
) {
  const buckets = {
    open: [],
    not_open: [],
    done_closed: [],
  };
  (sessions ?? []).forEach((sess, index) => {
    if (!sess) return;
    const isOpen = liveSessionKeys.has(sess.key);
    const status = sess.status ?? "active";
    let groupId = "not_open";
    if (isOpen) {
      groupId = "open";
    } else if (status === "done" || status === "closed") {
      groupId = "done_closed";
    }
    buckets[groupId].push({ sess, index });
  });

  const sortBucket = (entries) =>
    entries
      .sort((a, b) => {
        if (sort === "alpha") {
          const cmp = (a.sess.title ?? "").localeCompare(b.sess.title ?? "", undefined, {
            sensitivity: "base",
          });
          if (cmp !== 0) return cmp;
          return (a.sess.id ?? a.sess.key ?? "").localeCompare(b.sess.id ?? b.sess.key ?? "");
        }
        const aTs = sessionActivityTimestamp(
          a.sess,
          agentSinceBySession?.get?.(a.sess.key) ?? null
        ).ms;
        const bTs = sessionActivityTimestamp(
          b.sess,
          agentSinceBySession?.get?.(b.sess.key) ?? null
        ).ms;
        if (aTs !== bTs) return bTs - aTs;
        return a.index - b.index;
      })
      .map((entry) => entry.sess);

  return [
    {
      id: "open",
      label: "Open",
      defaultOpen: true,
      sessions: sortBucket(buckets.open),
    },
    {
      id: "not_open",
      label: "Not open",
      defaultOpen: true,
      sessions: sortBucket(buckets.not_open),
    },
    {
      id: "done_closed",
      label: "Done & closed",
      defaultOpen: false,
      sessions: sortBucket(buckets.done_closed),
    },
  ];
}

/**
 * Filter and partition host Streams into the same three openness-first sections as Stream
 * Sessions (`Open`, `Not open`, `Done & closed`), sorted by `recent` (default) or `alpha`.
 */
export function groupHostStreams(
  streams = [],
  { openCounts = new Map(), sort = "recent", query = "" } = {}
) {
  const q = typeof query === "string" ? query.trim().toLowerCase() : "";
  const buckets = {
    open: [],
    not_open: [],
    done_closed: [],
  };
  for (const summary of streams ?? []) {
    if (!summary) continue;
    if (q) {
      const title = (summary.title ?? "").toLowerCase();
      const goalShort = (summary.goal_short ?? "").toLowerCase();
      const id = (summary.id ?? "").toLowerCase();
      if (!title.includes(q) && !goalShort.includes(q) && !id.includes(q)) continue;
    }
    const openCount = openCounts?.get?.(summary.key) ?? 0;
    const status = summary.status ?? "active";
    let groupId = "not_open";
    if (openCount > 0) {
      groupId = "open";
    } else if (status === "done" || status === "closed") {
      groupId = "done_closed";
    }
    buckets[groupId].push(summary);
  }

  const sortBucket = (items) =>
    items.sort((a, b) => {
      if (sort === "alpha") {
        const cmp = (a.title ?? "").localeCompare(b.title ?? "", undefined, {
          sensitivity: "base",
        });
        if (cmp !== 0) return cmp;
        return (a.id ?? "").localeCompare(b.id ?? "");
      }
      const tsDiff = (b.last_activity_ms ?? 0) - (a.last_activity_ms ?? 0);
      if (tsDiff !== 0) return tsDiff;
      const cmp = (a.title ?? "").localeCompare(b.title ?? "", undefined, {
        sensitivity: "base",
      });
      if (cmp !== 0) return cmp;
      return (a.id ?? "").localeCompare(b.id ?? "");
    });

  return [
    {
      id: "open",
      label: "Open",
      defaultOpen: true,
      streams: sortBucket(buckets.open),
    },
    {
      id: "not_open",
      label: "Not open",
      defaultOpen: true,
      streams: sortBucket(buckets.not_open),
    },
    {
      id: "done_closed",
      label: "Done & closed",
      defaultOpen: false,
      streams: sortBucket(buckets.done_closed),
    },
  ];
}

/**
 * Format the secondary row metadata for an `All` view Stream card.
 * Keeps `goal_short` on the left, suppresses redundant zero counts (`none open`, `0 active`),
 * and omits counts on `done_closed` rows so only meaningful signals appear.
 */
export function formatHostStreamMeta({
  groupId = "not_open",
  openCount = 0,
  activeSessions = 0,
  goalShort = null,
  hostBadge = null,
} = {}) {
  const goalText = typeof goalShort === "string" ? goalShort.trim() : "";
  const openN = typeof openCount === "number" && openCount > 0 ? openCount : 0;
  const activeN =
    typeof activeSessions === "number" && activeSessions > 0 ? activeSessions : 0;
  let countText = "";
  if (groupId === "open" && openN > 0) {
    countText = `${openN} open`;
  } else if (groupId === "not_open" && activeN > 0) {
    countText = `${activeN} active`;
  }
  const badge = hostBadge && typeof hostBadge.label === "string" && hostBadge.label ? hostBadge : null;
  return {
    goalText,
    countText,
    hostBadge: badge,
    hasSecondLine: Boolean(goalText || countText || badge),
  };
}

/**
 * Compute convention-gated bulk actions for a format-6 Stream header menu.
 */
export function streamBulkActionState(stream) {
  const sessions = Array.isArray(stream?.sessions) ? stream.sessions : [];
  const activeSessions = sessions.filter((s) => s.status === "active");
  const openableActive = activeSessions.filter((s) => !s.harness || OPENABLE_HARNESSES.has(s.harness));
  const parkableSessions = sessions.filter(
    (s) => s.status === "active" || s.status === "waiting" || s.status === "blocked"
  );
  const closableSessions = sessions.filter(
    (s) => s.status !== "done" && s.status !== "closed"
  );
  return {
    activeSessions,
    parkableSessions,
    closableSessions,
    canOpenActive: openableActive.length > 0,
    canParkAll: parkableSessions.length > 0,
    canCloseAll: closableSessions.length > 0,
    canDelete: Boolean(stream) && sessions.length === 0,
  };
}

/**
 * Determine which role a View instance should render from its props.
 */
export function resolveRole(rawProps) {
  if (
    rawProps?.role === "popup" ||
    rawProps?.role === "frame" ||
    rawProps?.role === "sidebar" ||
    rawProps?.role === "viewer"
  ) {
    return rawProps.role;
  }
  if (rawProps?.kind === "reference-viewer") {
    return "viewer";
  }
  if (rawProps?.kind === "session-popup") {
    return "popup";
  }
  if (rawProps?.pane || rawProps?.terminal) return "frame";
  return "sidebar";
}

/**
 * The active tab's terminals (local or remote) in pane order, deduplicated.
 */
export function tabTerminals(visibleTerminals = []) {
  const valid = (key) => Boolean(parseTerminalAddress(key));
  return [...new Set(visibleTerminals.filter(valid))];
}

/**
 * Extract the combined `streams.saved` token across all local and remote terminals.
 */
export function observeNoticeToken(terminalList, notificationKey = LABEL_SAVED) {
  if (!notificationKey || !Array.isArray(terminalList)) return "";
  const pairs = [];
  for (const term of terminalList) {
    const parsed = parseTerminalAddress(term);
    if (!parsed) continue;
    const token = term.labels?.[notificationKey];
    if (typeof token === "string" && token.length > 0) {
      pairs.push(`${parsed.address}:${token}`);
    }
  }
  pairs.sort();
  return pairs.join("|");
}

/**
 * Compute a deterministic context signature for automatic view refresh.
 * Includes `focusedTerminal`, machine readiness, and `hostScope` so switching machines,
 * reconnecting remotes, or toggling host scope triggers a refresh.
 */
export function computeObservationKey({
  activeSpace,
  activeTabId = null,
  visibleTerminals = [],
  focusedTerminal = null,
  terminalSessions = [],
  allRunningSessions = [],
  noticeToken = "",
  machineStates = [],
  hostScope = "local",
}) {
  if (!activeSpace) return "none";
  return JSON.stringify({
    space: activeSpace.id,
    machine: activeSpace.machine ?? null,
    tab: activeTabId,
    terminals: tabTerminals(visibleTerminals),
    focused: focusedTerminal ?? null,
    sessions: terminalSessions,
    running: allRunningSessions,
    notice: noticeToken ?? "",
    machines: machineStates,
    hostScope,
  });
}

/**
 * Resolve the three-view right panel state (`session`, `stream`, or `all`),
 * applying sticky user intent (`preferredView`) with graceful fallback (`session -> stream -> all`)
 * while keeping detached preview overrides separate.
 *
 * Enrollment (`hasSessionAccess`, `hasStreamAccess`) is derived synchronously from Herdr's live
 * terminal labels (`live`), never from async CLI caches, so cache misses render inline loading
 * inside the intended view instead of spontaneously jumping to `Stream` or `All`.
 */
export function resolveSidebarView({
  preferredView = "session",
  sessions,
  streams,
  live,
  previewStreamKey = null,
  previewSessionKey = null,
}) {
  const desired = preferredView ?? "session";
  const currentSessionKey = live?.activeSessionKey ?? null;
  const currentSession = currentSessionKey ? sessions?.get?.(currentSessionKey) ?? null : null;
  const currentStreamKey = currentSession?.stream ?? live?.activeStreamKey ?? null;
  const currentTabStream = currentStreamKey ? streams?.get?.(currentStreamKey) ?? null : null;
  const isEnrolled = Boolean(currentSessionKey);
  const contextStreamKey = currentStreamKey ?? live?.spaceStreamKey ?? null;
  const contextStream =
    currentTabStream ?? (live?.spaceStreamKey ? streams?.get?.(live.spaceStreamKey) ?? null : null);

  const hasSessionAccess = isEnrolled || Boolean(previewSessionKey);
  const hasStreamAccess = Boolean(contextStreamKey || previewStreamKey || isEnrolled);

  let effectiveView = "all";
  if (desired === "session") {
    if (hasSessionAccess) effectiveView = "session";
    else if (hasStreamAccess) effectiveView = "stream";
    else effectiveView = "all";
  } else if (desired === "stream") {
    if (hasStreamAccess) effectiveView = "stream";
    else effectiveView = "all";
  }

  if (effectiveView === "all") {
    return {
      view: "all",
      preferredView: desired,
      hasSessionAccess,
      hasStreamAccess,
      isEnrolled,
      currentStreamKey: contextStreamKey,
      currentStream: contextStream,
      currentSession,
    };
  }

  if (effectiveView === "stream") {
    const streamKey = previewStreamKey ?? contextStreamKey;
    const stream = streamKey ? streams?.get?.(streamKey) ?? null : null;
    const isPreview = Boolean(previewStreamKey && previewStreamKey !== contextStreamKey);
    return {
      view: "stream",
      preferredView: desired,
      hasSessionAccess,
      hasStreamAccess,
      streamKey,
      stream,
      isPreview,
      canReturnToCurrent: isPreview && Boolean(contextStreamKey),
      isEnrolled,
      currentStreamKey: contextStreamKey,
      currentStream: contextStream,
      currentSession,
    };
  }

  // effectiveView === "session"
  if (previewSessionKey) {
    const session = sessions?.get?.(previewSessionKey) ?? null;
    const parentStreamKey = previewStreamKey ?? session?.stream ?? null;
    const stream = parentStreamKey ? streams?.get?.(parentStreamKey) ?? null : null;
    return {
      view: "session",
      preferredView: desired,
      hasSessionAccess,
      hasStreamAccess,
      sessionKey: previewSessionKey,
      session,
      streamKey: parentStreamKey,
      stream,
      terminal: null,
      isPreview: true,
      isUnopened: true,
      canReturnToCurrent: Boolean(contextStreamKey),
      isEnrolled,
      currentStreamKey: contextStreamKey,
      currentStream: contextStream,
      currentSession,
    };
  }

  return {
    view: "session",
    preferredView: desired,
    hasSessionAccess: true,
    hasStreamAccess: true,
    sessionKey: currentSessionKey,
    session: currentSession,
    streamKey: currentStreamKey,
    stream: currentTabStream,
    terminal: live?.activeTerm ?? null,
    isPreview: false,
    isUnopened: false,
    canReturnToCurrent: false,
    isEnrolled: true,
    currentStreamKey: contextStreamKey,
    currentStream: contextStream,
    currentSession,
  };
}

/**
 * Determine whether a `herdr-app` tab should be renamed to match its enrolled Session title.
 * Follows `docs/name-ownership.md`: only the tab's actual first layout pane owns the tab name.
 */
export function resolveTabRenameTarget({
  activeTab,
  visibleTerminals = [],
  runningByTerm,
  sessions,
  tabNaming = true,
}) {
  if (!tabNaming || !activeTab?.id) return null;
  const firstTerm = visibleTerminals[0];
  if (!firstTerm) return null;
  const sessionKey = runningByTerm?.get?.(firstTerm);
  const session = sessionKey ? sessions?.get?.(sessionKey) : null;
  if (!session?.title) return null;
  const desired = session.title.trim();
  if (desired && activeTab.name !== desired) {
    return {
      tabId: activeTab.id,
      currentName: activeTab.name ?? "",
      desiredName: desired,
    };
  }
  return null;
}

/**
 * Determine every `herdr-app` tab across ready Spaces whose actual first layout pane is an
 * enrolled Session with a differing title.
 */
export function resolveTabRenameTargets({
  spaces = [],
  panes = [],
  runningByTerm,
  sessions,
  tabNaming = true,
  isMachineReady = () => true,
} = {}) {
  if (!tabNaming) return [];
  const firstPaneByTab = new Map();
  for (const pane of panes ?? []) {
    if (pane?.tab && !firstPaneByTab.has(pane.tab)) {
      firstPaneByTab.set(pane.tab, pane);
    }
  }
  const targets = [];
  for (const space of spaces ?? []) {
    if (!space?.id || !isMachineReady(space.machine ?? null)) continue;
    for (const tab of space.tabs ?? []) {
      if (!tab?.id) continue;
      const firstPane = firstPaneByTab.get(tab.id);
      const firstTerm = firstPane
        ? parseTerminalAddress(firstPane.terminal ?? firstPane.content?.terminal)?.address ?? null
        : null;
      if (!firstTerm) continue;
      const target = resolveTabRenameTarget({
        activeTab: tab,
        visibleTerminals: [firstTerm],
        runningByTerm,
        sessions,
        tabNaming,
      });
      if (target) targets.push(target);
    }
  }
  return targets;
}

/**
 * Determine every `herdr-app` Space on a ready machine that should be renamed to its owning
 * Stream's saved title (`herdr.naming.workspace` / `docs/name-ownership.md`).
 * Syncs all single-Stream Spaces (plus explicitly bound Streams-created Spaces when empty),
 * and never renames multi-Stream Spaces.
 */
export function resolveSpaceRenameTargets({
  spaces = [],
  panes = [],
  terminalList = [],
  runningByTerm,
  sessions,
  streams,
  spaceBindings = null,
  workspaceNaming = true,
  isMachineReady = () => true,
} = {}) {
  if (!workspaceNaming) return [];
  const termByAddr = new Map();
  for (const term of terminalList ?? []) {
    const parsed = parseTerminalAddress(term);
    if (parsed) termByAddr.set(parsed.address, term);
  }
  const panesByTab = new Map();
  for (const pane of panes ?? []) {
    if (!pane?.tab) continue;
    const list = panesByTab.get(pane.tab) ?? [];
    list.push(pane);
    panesByTab.set(pane.tab, list);
  }
  const bindingFor = (spaceId) => {
    if (!spaceBindings || !spaceId) return null;
    if (spaceBindings instanceof Map) return spaceBindings.get(spaceId) ?? null;
    return typeof spaceBindings[spaceId] === "string" ? spaceBindings[spaceId] : null;
  };

  const targets = [];
  for (const space of spaces ?? []) {
    if (!space?.id || !isMachineReady(space.machine ?? null)) continue;
    const spaceStreams = new Set();
    for (const tab of space.tabs ?? []) {
      const tabId = typeof tab === "string" ? tab : tab?.id;
      if (!tabId) continue;
      for (const pane of panesByTab.get(tabId) ?? []) {
        const addr = parseTerminalAddress(pane.terminal ?? pane.content?.terminal)?.address;
        if (!addr || !runningByTerm?.has?.(addr)) continue;
        const sk = runningByTerm.get(addr);
        const stKey =
          (sk ? sessions?.get?.(sk)?.stream : null) ??
          termByAddr.get(addr)?.labels?.[LABEL_STREAM]?.trim() ??
          null;
        if (stKey) spaceStreams.add(stKey);
      }
    }
    let owningStreamKey = null;
    if (spaceStreams.size > 1) {
      continue;
    } else if (spaceStreams.size === 1) {
      owningStreamKey = spaceStreams.values().next().value ?? null;
    } else {
      owningStreamKey = bindingFor(space.id);
    }
    if (!owningStreamKey) continue;
    const desired = streams?.get?.(owningStreamKey)?.title?.trim() ?? "";
    if (desired && space.name !== desired) {
      targets.push({
        spaceId: space.id,
        currentName: space.name ?? "",
        desiredName: desired,
      });
    }
  }
  return targets;
}

function formatHostPath(url) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}${parsed.search ?? ""}`;
  } catch {
    return url;
  }
}

/**
 * Resolve the effective viewer mode for a Document or Artifact reference.
 *
 * Precedence:
 * 1. Explicit override (`explicitMode`, e.g. `⋮ → Open in editor`) takes priority over config.
 * 2. Otherwise remote targets (`targetMachine !== null`) use `remoteViewerMode` if set, falling
 *    back to `viewerMode` (or `"native"` when `viewerMode === "system"`).
 * 3. Local targets (`targetMachine === null`) use `viewerMode`.
 *
 * Structural guards apply after resolution (including after explicit overrides):
 * - Artifacts and remote targets cannot use `"system"` and degrade to `"native"`.
 * - Terminal modes (`editor`, `less`, `hunk`) require `targetMachine === activeMachine`, because
 *   terminal panes spawn on `activeMachine`; cross-machine targets degrade to `"native"`.
 * - Local `"system"` (`targetMachine === null` and non-artifact) runs on the local desktop even
 *   while viewing from a remote space.
 */
export function resolveDocumentViewerMode({
  kind = "document",
  explicitMode = null,
  viewerMode = "editor",
  remoteViewerMode = null,
  targetMachine = null,
  activeMachine = null,
} = {}) {
  const isRemote = targetMachine !== null;
  let effectiveMode;
  if (explicitMode) {
    effectiveMode = explicitMode;
  } else if (isRemote) {
    effectiveMode = remoteViewerMode ?? (viewerMode === "system" ? "native" : viewerMode);
  } else {
    effectiveMode = viewerMode;
  }

  if (effectiveMode === "system" && (kind === "artifact" || isRemote)) {
    return "native";
  }
  if (effectiveMode !== "native" && effectiveMode !== "system" && targetMachine !== activeMachine) {
    return "native";
  }
  return effectiveMode;
}

/**
 * Build the sidebar References list from the **focused Session's** format-6 `references` map
 * (hiding `status === "dropped"`) and its `artifacts` map.
 * Returns `[]` when no Session is focused.
 */
export function buildReferenceItems(session, { externalDocuments = false } = {}) {
  if (!session || typeof session !== "object") return [];
  const items = [];

  const refs = Object.entries(session.references ?? {})
    .filter(([, entry]) => entry && entry.status !== "dropped")
    .sort(([keyA, a], [keyB, b]) => {
      const roleDiff = (ROLE_ORDER[a.role] ?? 99) - (ROLE_ORDER[b.role] ?? 99);
      if (roleDiff !== 0) return roleDiff;
      const nameDiff = (a.name ?? "").localeCompare(b.name ?? "");
      if (nameDiff !== 0) return nameDiff;
      return keyA.localeCompare(keyB);
    });

  for (const [refKey, entry] of refs) {
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const purpose = typeof entry.purpose === "string" ? entry.purpose.trim() : "";
    if (entry.kind === "document") {
      const title = name || refKey;
      const location = refKey !== title ? refKey : null;
      const docState = session.document_files?.[refKey] ?? null;
      const unavailableReason =
        docState &&
        typeof docState === "object" &&
        (docState.status === "unavailable" || (docState.reason && !docState.path))
          ? docState.reason ?? "document unavailable"
          : null;
      const resolvedPath =
        docState && typeof docState === "object" && typeof docState.path === "string"
          ? docState.path
          : refKey;
      items.push({
        id: `doc-${refKey}`,
        kind: "document",
        role: entry.role,
        status: entry.status,
        title,
        location,
        description: purpose,
        monoTitle: !name,
        external: Boolean(externalDocuments),
        sessionKey: session.key,
        streamKey: session.stream ?? null,
        refKey,
        copyText: resolvedPath,
        reference: {
          kind: "document",
          session: session.key,
          path: refKey,
          filename: refKey.split("/").pop() || refKey,
          title,
        },
        disabled: Boolean(unavailableReason),
        unavailableReason,
      });
    } else {
      const hostPath = formatHostPath(refKey);
      const title = name || hostPath || refKey;
      const location = hostPath && hostPath !== title ? hostPath : null;
      items.push({
        id: `link-${refKey}`,
        kind: entry.kind ?? "link",
        role: entry.role,
        status: entry.status,
        title,
        location,
        description: purpose,
        monoTitle: !name,
        external: true,
        sessionKey: session.key,
        streamKey: session.stream ?? null,
        refKey,
        copyText: refKey,
        reference: {
          kind: entry.kind ?? "link",
          url: refKey,
          title,
        },
        disabled: false,
      });
    }
  }

  const artifacts = Object.entries(session.artifacts ?? {}).sort(([a], [b]) => a.localeCompare(b));
  for (const [name, entry] of artifacts) {
    const artifactKey = `${session.key}/${name}`;
    items.push({
      id: `art-${artifactKey}`,
      kind: "artifact",
      title: name,
      location: null,
      description: typeof entry?.description === "string" ? entry.description.trim() : "",
      monoTitle: true,
      external: false,
      sessionKey: session.key,
      refKey: null,
      copyText: artifactKey,
      reference: {
        kind: "artifact",
        key: artifactKey,
        filename: name,
        title: name,
      },
      disabled: false,
    });
  }

  return items;
}

/**
 * Validate and bound text read from `session document read` or `artifact read` for the native
 * viewer, mirroring the safety rules of the old Rust `prepare_native_content`.
 */
export function prepareNativeContent(rawText) {
  if (typeof rawText !== "string") {
    return { ok: false, error: "non-UTF-8 file cannot be opened in native viewer" };
  }
  if (rawText.includes("\0")) {
    return { ok: false, error: "binary file cannot be opened in native viewer" };
  }
  const bytes = new TextEncoder().encode(rawText);
  if (bytes.byteLength <= MAX_NATIVE_VIEW_BYTES) {
    return { ok: true, content: rawText, truncated: false };
  }
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const sliced = decoder.decode(bytes.subarray(0, MAX_NATIVE_VIEW_BYTES));
  return {
    ok: true,
    content: `${sliced}\n… (file truncated)`,
    truncated: true,
  };
}

/**
 * Canonical key identifying a document or artifact reference for in-memory open-pane reuse.
 */
export function referenceKey(reference) {
  if (!reference || typeof reference !== "object") return null;
  if (reference.kind === "document" && reference.session && reference.path) {
    return `document:${reference.session}:${reference.path}`;
  }
  if (reference.kind === "artifact" && reference.key) {
    return `artifact:${reference.key}`;
  }
  return null;
}

export function dispatchReferencePresentation(
  result,
  {
    activeSpaceId = null,
    activeTabId = null,
    targetPaneId = null,
    reference = null,
    viewerToken = null,
    tabNaming = true,
    streamsBin = "streams",
    run,
    openOverlay,
  } = {}
) {
  if (!result || typeof result !== "object") return { ok: true };
  if (result.kind === "launch_command") {
    const argv = [streamsBin, ...(result.args ?? [])];
    if (result.placement === "tab") {
      run?.("tab.new", {
        ...(activeSpaceId ? { space: activeSpaceId } : {}),
        ...(tabNaming && result.title ? { name: result.title } : {}),
        argv,
      });
      return { ok: true };
    }
    if (result.placement === "pane-right" || result.placement === "pane-down") {
      if (!targetPaneId) {
        return { ok: false, error: "No active pane to split for reference viewer." };
      }
      const direction = result.placement === "pane-down" ? "down" : "right";
      run?.("pane.split", { direction, pane: targetPaneId, argv });
      return { ok: true };
    }
    return { ok: false, error: `Unsupported terminal placement: ${result.placement}` };
  }
  if (result.kind === "show_content") {
    const props = {
      kind: "reference-viewer",
      title: result.title ?? result.filename ?? "",
      filename: result.filename ?? "",
      content: result.content ?? "",
      truncated: Boolean(result.truncated),
      ...(reference ? { reference } : {}),
      ...(viewerToken ? { viewerToken } : {}),
      ...(activeSpaceId ? { spaceId: activeSpaceId } : {}),
      ...(activeTabId ? { tabId: activeTabId } : {}),
      ...(targetPaneId ? { targetPaneId } : {}),
    };
    if (result.placement === "tab") {
      run?.("tab.new", {
        ...(activeSpaceId ? { space: activeSpaceId } : {}),
        ...(tabNaming && result.title ? { name: result.title } : {}),
        mod: "streams",
        props,
      });
      return { ok: true };
    }
    if (result.placement === "pane-right" || result.placement === "pane-down") {
      if (!targetPaneId) {
        return { ok: false, error: "No active pane to split for reference viewer." };
      }
      const direction = result.placement === "pane-down" ? "down" : "right";
      run?.("pane.split", { direction, pane: targetPaneId, mod: "streams", props });
      return { ok: true };
    }
    if (result.placement === "floating") {
      openOverlay?.({
        kind: "window",
        key: "streams-viewer",
        width: 0.65,
        height: 0.75,
        mod: "streams",
        props,
      });
      return { ok: true };
    }
    return { ok: false, error: `Unsupported native placement: ${result.placement}` };
  }
  return { ok: true };
}

export function parseJsonSafe(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function extractCliError(out, fallback) {
  for (const raw of [out?.stdout, out?.stderr]) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    const parsed = parseJsonSafe(trimmed);
    if (parsed?.error?.message) {
      return {
        kind: parsed.error.kind ?? "error",
        message: parsed.error.message,
        hint: typeof parsed.error.hint === "string" ? parsed.error.hint : null,
      };
    }
    if (typeof parsed?.error === "string" && parsed.error.trim().length > 0) {
      return {
        kind: "error",
        message: parsed.error.trim(),
        hint: null,
      };
    }
  }
  const msg = out?.stderr?.trim() || out?.stdout?.trim() || fallback;
  return { kind: "error", message: msg, hint: null };
}

function shortenHomePath(pathStr, homeDir) {
  if (!pathStr || !homeDir) return pathStr;
  if (pathStr === homeDir) return "~";
  return pathStr.startsWith(`${homeDir}/`) ? `~${pathStr.slice(homeDir.length)}` : pathStr;
}

export function formatMissingDirectoryError({ session, cwd, homeDir = null }) {
  const label = session?.title || session?.key || "Session";
  const displayPath = shortenHomePath(cwd, homeDir);
  const repoUrl = session?.directory?.repository?.url ?? null;
  const repoBranch = session?.directory?.repository?.branch ?? null;
  const repairCmd = `streams session edit ${session.key} --directory <path>`;
  const lines = [`${displayPath} no longer exists.`];
  if (repoUrl) {
    const branchSuffix = repoBranch ? ` (${repoBranch})` : "";
    lines.push(
      `Recreate the worktree from ${repoUrl}${branchSuffix}, or point this Session elsewhere:`
    );
  } else {
    lines.push("Recreate the folder, or point this Session elsewhere:");
  }
  lines.push(repairCmd);
  return {
    title: `Folder missing for "${label}"`,
    message: lines.join("\n"),
    copyText: repairCmd,
    copyLabel: "Copy command",
  };
}
