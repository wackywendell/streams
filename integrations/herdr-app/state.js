/**
 * Stateful coordinator for the herdr-app Streams mod. It reads records through the public
 * `streams` CLI and reconciles Herdr labels via `hc`. Pure helpers live in projections.js and
 * are re-exported here so existing importers keep working.
 */

import {
  LABEL_SESSION,
  LABEL_STREAM,
  LABEL_SAVED,
  LABEL_REPORT_ERROR,
  LABEL_HERDR_SPACE,
  LABEL_HERDR_TAB,
  SHARED_TERMINAL_MARKS_KEY,
  SESSION_STATUSES,
  STALE_FALLBACK_MS,
  HOST_STREAM_LIST_FIELDS,
  normalizeStream,
  normalizeSession,
  parseTerminalAddress,
  recordHostId,
  qualifyForMachine,
  OPENABLE_HARNESSES,
  runningSessionTerminals,
  findSpaceForStream,
  findTargetSpaceForStream,
  findActiveOrLaunchingSessionTarget,
  indexLive,
  findLivePaneForStream,
  findLivePaneForSession,
  buildSharedTerminalMarks,
  observeNoticeToken,
  computeObservationKey,
  prepareNativeContent,
  referenceKey,
  resolveDocumentViewerMode,
  dispatchReferencePresentation,
  parseJsonSafe,
  extractCliError,
  formatMissingDirectoryError
} from "./projections.js";

export * from "./projections.js";

/**
 * Stateful coordinator that reads format-6 records through the public `streams` CLI,
 * reconciles `streams.stream` labels via `hc`, opens Streams via `herdr-app do space.new|tab.new`
 * running `streams session resume`, and opens references via `openUrl` / `session document read|view`
 * / `artifact read|view`.
 */
const VALID_PREFERRED_VIEWS = new Set(["session", "stream", "all"]);
const VALID_HOST_SCOPES = new Set(["local", "all"]);
const SPACE_BINDING_GRACE_MS = 5_000;
const LAUNCH_TRACK_GRACE_MS = 15_000;

function resolveOpenReferencePaneId(entry, livePanes) {
  if (!entry || !Array.isArray(livePanes)) return null;
  if (entry.paneId) {
    return livePanes.some((p) => p?.pane === entry.paneId) ? entry.paneId : null;
  }
  if (!entry.beforePaneIds) return null;
  const candidates = livePanes.filter((p) => {
    if (!p?.pane || entry.beforePaneIds.has(p.pane)) return false;
    if (entry.expectedMod) return p.mod === entry.expectedMod;
    return Boolean(p.terminal);
  });
  if (candidates.length === 0) return null;
  const chosen = candidates.find((p) => p.focused) ?? candidates[candidates.length - 1];
  entry.paneId = chosen.pane;
  entry.beforePaneIds = null;
  return entry.paneId;
}

export class StreamsCoordinator {
  constructor({
    exec,
    notify,
    publishShared = null,
    notifyToast = null,
    onPreferenceChange = null,
    initialPreferredView = "session",
    initialHostScope = "local",
    initialSpaceBindings = null,
    onSpaceBindingsChange = null,
    homeDir = null,
    streamsBin = "streams",
    hcBin = "hc",
    herdrAppBin = "herdr-app",
    staleFallbackMs = STALE_FALLBACK_MS,
    newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  } = {}) {
    this.exec = exec;
    this.notify = notify;
    this.publishShared = publishShared;
    this.notifyToast = notifyToast;
    this.onPreferenceChange = onPreferenceChange;
    this.onSpaceBindingsChange = onSpaceBindingsChange;
    this.homeDir = homeDir;
    this.streamsBin = streamsBin;
    this.hcBin = hcBin;
    this.herdrAppBin = herdrAppBin;
    this.staleFallbackMs = staleFallbackMs;
    this.newId = newId;

    this.configLoaded = false;
    this.configPromise = null;
    this._configGen = 0;
    this.tabNaming = true;
    this.workspaceNaming = true;
    this.herdrConfig = {
      tab_naming: true,
      workspace_naming: true,
      viewer_mode: "editor",
      viewer_remote_mode: null,
      viewer_placement: "pane-right",
    };

    this.openReferences = new Map();
    this._viewerTokenSeq = 0;

    this.spaceBindings = new Map(); // desktopSpaceId -> streamKey (Spaces created by Streams)
    this._spaceBindingCreatedAt = new Map(); // desktopSpaceId -> { machine, at }
    if (initialSpaceBindings && typeof initialSpaceBindings === "object") {
      const entries =
        initialSpaceBindings instanceof Map
          ? initialSpaceBindings.entries()
          : Object.entries(initialSpaceBindings);
      for (const [spaceId, streamKey] of entries) {
        if (typeof spaceId === "string" && spaceId && typeof streamKey === "string" && streamKey) {
          this.spaceBindings.set(spaceId, streamKey);
        }
      }
    }
    this.launchingSessions = new Map(); // sessionKey -> { terminal, pane, space, tab, machine, at, seenInTerminals }

    this.readGeneration = 0;
    this._globalEpoch = 0;
    this._machineEpoch = new Map(); // machineKey -> int (bumped on mutation / machine transition)
    this._savedBySession = new Map(); // sessionKey -> sorted "addr=saved" from running Pi terminals
    this._shellSavedByMachine = new Map(); // machineKey -> sorted "addr=saved" from non-Pi terminals
    this._liveStreamBySession = new Map(); // sessionKey -> streamKey from live terminal `streams.stream` label
    this._lastFrameSig = null;
    this.inFlightKey = null;
    this.inFlightPromise = null;
    this.lastCompletedKey = null;
    this.lastFailedKey = null;
    this.lastCompletedAt = 0;

    this.sessions = new Map(); // sessionKey -> normalized Session & { detail, fetchedToken, detailToken }
    this.streams = new Map(); // streamKey -> normalized Stream & { detail, detailToken }
    this.lists = new Map(); // `${machineKey}:${scope}` -> { keys, unreadable, error, loaded, fetchedToken, seq, inFlight }
    this.staleSessionKeys = new Set(); // sessionKeys that returned CLI `not-found`
    this.lastFocusedStreamBySpace = new Map(); // spaceId -> streamKey
    this.activeMachine = null; // null for local desktop, or remote machine name
    this.machineLayouts = new Map(); // machineName -> "loading" | "ready" | "unavailable"
    this._hasMachineSnapshot = false;
    this.hostScope = VALID_HOST_SCOPES.has(initialHostScope) ? initialHostScope : "local"; // "local" | "all"
    this.hostToMachine = new Map(); // hostId -> machineName | null
    this.machineToHost = new Map(); // machineKey -> hostId
    this._identityProbes = new Map(); // machineKey -> in-flight identity Promise
    this.homeDirByMachine = new Map(); // machineName -> remote $HOME
    this._homeDirPromises = new Map(); // machineName -> Promise<string | null>
    this.preferredView = VALID_PREFERRED_VIEWS.has(initialPreferredView)
      ? initialPreferredView
      : "session"; // "session" | "stream" | "all"
    this.previewStreamKey = null; // streamKey
    this.previewSessionKey = null; // sessionKey
    this.readError = null;
    this.actionError = null;
    this.dismissedReportErrors = new Map(); // terminalAddr -> dismissed error message

    this.lastSpaceTabKey = null;
    this._lastPublishedSharedJson = null;
    this._lastRunning = new Map();
    this.pending = new Map(); // key -> true | label string
  }

  _machineKey(machine = this.activeMachine) {
    return machine ?? "__local__";
  }

  _bumpMachineEpoch(machine) {
    const mKey = this._machineKey(machine);
    this._machineEpoch.set(mKey, (this._machineEpoch.get(mKey) ?? 0) + 1);
  }

  /**
   * Snapshot live `streams.saved` and `streams.stream` labels into per-session and per-machine
   * maps so every cached record (`sessions`, `streams`, `lists`) shares one uniform freshness check.
   */
  _recordLiveTokens(live) {
    const bySession = new Map();
    const shellByMachine = new Map();
    this._liveStreamBySession.clear();
    for (const [addr, sk] of live?.runningByTerm ?? []) {
      const st = live.termByAddr?.get(addr)?.labels?.[LABEL_STREAM];
      if (st) this._liveStreamBySession.set(sk, st);
    }
    for (const [addr, saved] of live?.savedTokensByTerm ?? []) {
      const sk = live.runningByTerm.get(addr);
      if (sk) {
        const list = bySession.get(sk) ?? [];
        list.push(`${addr}=${saved}`);
        bySession.set(sk, list);
      } else {
        const mKey = this._machineKey(parseTerminalAddress(addr)?.machine ?? null);
        const list = shellByMachine.get(mKey) ?? [];
        list.push(`${addr}=${saved}`);
        shellByMachine.set(mKey, list);
      }
    }
    this._savedBySession.clear();
    for (const [sk, list] of bySession) {
      this._savedBySession.set(sk, list.sort().join("|"));
    }
    this._shellSavedByMachine.clear();
    for (const [mKey, list] of shellByMachine) {
      this._shellSavedByMachine.set(mKey, list.sort().join("|"));
    }
  }

  _machineBaseToken(machine = this.activeMachine) {
    const mKey = this._machineKey(machine);
    return `${this._globalEpoch}:${this._machineEpoch.get(mKey) ?? 0}:${this._shellSavedByMachine.get(mKey) ?? ""}`;
  }

  _sessionToken(sessionKey, machine = this.activeMachine) {
    return `${this._machineBaseToken(machine)}|${this._savedBySession.get(sessionKey) ?? ""}`;
  }

  _streamToken(streamKey, machine = this.activeMachine) {
    const memberSaved = [];
    for (const [sk, tok] of this._savedBySession) {
      const st = this.sessions.get(sk)?.stream ?? this._liveStreamBySession.get(sk);
      if (st === streamKey) memberSaved.push(`${sk}=${tok}`);
    }
    memberSaved.sort();
    return `${this._machineBaseToken(machine)}|${memberSaved.join("|")}`;
  }

  _listToken(machine = this.activeMachine, scope = this.hostScope) {
    if (scope === "all") {
      const allKeys = new Set([
        this._machineKey(machine),
        ...this._machineEpoch.keys(),
        ...this._shellSavedByMachine.keys(),
      ]);
      const machinesPart = [...allKeys]
        .sort()
        .map((k) => `${k}=${this._machineEpoch.get(k) ?? 0}:${this._shellSavedByMachine.get(k) ?? ""}`)
        .join(";");
      const sessPart = [...this._savedBySession.entries()]
        .map(([k, v]) => `${k}=${v}`)
        .sort()
        .join("|");
      return `${this._globalEpoch}|${machinesPart}|${sessPart}`;
    }
    const sessPart = [];
    for (const [addr, sk] of this._lastRunning) {
      if ((parseTerminalAddress(addr)?.machine ?? null) !== machine) continue;
      const tok = this._savedBySession.get(sk);
      if (tok) sessPart.push(`${sk}=${tok}`);
    }
    sessPart.sort();
    return `${this._machineBaseToken(machine)}|${sessPart.join("|")}`;
  }

  _listBucketKey(machine = this.activeMachine, scope = this.hostScope) {
    const normalizedScope = scope === "all" ? "all" : "local";
    return `${this._machineKey(machine)}:${normalizedScope}`;
  }

  _getListEntry(machine = this.activeMachine, scope = this.hostScope) {
    const key = this._listBucketKey(machine, scope);
    let entry = this.lists.get(key);
    if (!entry) {
      entry = {
        keys: [],
        unreadable: [],
        error: null,
        loaded: false,
        fetchedToken: null,
        seq: 0,
        inFlight: 0,
      };
      this.lists.set(key, entry);
    }
    return entry;
  }

  getStreamList(machine = this.activeMachine, scope = this.hostScope) {
    const entry = this._getListEntry(machine, scope);
    return {
      items: entry.keys.map((k) => this.streams.get(k)).filter(Boolean),
      unreadable: entry.unreadable,
      error: entry.error,
      loaded: entry.loaded,
    };
  }

  /**
   * Return the member Sessions of a Stream resolved from the canonical `this.sessions` map
   * so off-tab, preview, and mutation updates always appear in Stream view immediately.
   */
  getStreamSessions(streamKey) {
    const stream = streamKey ? this.streams.get(streamKey) : null;
    if (!stream) return [];
    if (Array.isArray(stream.sessionKeys) && stream.sessionKeys.length > 0) {
      return stream.sessionKeys.map((k) => this.sessions.get(k)).filter(Boolean);
    }
    return Array.isArray(stream.sessions)
      ? stream.sessions.map((s) => (s?.key && this.sessions.get(s.key)) || s).filter(Boolean)
      : [];
  }

  _upsertSession(session, { detail = false, token = null } = {}) {
    if (!session?.key) return null;
    this.staleSessionKeys.delete(session.key);
    const prev = this.sessions.get(session.key);
    if (detail || !prev) {
      const stored = {
        ...session,
        recap: session.recap ?? null,
        recap_short: session.recap_short ?? null,
        next: session.next ?? null,
        next_short: session.next_short ?? null,
        detail: Boolean(detail),
        fetchedToken: token ?? prev?.fetchedToken ?? null,
        detailToken: detail ? token : prev?.detailToken ?? null,
      };
      this.sessions.set(session.key, stored);
      return stored;
    }
    // Preserve omitted fields and `detailToken` when a summary arrives from `session list`
    // or `stream.sessions` so switching to this Session later still refetches stale details
    // and partial projections do not wipe cached fields.
    const hasRecap = session.recap !== undefined;
    const hasNext = session.next !== undefined;
    const merged = {
      ...prev,
      title: session.title || prev.title,
      title_manual: session.title_manual || prev.title_manual,
      status: session.status || prev.status,
      recap: hasRecap ? session.recap : prev.recap,
      recap_short: hasRecap ? (session.recap_short ?? session.recap) : prev.recap_short,
      next: hasNext ? session.next : prev.next,
      next_short: hasNext ? (session.next_short ?? session.next) : prev.next_short,
      stream: session.stream || prev.stream,
      stream_id: session.stream_id || prev.stream_id,
      host_id: session.host_id || prev.host_id,
      updated_at_ms: session.updated_at_ms > 0 ? session.updated_at_ms : prev.updated_at_ms,
      directory: session.directory ?? prev.directory,
      detail: Boolean(prev.detail),
      fetchedToken: token ?? prev.fetchedToken ?? null,
      detailToken: prev.detailToken ?? null,
    };
    this.sessions.set(session.key, merged);
    return merged;
  }

  _upsertStream(stream, { detail = false, token = null, machine = undefined } = {}) {
    if (!stream?.key) return null;
    const prev = this.streams.get(stream.key);
    let stored;
    if (detail || !prev?.detail) {
      const sessionKeys = Array.isArray(stream.sessions)
        ? stream.sessions.map((s) => s?.key).filter(Boolean)
        : [];
      stored = {
        ...stream,
        sessionKeys,
        detail: Boolean(detail),
        detailToken: detail ? token : prev?.detailToken ?? null,
      };
    } else {
      stored = {
        ...prev,
        title: stream.title || prev.title,
        status: stream.status || prev.status,
        goal_short:
          stream.goal_short !== null && stream.goal_short !== undefined
            ? stream.goal_short
            : prev.goal_short,
        active_sessions:
          typeof stream.active_sessions === "number" ? stream.active_sessions : prev.active_sessions,
        total_sessions:
          typeof stream.total_sessions === "number" ? stream.total_sessions : prev.total_sessions,
        last_activity_ms:
          stream.last_activity_ms > 0 ? stream.last_activity_ms : prev.last_activity_ms,
        host_id: stream.host_id || prev.host_id,
        detail: true,
        detailToken: prev.detailToken ?? null,
      };
    }
    this.streams.set(stream.key, stored);
    if (detail && Array.isArray(stream.sessions)) {
      for (const member of stream.sessions) {
        this._upsertSession(member, {
          detail: false,
          token: machine !== undefined ? this._sessionToken(member.key, machine) : null,
        });
      }
    }
    return stored;
  }

  async _fetchSession(sessionKey, machine, { gen = null, fallbackError = "session show failed" } = {}) {
    const token = this._sessionToken(sessionKey, machine);
    const out = await this.runExec(
      this.streamsBinFor(machine),
      ["session", "show", sessionKey, "--json"],
      { on: machine }
    );
    if (gen !== null && gen !== this.readGeneration) return { ok: false, stale: true };
    if (out.code !== 0) {
      const err = extractCliError(out, fallbackError);
      return { ok: false, notFound: !out.transportError && err.kind === "not-found", error: err.message };
    }
    const session = normalizeSession(parseJsonSafe(out.stdout));
    if (!session) return { ok: false, error: "invalid session show JSON" };
    if (session.host_id) this.recordHostMachine(session.host_id, machine);
    this._upsertSession(session, { detail: true, token });
    return { ok: true, session };
  }

  async _fetchStream(streamKey, machine, { gen = null, fallbackError = "stream show failed" } = {}) {
    const token = this._streamToken(streamKey, machine);
    const out = await this.runExec(
      this.streamsBinFor(machine),
      ["stream", "show", streamKey, "--json"],
      { on: machine }
    );
    if (gen !== null && gen !== this.readGeneration) return { ok: false, stale: true };
    if (out.code !== 0) {
      const err = extractCliError(out, fallbackError);
      return { ok: false, error: err.message };
    }
    const stream = normalizeStream(parseJsonSafe(out.stdout));
    if (!stream) return { ok: false, error: "invalid stream show JSON" };
    if (stream.host_id) this.recordHostMachine(stream.host_id, machine);
    this._upsertStream(stream, { detail: true, token, machine });
    return { ok: true, stream };
  }

  _persistSpaceBindings() {
    if (!this.onSpaceBindingsChange) return;
    const obj = {};
    for (const [spaceId, streamKey] of this.spaceBindings) {
      obj[spaceId] = streamKey;
    }
    try {
      this.onSpaceBindingsChange(obj);
    } catch {
      // Non-fatal in check/test mode
    }
  }

  bindSpaceToStream(spaceId, streamKey, machine = null, now = Date.now()) {
    if (!spaceId || !streamKey) return;
    const prev = this.spaceBindings.get(spaceId);
    this.spaceBindings.set(spaceId, streamKey);
    this._spaceBindingCreatedAt.set(spaceId, { machine: machine ?? null, at: now });
    if (prev !== streamKey) {
      this._persistSpaceBindings();
    }
  }

  _reconcileSpaceBindings(spaces, now = Date.now()) {
    if (!Array.isArray(spaces) || spaces.length === 0 || this.spaceBindings.size === 0) return;
    const liveIds = new Set(spaces.map((s) => s?.id).filter(Boolean));
    let changed = false;
    for (const spaceId of [...this.spaceBindings.keys()]) {
      if (liveIds.has(spaceId)) {
        this._spaceBindingCreatedAt.delete(spaceId);
        continue;
      }
      const created = this._spaceBindingCreatedAt.get(spaceId);
      if (created && now - created.at < SPACE_BINDING_GRACE_MS) continue;
      this.spaceBindings.delete(spaceId);
      this._spaceBindingCreatedAt.delete(spaceId);
      changed = true;
    }
    if (changed) {
      this._persistSpaceBindings();
    }
  }

  _reconcileLaunchingSessions(live, now = Date.now()) {
    if (this.launchingSessions.size === 0) return;
    const termByAddr = live?.termByAddr ?? null;
    const paneByTerm = live?.paneByTerm ?? null;
    for (const [sessionKey, entry] of [...this.launchingSessions.entries()]) {
      if (live?.liveSessionKeys?.has?.(sessionKey)) {
        this.launchingSessions.delete(sessionKey);
        continue;
      }
      const addr = entry?.terminal ?? null;
      const term = addr && termByAddr ? termByAddr.get(addr) : null;
      if (term) {
        entry.seenInTerminals = true;
        const pane = paneByTerm?.get?.(addr) ?? null;
        if (pane?.pane) entry.pane = pane.pane;
        if (pane?.tab) entry.tab = pane.tab;
        const label = term.labels?.[LABEL_SESSION];
        const relabeledAway =
          term.labels &&
          Object.hasOwn(term.labels, LABEL_SESSION) &&
          (typeof label !== "string" || label.trim() !== sessionKey);
        const exitedOrShell =
          (term.state && term.state !== "live") ||
          pane?.program?.shell === true ||
          term?.program?.shell === true;
        if (exitedOrShell || relabeledAway) {
          this.launchingSessions.delete(sessionKey);
        }
        continue;
      }
      if (entry.seenInTerminals || now - (entry.at ?? 0) > LAUNCH_TRACK_GRACE_MS) {
        this.launchingSessions.delete(sessionKey);
      }
    }
  }

  /**
   * Synchronously reconcile active machine, detached previews, and Space stream memory against
   * the current live snapshot BEFORE resolving the sidebar view (zero 1-frame stale flashes).
   */
  syncContext(live) {
    if (!live) return;
    const now = Date.now();
    this._reconcileSpaceBindings(live.spaces, now);
    this._reconcileLaunchingSessions(live, now);
    this.activeMachine = live.activeSpace?.machine ?? null;
    const spaceTabKey = `${live.activeSpace?.id ?? ""}:${live.activeTabId ?? ""}`;
    if (this.lastSpaceTabKey !== null && spaceTabKey !== this.lastSpaceTabKey) {
      this.previewStreamKey = null;
      this.previewSessionKey = null;
    }
    this.lastSpaceTabKey = spaceTabKey;
    if (live.activeSpace?.id && live.activeStreamKey) {
      this.lastFocusedStreamBySpace.set(live.activeSpace.id, live.activeStreamKey);
    }
    if (this.dismissedReportErrors.size > 0) {
      for (const [termAddr, dismissedMsg] of this.dismissedReportErrors) {
        const currentMsg = live.termByAddr?.get(termAddr)?.labels?.[LABEL_REPORT_ERROR]?.trim() || "";
        if (!currentMsg || currentMsg !== dismissedMsg) {
          this.dismissedReportErrors.delete(termAddr);
        }
      }
    }
  }

  isPending(key) {
    return this.pending.has(key);
  }

  pendingValue(key) {
    return this.pending.get(key) ?? null;
  }

  async _withPending(key, value, fn) {
    if (this.pending.has(key)) return { ok: false, duplicate: true };
    this.pending.set(key, value);
    this.notifyViews();
    try {
      return await fn();
    } finally {
      this.pending.delete(key);
      this.notifyViews();
    }
  }

  isMachineReady(machine = null) {
    if (!machine) return true;
    if (!this._hasMachineSnapshot) return true;
    return this.machineLayouts.get(machine) === "ready";
  }

  machineLayout(machine = null) {
    if (!machine) return "ready";
    if (!this._hasMachineSnapshot) return "ready";
    return this.machineLayouts.get(machine) ?? "unavailable";
  }

  streamsBinFor(machine = null) {
    if (!machine) return this.streamsBin;
    if (
      typeof this.streamsBin === "string" &&
      this.streamsBin.length > 0 &&
      !this.streamsBin.includes("/")
    ) {
      return this.streamsBin;
    }
    return "streams";
  }

  recordHostMachine(hostId, machine = null) {
    if (typeof hostId !== "string" || hostId.length === 0) return;
    const targetMachine = machine ?? null;
    const mKey = this._machineKey(targetMachine);
    this.hostToMachine.set(hostId, targetMachine);
    this.machineToHost.set(mKey, hostId);
  }

  machineForHost(hostId) {
    if (!hostId || !this.hostToMachine.has(hostId)) return undefined;
    return this.hostToMachine.get(hostId);
  }

  /**
   * Discover the owning `host_id` of `machine` via `streams catalog label --json` (authoritative
   * even when the machine's catalog has zero Streams). Deduplicates concurrent calls per machine.
   */
  async ensureMachineIdentity(machine = this.activeMachine) {
    const targetMachine = machine ?? null;
    const mKey = this._machineKey(targetMachine);
    if (this.machineToHost.has(mKey) || !this.isMachineReady(targetMachine)) {
      return { ok: true };
    }
    if (this._identityProbes.has(mKey)) {
      return this._identityProbes.get(mKey);
    }
    const promise = (async () => {
      let learned = false;
      try {
        const out = await this.runExec(
          this.streamsBinFor(targetMachine),
          ["catalog", "label", "--json"],
          { on: targetMachine }
        );
        if (out.code === 0) {
          const parsed = parseJsonSafe(out.stdout);
          if (typeof parsed?.host_id === "string" && parsed.host_id.length > 0) {
            this.recordHostMachine(parsed.host_id, targetMachine);
            learned = true;
          }
          return { ok: true };
        }
        if (out.transportError) {
          return {
            ok: false,
            error: extractCliError(out, "could not reach active host").message,
          };
        }
        return { ok: true };
      } finally {
        this._identityProbes.delete(mKey);
        if (learned) {
          this.notifyViews("sidebar");
        }
      }
    })();
    this._identityProbes.set(mKey, promise);
    return promise;
  }

  /**
   * Return a foreign-host pill descriptor (`{ label, state, tooltip }`) when a record belongs
   * to a different host than `activeMachine`, or `null` when it is local to `activeMachine`
   * (or the active machine's host ID has not yet been discovered).
   *
   * `state` is one of `"online" | "loading" | "offline" | "unmapped"`.
   */
  foreignHostBadge(recordOrKey, activeMachine = this.activeMachine) {
    const hostId =
      typeof recordOrKey === "string"
        ? recordOrKey.includes("/")
          ? recordHostId(recordOrKey)
          : recordOrKey.trim() || null
        : recordOrKey?.host_id || recordHostId(recordOrKey?.key);
    if (!hostId) return null;
    const targetMachine = activeMachine ?? null;
    const mKey = this._machineKey(targetMachine);
    const activeHostId = this.machineToHost.get(mKey) ?? null;

    if (this.hostToMachine.has(hostId)) {
      const owner = this.hostToMachine.get(hostId) ?? null;
      if (owner === targetMachine) return null;
      const label = owner ?? "local";
      if (this.isMachineReady(owner)) {
        return {
          label,
          state: "online",
          tooltip: `On ${label}`,
        };
      }
      if (this.machineLayout(owner) === "loading") {
        return {
          label,
          state: "loading",
          tooltip: `Connecting to ${label} — read-only until ready`,
        };
      }
      return {
        label,
        state: "offline",
        tooltip: `${label} is offline — read-only (writes and resume unavailable)`,
      };
    }

    if (activeHostId && !this._identityProbes.has(mKey)) {
      const short = hostId.slice(0, 8);
      return {
        label: short,
        state: "unmapped",
        tooltip: `Host ${short} is not linked yet — visit its space or open a terminal there (read-only)`,
      };
    }

    return null;
  }

  resolveReadMachineForKey(key) {
    const hostId = recordHostId(key);
    if (hostId && this.hostToMachine.has(hostId)) {
      const owner = this.hostToMachine.get(hostId);
      if (this.isMachineReady(owner)) {
        return { machine: owner, owned: true, unavailable: null };
      }
    }
    if (this.isMachineReady(this.activeMachine)) {
      return { machine: this.activeMachine, owned: false, unavailable: null };
    }
    return {
      machine: this.activeMachine,
      owned: false,
      unavailable: this.activeMachine,
    };
  }

  resolveWriteMachineForKey(key) {
    const hostId = recordHostId(key);
    if (!hostId) {
      return { ok: false, error: "record key is missing a host identifier" };
    }
    if (this.hostToMachine.has(hostId)) {
      const owner = this.hostToMachine.get(hostId);
      if (!this.isMachineReady(owner)) {
        return {
          ok: false,
          error: `${owner} is offline — cannot run this action on ${owner}.`,
        };
      }
      return { ok: true, machine: owner };
    }
    return {
      ok: false,
      error: `Host ${hostId.slice(0, 8)} is not linked to an online machine — switch to that machine's space or open a terminal on it.`,
    };
  }

  /**
   * Resolve the owning machine for an owner-only action (writes, resume, document read).
   * Requires an explicit `hostId -> machine` mapping. If the active machine's identity has not
   * yet been queried, runs one bounded `streams catalog label --json` on `activeMachine`.
   */
  async ensureWriteMachineForKey(key) {
    const hostId = recordHostId(key);
    if (!hostId) {
      return { ok: false, error: "record key is missing a host identifier" };
    }
    if (this.hostToMachine.has(hostId)) {
      return this.resolveWriteMachineForKey(key);
    }
    const activeMachine = this.activeMachine ?? null;
    const probeRes = await this.ensureMachineIdentity(activeMachine);
    if (!probeRes.ok) {
      return probeRes;
    }
    return this.resolveWriteMachineForKey(key);
  }

  async runExec(bin, args, { on = null } = {}) {
    try {
      const out = on
        ? await this.exec(bin, args, { on })
        : await this.exec(bin, args);
      if (!out || typeof out !== "object") {
        return { code: -1, stdout: "", stderr: "empty command response", transportError: true };
      }
      return {
        code: typeof out.code === "number" ? out.code : -1,
        stdout: typeof out.stdout === "string" ? out.stdout : "",
        stderr: typeof out.stderr === "string" ? out.stderr : "",
        transportError: Boolean(out.transportError),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { code: -1, stdout: "", stderr: msg, transportError: true };
    }
  }

  homeDirFor(machine = null) {
    if (!machine) return this.homeDir;
    return this.homeDirByMachine.get(machine) ?? null;
  }

  async ensureHomeDir(machine) {
    if (!machine) return this.homeDir;
    if (this.homeDirByMachine.has(machine)) {
      return this.homeDirByMachine.get(machine);
    }
    if (!this.isMachineReady(machine)) return null;
    if (this._homeDirPromises.has(machine)) {
      return this._homeDirPromises.get(machine);
    }
    const promise = (async () => {
      try {
        const out = await this.runExec("sh", ["-c", 'printf %s "$HOME"'], { on: machine });
        if (out.code === 0) {
          const resolved = out.stdout.trim();
          if (resolved.length > 0) {
            this.homeDirByMachine.set(machine, resolved);
            this.notifyViews("all");
            return resolved;
          }
        }
        return null;
      } finally {
        this._homeDirPromises.delete(machine);
      }
    })();
    this._homeDirPromises.set(machine, promise);
    return promise;
  }

  reportActionError(title, message, { level = "error", copyText = null, copyLabel = null } = {}) {
    const cleanTitle = title || "Streams error";
    const cleanMessage = message || "Operation failed";
    this.actionError = {
      title: cleanTitle,
      message: cleanMessage,
      level,
      copyText,
      copyLabel,
      at: Date.now(),
    };
    try {
      this.notifyToast?.({ title: cleanTitle, body: cleanMessage, level });
    } catch {
      // Non-fatal if runtime rejects notification outside active window
    }
    this.notifyViews();
  }

  clearActionError() {
    this.actionError = null;
    this.notifyViews();
  }

  clearReadError() {
    this.readError = null;
    this._getListEntry().error = null;
    this.notifyViews();
  }

  dismissReportError(terminal, message) {
    if (!terminal || !message) return;
    this.dismissedReportErrors.set(terminal, message);
    this.notifyViews();
  }

  isReportErrorDismissed(reportError) {
    if (!reportError?.terminal || !reportError?.message) return false;
    return this.dismissedReportErrors.get(reportError.terminal) === reportError.message;
  }

  /** Read `streams config get herdr --json` from the local desktop running herdr-app. */
  async ensureConfig({ force = false } = {}) {
    if (!force) {
      if (this.configPromise) return this.configPromise;
      if (this.configLoaded) return this.herdrConfig;
    }
    const gen = ++this._configGen;
    const promise = (async () => {
      try {
        const out = await this.runExec(this.streamsBinFor(null), ["config", "get", "herdr", "--json"]);
        if (gen !== this._configGen) {
          return this.configPromise ?? this.herdrConfig;
        }
        if (out.code === 0) {
          const parsed = parseJsonSafe(out.stdout);
          const herdr = parsed?.herdr ?? parsed ?? {};
          const tabNaming = herdr?.naming?.tab ?? herdr?.tab_naming ?? true;
          const workspaceNaming = herdr?.naming?.workspace ?? herdr?.workspace_naming ?? true;
          const viewerMode = herdr?.viewer?.mode ?? herdr?.viewer_mode ?? "editor";
          const viewerRemoteMode = herdr?.viewer?.remote_mode ?? null;
          const viewerPlacement = herdr?.viewer?.placement ?? herdr?.viewer_placement ?? "pane-right";
          this.herdrConfig = {
            tab_naming: Boolean(tabNaming),
            workspace_naming: Boolean(workspaceNaming),
            viewer_mode: viewerMode,
            viewer_remote_mode: viewerRemoteMode,
            viewer_placement: viewerPlacement,
          };
          this.tabNaming = this.herdrConfig.tab_naming;
          this.workspaceNaming = this.herdrConfig.workspace_naming;
        }
      } catch {
        // Keep defaults if config read fails
      } finally {
        if (gen === this._configGen) {
          this.configLoaded = true;
          this.configPromise = null;
        }
      }
      if (gen !== this._configGen) {
        return this.configPromise ?? this.herdrConfig;
      }
      return this.herdrConfig;
    })();
    this.configPromise = promise;
    return promise;
  }

  publishSharedTerminals(running = this._lastRunning) {
    if (!this.publishShared) return;
    const payload = buildSharedTerminalMarks({
      sessions: this.sessions,
      running,
      staleSessionKeys: this.staleSessionKeys,
    });
    const json = JSON.stringify(payload);
    if (json === this._lastPublishedSharedJson) return;
    this._lastPublishedSharedJson = json;
    try {
      this.publishShared(SHARED_TERMINAL_MARKS_KEY, payload);
    } catch {
      // Non-fatal if runtime rejects shared write outside frame
    }
  }

  _setPreferredView(view, { persist = false } = {}) {
    if (!VALID_PREFERRED_VIEWS.has(view)) return;
    if (this.preferredView === view) return;
    this.preferredView = view;
    if (persist) {
      this.onPreferenceChange?.("preferredView", view);
    }
  }

  _setHostScopeValue(scope) {
    const normalized = scope === "all" ? "all" : "local";
    if (this.hostScope === normalized) return false;
    this.hostScope = normalized;
    this.onPreferenceChange?.("hostScope", normalized);
    return true;
  }

  /**
   * Fetch host Streams for a specific `(machine, scope)` bucket.
   * Captures the target bucket and a per-bucket sequence before `await` so delayed responses
   * never overwrite another machine/scope bucket or a newer request for the same bucket.
   */
  async _fetchHostStreams({
    machine = this.activeMachine,
    scope = this.hostScope,
    force = false,
    notify = true,
  } = {}) {
    const targetMachine = machine ?? null;
    const targetScope = scope === "all" ? "all" : "local";
    const bucket = this._getListEntry(targetMachine, targetScope);
    const token = this._listToken(targetMachine, targetScope);
    if (!force && bucket.loaded && bucket.fetchedToken === token) {
      return { ok: true, items: this.getStreamList(targetMachine, targetScope).items, bucket };
    }
    const reqSeq = ++bucket.seq;
    if (!this.isMachineReady(targetMachine)) {
      const msg = `${targetMachine} is unavailable`;
      if (bucket.seq === reqSeq) {
        bucket.error = msg;
        if (notify) this.notifyViews("sidebar");
      }
      return { ok: false, error: msg, bucket };
    }

    const args = ["stream", "list"];
    if (targetScope === "local") args.push("--local");
    args.push("--all", "--json", "--fields", HOST_STREAM_LIST_FIELDS);

    const mKey = this._machineKey(targetMachine);
    bucket.inFlight += 1;
    let listOut;
    try {
      const listPromise = this.runExec(this.streamsBinFor(targetMachine), args, {
        on: targetMachine,
      });
      if (targetScope === "all" && !this.machineToHost.has(mKey)) {
        void this.ensureMachineIdentity(targetMachine);
      }
      listOut = await listPromise;
    } finally {
      bucket.inFlight = Math.max(0, bucket.inFlight - 1);
    }
    if (bucket.seq !== reqSeq) {
      return { ok: false, stale: true, bucket };
    }
    if (listOut.code !== 0) {
      const err = extractCliError(listOut, "host Streams are unavailable");
      bucket.error = err.message;
      if (notify) this.notifyViews("sidebar");
      return { ok: false, error: err.message, bucket };
    }
    const parsed = parseJsonSafe(listOut.stdout);
    if (!parsed || !Array.isArray(parsed.items)) {
      bucket.error = "unexpected stream list response from streams";
      if (notify) this.notifyViews("sidebar");
      return { ok: false, error: bucket.error, bucket };
    }
    const items = parsed.items.map(normalizeStream).filter(Boolean);
    if (targetScope === "local") {
      for (const item of items) {
        if (item.host_id) this.recordHostMachine(item.host_id, targetMachine);
      }
    }
    const keys = [];
    for (const item of items) {
      this._upsertStream(item, { detail: false });
      keys.push(item.key);
    }
    bucket.keys = keys;
    bucket.unreadable = Array.isArray(parsed.unreadable) ? parsed.unreadable : [];
    bucket.error = null;
    bucket.loaded = true;
    bucket.fetchedToken = token;
    this.publishSharedTerminals();
    if (notify) this.notifyViews("auto");
    return { ok: true, items: this.getStreamList(targetMachine, targetScope).items, bucket };
  }

  async ensureHostStreams(
    force = false,
    { machine = this.activeMachine, scope = this.hostScope } = {}
  ) {
    const res = await this._fetchHostStreams({ machine, scope, force });
    return res.ok ? res.items : null;
  }

  setHostScope(scope) {
    if (!this._setHostScopeValue(scope)) {
      return this.ensureHostStreams(false);
    }
    this.notifyViews();
    return this.ensureHostStreams(false);
  }

  setView(view) {
    this._setPreferredView(view, { persist: true });
    if (view === "all") {
      this.previewStreamKey = null;
      this.previewSessionKey = null;
      this.notifyViews();
      return this.ensureHostStreams(false);
    }
    if (view === "session") {
      this.previewStreamKey = null;
      this.previewSessionKey = null;
    } else if (view === "stream") {
      this.previewSessionKey = null;
    }
    this.notifyViews();
    return Promise.resolve(null);
  }

  returnToCurrent({ isEnrolled = true } = {}) {
    this.previewStreamKey = null;
    this.previewSessionKey = null;
    this._setPreferredView(isEnrolled ? "session" : "stream");
    this.notifyViews();
  }

  backToStream() {
    this.previewSessionKey = null;
    this._setPreferredView("stream");
    this.notifyViews();
  }

  async inspectStream(streamKey) {
    if (!streamKey) {
      this.previewStreamKey = null;
      this.previewSessionKey = null;
      this._setPreferredView("all");
      this.notifyViews();
      return null;
    }
    this.previewStreamKey = streamKey;
    this.previewSessionKey = null;
    this._setPreferredView("stream");
    this.notifyViews();
    const target = this.resolveReadMachineForKey(streamKey);
    if (target.unavailable) {
      this.reportActionError("Could not load Stream", `${target.unavailable} is offline`);
      return null;
    }
    const res = await this._fetchStream(streamKey, target.machine, {
      fallbackError: "saved Stream view is unavailable",
    });
    if (!res.ok) {
      this.reportActionError("Could not load Stream", res.error);
      return null;
    }
    this.actionError = null;
    this.notifyViews("auto");
    return res.stream;
  }

  async previewSession(sessionKey, streamKey = null) {
    if (!sessionKey) {
      this.previewSessionKey = null;
      this.notifyViews();
      return null;
    }
    this.previewSessionKey = sessionKey;
    if (streamKey) {
      this.previewStreamKey = streamKey;
    }
    this._setPreferredView("session");
    this.notifyViews();
    const target = this.resolveReadMachineForKey(sessionKey);
    if (target.unavailable) {
      this.reportActionError("Could not load Session", `${target.unavailable} is offline`);
      return null;
    }
    const res = await this._fetchSession(sessionKey, target.machine, {
      fallbackError: "saved Session view is unavailable",
    });
    if (!res.ok) {
      this.reportActionError("Could not load Session", res.error);
      return null;
    }
    if (!this.previewStreamKey && res.session.stream) {
      this.previewStreamKey = res.session.stream;
    }
    this.actionError = null;
    this.notifyViews("auto");
    return res.session;
  }

  async selectStreamFromAll(
    streamKey,
    { spaces = [], panes = [], terminalList = [], agents = [] } = {},
    { run } = {}
  ) {
    if (!streamKey) return null;
    const live = findLivePaneForStream({
      streamKey,
      spaces,
      panes,
      terminalList,
      agents,
      sessions: this.sessions,
    });
    if (live) {
      this._setPreferredView("stream");
      this.previewStreamKey = null;
      this.previewSessionKey = null;
      run?.("pane.focus", { pane: live.pane });
      this.notifyViews();
      return { focused: true, pane: live.pane, terminal: live.terminal };
    }
    const stream = await this.inspectStream(streamKey);
    return { focused: false, stream };
  }

  async selectSessionFromStream(
    sessionKey,
    streamKey,
    { panes = [], terminalList = [], agents = [] } = {},
    { run } = {}
  ) {
    if (!sessionKey) return null;
    const live = findLivePaneForSession({
      sessionKey,
      panes,
      terminalList,
      agents,
    });
    if (live) {
      this._setPreferredView("session");
      this.previewStreamKey = null;
      this.previewSessionKey = null;
      run?.("pane.focus", { pane: live.pane });
      this.notifyViews();
      return { focused: true, pane: live.pane, terminal: live.terminal };
    }
    const session = await this.previewSession(sessionKey, streamKey);
    return { focused: false, session };
  }

  _invalidateForMutation(machine = undefined) {
    const activeBucket = this._getListEntry();
    const shouldRefetchActive = activeBucket.inFlight > 0 && !activeBucket.loaded;
    this.readGeneration += 1;
    if (machine !== undefined) {
      this._bumpMachineEpoch(machine);
    } else {
      this._globalEpoch += 1;
    }
    this.inFlightKey = null;
    this.inFlightPromise = null;
    for (const bucket of this.lists.values()) {
      bucket.seq += 1;
    }
    if (shouldRefetchActive) {
      void this._fetchHostStreams({ force: true });
    }
  }

  /**
   * Targeted, authoritative post-mutation refresh: invalidates pre-mutation reads and epochs,
   * re-reads the affected Session and Stream(s), republishes `terminal.marks`, and wakes views.
   */
  async refreshAfterMutation({
    sessionKey = null,
    streamKey = null,
    extraStreamKeys = [],
    machine = undefined,
  } = {}) {
    const readTarget =
      machine !== undefined
        ? { machine, unavailable: this.isMachineReady(machine) ? null : machine }
        : this.resolveReadMachineForKey(sessionKey ?? streamKey);
    const targetMachine = readTarget.unavailable ? null : readTarget.machine;
    this._invalidateForMutation(readTarget.unavailable ? undefined : targetMachine);

    let resolvedStreamKey = streamKey ?? null;
    if (sessionKey && !readTarget.unavailable) {
      const res = await this._fetchSession(sessionKey, targetMachine);
      if (res.ok && !resolvedStreamKey && res.session.stream) {
        resolvedStreamKey = res.session.stream;
      }
    }

    const streamKeysToRefresh = [];
    if (resolvedStreamKey) streamKeysToRefresh.push(resolvedStreamKey);
    for (const k of extraStreamKeys ?? []) {
      if (k && !streamKeysToRefresh.includes(k)) streamKeysToRefresh.push(k);
    }

    for (const stKey of streamKeysToRefresh) {
      const streamTarget =
        machine !== undefined ? readTarget : this.resolveReadMachineForKey(stKey);
      if (streamTarget.unavailable) continue;
      await this._fetchStream(stKey, streamTarget.machine);
    }

    this.publishSharedTerminals();
    this.notifyViews("auto");
  }

  async _mutate({
    pendingKey,
    pendingValue = true,
    entityKey,
    errorTitle,
    fallbackError,
    args,
    refreshSessionKey = null,
    refreshStreamKey = null,
    extraStreamKeys = [],
    resultExtra = null,
  }) {
    return this._withPending(pendingKey, pendingValue, async () => {
      const target = await this.ensureWriteMachineForKey(entityKey);
      if (!target.ok) {
        this.reportActionError(errorTitle, target.error);
        return { ok: false, error: target.error };
      }
      const out = await this.runExec(this.streamsBinFor(target.machine), args, {
        on: target.machine,
      });
      if (out.code !== 0) {
        const err = extractCliError(out, fallbackError);
        this.reportActionError(errorTitle, err.message);
        return { ok: false, error: err.message };
      }
      this.actionError = null;
      this.lastCompletedKey = null;
      await this.refreshAfterMutation({
        sessionKey: refreshSessionKey,
        streamKey: refreshStreamKey,
        extraStreamKeys,
        machine: target.machine,
      });
      return { ok: true, ...(resultExtra ?? {}) };
    });
  }

  async dropReference(sessionKey, refKey, streamKey = null) {
    if (!sessionKey || !refKey) return { ok: false, error: "missing session or reference key" };
    return this._mutate({
      pendingKey: `drop:${sessionKey}\0${refKey}`,
      entityKey: sessionKey,
      errorTitle: "Could not drop reference",
      fallbackError: "could not drop reference",
      args: ["session", "edit", sessionKey, "--drop-reference", refKey],
      refreshSessionKey: sessionKey,
      refreshStreamKey: streamKey,
    });
  }

  async setSessionStatus(sessionKey, status, streamKey = null) {
    if (!sessionKey || !SESSION_STATUSES.includes(status)) {
      const msg = `invalid status: ${status}`;
      this.reportActionError("Could not update status", msg);
      return { ok: false, error: msg };
    }
    return this._mutate({
      pendingKey: `status:${sessionKey}`,
      entityKey: sessionKey,
      errorTitle: "Could not update status",
      fallbackError: "could not update Session status",
      args: ["session", "edit", sessionKey, "--status", status],
      refreshSessionKey: sessionKey,
      refreshStreamKey: streamKey,
    });
  }

  async renameSession(sessionKey, newTitle, streamKey = null) {
    const trimmed = typeof newTitle === "string" ? newTitle.trim() : "";
    if (!sessionKey || !trimmed) {
      const msg = !sessionKey ? "missing Session key" : "Title cannot be empty.";
      this.reportActionError("Could not rename Session", msg);
      return { ok: false, error: msg };
    }
    return this._mutate({
      pendingKey: `rename:${sessionKey}`,
      entityKey: sessionKey,
      errorTitle: "Could not rename Session",
      fallbackError: "could not rename Session",
      args: ["session", "edit", sessionKey, "--title", trimmed],
      refreshSessionKey: sessionKey,
      refreshStreamKey: streamKey,
      resultExtra: { title: trimmed },
    });
  }

  async renameStream(streamKey, newTitle) {
    const trimmed = typeof newTitle === "string" ? newTitle.trim() : "";
    if (!streamKey || !trimmed) {
      const msg = !streamKey ? "missing Stream key" : "Title cannot be empty.";
      this.reportActionError("Could not rename Stream", msg);
      return { ok: false, error: msg };
    }
    return this._mutate({
      pendingKey: `rename:${streamKey}`,
      entityKey: streamKey,
      errorTitle: "Could not rename Stream",
      fallbackError: "could not rename Stream",
      args: ["stream", "edit", streamKey, "--title", trimmed],
      refreshStreamKey: streamKey,
      resultExtra: { title: trimmed },
    });
  }

  async _relabelLiveSessionStream({
    sessionKey,
    targetStreamKey,
    live = null,
    terminalList = [],
    panes = [],
    agents = [],
  }) {
    const liveTermAddress =
      live?.paneBySession?.get?.(sessionKey)?.terminal ??
      findLivePaneForSession({ sessionKey, panes, terminalList, agents })?.terminal ??
      null;
    if (!liveTermAddress) {
      this.actionError = null;
      return;
    }
    const labelOut = await this.runExec(this.hcBin, [
      "label",
      liveTermAddress,
      `${LABEL_STREAM}=${targetStreamKey}`,
    ]);
    if (labelOut.code !== 0) {
      const err = extractCliError(labelOut, "could not update terminal label");
      this.reportActionError("Moved Session, label unchanged", err.message, {
        level: "warning",
      });
    } else {
      this.actionError = null;
    }
  }

  async moveSessionToStream({
    sessionKey,
    sourceStreamKey = null,
    targetStreamKey,
    live = null,
    terminalList = [],
    panes = [],
    agents = [],
  } = {}) {
    if (!sessionKey || !targetStreamKey) {
      const msg = "missing Session or target Stream key";
      this.reportActionError("Could not move Session", msg);
      return { ok: false, error: msg };
    }
    if (sourceStreamKey && targetStreamKey === sourceStreamKey) {
      return { ok: true, streamKey: targetStreamKey };
    }
    const sessHost = recordHostId(sessionKey);
    const targetHost = recordHostId(targetStreamKey);
    if (sessHost && targetHost && sessHost !== targetHost) {
      const msg = "Sessions can only move to a Stream on the same host.";
      this.reportActionError("Could not move Session", msg);
      return { ok: false, error: msg };
    }

    return this._withPending(`move:${sessionKey}`, true, async () => {
      const target = await this.ensureWriteMachineForKey(sessionKey);
      if (!target.ok) {
        this.reportActionError("Could not move Session", target.error);
        return { ok: false, error: target.error };
      }

      const out = await this.runExec(
        this.streamsBinFor(target.machine),
        ["session", "edit", sessionKey, "--stream", targetStreamKey],
        { on: target.machine }
      );
      if (out.code !== 0) {
        const err = extractCliError(out, "could not move Session");
        this.reportActionError("Could not move Session", err.message);
        return { ok: false, error: err.message };
      }

      await this._relabelLiveSessionStream({
        sessionKey,
        targetStreamKey,
        live,
        terminalList,
        panes,
        agents,
      });

      this.lastCompletedKey = null;
      await this.refreshAfterMutation({
        sessionKey,
        streamKey: targetStreamKey,
        extraStreamKeys:
          sourceStreamKey && sourceStreamKey !== targetStreamKey ? [sourceStreamKey] : [],
        machine: target.machine,
      });
      return { ok: true, streamKey: targetStreamKey };
    });
  }

  async createStreamAndMoveSession({
    sessionKey,
    sourceStreamKey = null,
    title,
    live = null,
    terminalList = [],
    panes = [],
    agents = [],
  } = {}) {
    const trimmed = typeof title === "string" ? title.trim() : "";
    if (!sessionKey || !trimmed) {
      const msg = !sessionKey ? "missing Session key" : "Stream title cannot be empty.";
      this.reportActionError("Could not create Stream", msg);
      return { ok: false, error: msg };
    }

    return this._withPending(`move:${sessionKey}`, true, async () => {
      const target = await this.ensureWriteMachineForKey(sessionKey);
      if (!target.ok) {
        this.reportActionError("Could not create Stream", target.error);
        return { ok: false, error: target.error };
      }

      const createOut = await this.runExec(
        this.streamsBinFor(target.machine),
        ["stream", "create", "--title", trimmed, "--json"],
        { on: target.machine }
      );
      if (createOut.code !== 0) {
        const err = extractCliError(createOut, "could not create Stream");
        this.reportActionError("Could not create Stream", err.message);
        return { ok: false, error: err.message };
      }

      const parsed = parseJsonSafe(createOut.stdout);
      const created = normalizeStream(parsed);
      if (!created?.key) {
        const msg = "stream create returned invalid JSON";
        this.reportActionError("Could not create Stream", msg);
        return { ok: false, error: msg };
      }

      this._upsertStream(created, { detail: false, machine: target.machine });
      for (const scope of ["local", "all"]) {
        const bucket = this._getListEntry(target.machine, scope);
        if (bucket.loaded && !bucket.keys.includes(created.key)) {
          bucket.keys = [created.key, ...bucket.keys];
        }
      }

      const moveOut = await this.runExec(
        this.streamsBinFor(target.machine),
        ["session", "edit", sessionKey, "--stream", created.key],
        { on: target.machine }
      );
      if (moveOut.code !== 0) {
        const err = extractCliError(moveOut, "could not move Session to new Stream");
        this.reportActionError("Created Stream, could not move Session", err.message);
        await this.refreshAfterMutation({
          streamKey: created.key,
          machine: target.machine,
        });
        return { ok: false, error: err.message, streamKey: created.key };
      }

      await this._relabelLiveSessionStream({
        sessionKey,
        targetStreamKey: created.key,
        live,
        terminalList,
        panes,
        agents,
      });

      this.lastCompletedKey = null;
      await this.refreshAfterMutation({
        sessionKey,
        streamKey: created.key,
        extraStreamKeys:
          sourceStreamKey && sourceStreamKey !== created.key ? [sourceStreamKey] : [],
        machine: target.machine,
      });
      return { ok: true, streamKey: created.key };
    });
  }

  async _bulkSetStreamSessionsStatus(streamKey, targetStatus, predicate) {
    if (!streamKey) return { ok: false, error: "missing Stream key", updated: [] };
    const errorTitle =
      targetStatus === "parked" ? "Could not park all sessions" : "Could not close all sessions";
    const pendingLabel = targetStatus === "parked" ? "Parking…" : "Closing…";
    return this._withPending(`stream:${streamKey}`, pendingLabel, async () => {
      const target = await this.ensureWriteMachineForKey(streamKey);
      if (!target.ok) {
        this.reportActionError(errorTitle, target.error);
        return { ok: false, error: target.error, updated: [] };
      }
      const targetMachine = target.machine;
      const bin = this.streamsBinFor(targetMachine);
      let stream = this.streams.get(streamKey) ?? null;
      if (!stream || !stream.detail) {
        const showOut = await this.runExec(bin, ["stream", "show", streamKey, "--json"], {
          on: targetMachine,
        });
        if (showOut.code !== 0) {
          const err = extractCliError(showOut, `could not load ${streamKey}`);
          this.reportActionError(errorTitle, err.message);
          return { ok: false, error: err.message, updated: [] };
        }
        stream = normalizeStream(parseJsonSafe(showOut.stdout));
        if (!stream) {
          const msg = "invalid stream show JSON";
          this.reportActionError(errorTitle, msg);
          return { ok: false, error: msg, updated: [] };
        }
        this._upsertStream(stream, { detail: true });
      }
      const targets = (stream?.sessions ?? []).filter(predicate);
      if (targets.length === 0) {
        return { ok: true, updated: [] };
      }
      const updated = [];
      for (const sess of targets) {
        const out = await this.runExec(
          bin,
          ["session", "edit", sess.key, "--status", targetStatus],
          { on: targetMachine }
        );
        if (out.code !== 0) {
          const err = extractCliError(out, `could not update ${sess.key}`);
          const msg = `Failed on ${sess.title || sess.key}: ${err.message}`;
          this.lastCompletedKey = null;
          if (updated.length > 0) {
            await this.refreshAfterMutation({ streamKey, machine: targetMachine });
          }
          this.reportActionError(errorTitle, msg);
          return { ok: false, error: msg, updated, failed: sess.key };
        }
        updated.push(sess.key);
      }
      this.actionError = null;
      this.lastCompletedKey = null;
      await this.refreshAfterMutation({ streamKey, machine: targetMachine });
      return { ok: true, updated };
    });
  }

  async parkAllSessions(streamKey) {
    return this._bulkSetStreamSessionsStatus(
      streamKey,
      "parked",
      (s) => s.status === "active" || s.status === "waiting" || s.status === "blocked"
    );
  }

  async closeAllSessions(streamKey) {
    return this._bulkSetStreamSessionsStatus(
      streamKey,
      "closed",
      (s) => s.status !== "done" && s.status !== "closed"
    );
  }

  async deleteStream(streamKey) {
    if (!streamKey) return { ok: false, error: "missing Stream key" };
    return this._withPending(`stream:${streamKey}`, "Deleting…", async () => {
      const target = await this.ensureWriteMachineForKey(streamKey);
      if (!target.ok) {
        this.reportActionError("Could not delete Stream", target.error);
        return { ok: false, error: target.error };
      }
      const out = await this.runExec(
        this.streamsBinFor(target.machine),
        ["stream", "delete", streamKey, "--json"],
        { on: target.machine }
      );
      if (out.code !== 0) {
        const err = extractCliError(out, `could not delete ${streamKey}`);
        this.reportActionError("Could not delete Stream", err.message);
        return { ok: false, error: err.message };
      }
      this.actionError = null;
      this.streams.delete(streamKey);
      for (const bucket of this.lists.values()) {
        bucket.keys = bucket.keys.filter((k) => k !== streamKey);
      }
      this._invalidateForMutation(target.machine);
      if (this.previewStreamKey === streamKey) {
        this.previewStreamKey = null;
        this.previewSessionKey = null;
        this._setPreferredView("all");
      }
      this.lastCompletedKey = null;
      this.publishSharedTerminals();
      this.notifyViews("auto");
      return { ok: true, key: streamKey };
    });
  }

  streamTitle(streamKey) {
    if (!streamKey) return "";
    return this.streams.get(streamKey)?.title || streamKey;
  }

  _computeFrameSig(running = this._lastRunning) {
    if (!running || running.size === 0) return "";
    const parts = [];
    for (const [term, sk] of running) {
      if (this.staleSessionKeys.has(sk)) continue;
      const sess = this.sessions.get(sk);
      const stTitle = sess?.stream ? this.streamTitle(sess.stream) : "";
      parts.push(
        `${term}:${sk}:${sess?.title ?? ""}:${sess?.status ?? ""}:${sess?.stream ?? ""}:${stTitle}`
      );
    }
    parts.sort();
    return parts.join("|");
  }

  /**
   * Wake mounted views. Defaults to `"sidebar"` so sidebar-only UI updates (menus, pending
   * states, previews, errors) never redraw pane headers; `"auto"` checks whether any live
   * terminal's Session/Stream header info actually changed and wakes `"all"` only when it did.
   */
  notifyViews(scope = "sidebar") {
    if (!this.notify) return;
    if (scope === "auto") {
      const frameSig = this._computeFrameSig();
      if (frameSig !== this._lastFrameSig) {
        this._lastFrameSig = frameSig;
        this.notify("all");
      } else {
        this.notify("sidebar");
      }
      return;
    }
    this.notify(scope);
  }

  /**
   * Scoped fetcher 1: ensure the active tab's focused enrolled Session and its Stream have fresh
   * detail for the current cache tokens.
   */
  async _syncActiveTarget({ live, activeMachine, gen }) {
    const running = live.runningByTerm;
    const visibleTerminals = live.visibleTerminals;
    const focusedTerminal = live.focusedTerminal;

    const candidates = [];
    if (
      focusedTerminal &&
      visibleTerminals.includes(focusedTerminal) &&
      running.has(focusedTerminal)
    ) {
      candidates.push(focusedTerminal);
    }
    for (const term of visibleTerminals) {
      if (running.has(term) && !candidates.includes(term)) {
        candidates.push(term);
      }
    }

    let primaryTerm = null;
    let primarySession = null;
    for (const term of candidates) {
      const sessionKey = running.get(term);
      const cached = this.sessions.get(sessionKey);
      if (cached?.detail && cached.detailToken === this._sessionToken(sessionKey, activeMachine)) {
        primaryTerm = term;
        primarySession = cached;
        break;
      }
      const res = await this._fetchSession(sessionKey, activeMachine, { gen });
      if (res.stale) return { ok: false, stale: true };
      if (res.ok) {
        primaryTerm = term;
        primarySession = res.session;
        break;
      }
      if (res.notFound) {
        this.staleSessionKeys.add(sessionKey);
        continue;
      }
      return { ok: false, error: res.error, skipTerm: null };
    }

    let activeStream = null;
    if (primarySession) {
      const streamKey = primarySession.stream || `${primarySession.host_id}/${primarySession.stream_id}`;
      const cachedStream = this.streams.get(streamKey);
      if (cachedStream?.detail && cachedStream.detailToken === this._streamToken(streamKey, activeMachine)) {
        activeStream = cachedStream;
      } else {
        const res = await this._fetchStream(streamKey, activeMachine, { gen });
        if (res.stale) return { ok: false, stale: true };
        if (!res.ok) return { ok: false, error: res.error, skipTerm: primaryTerm };
        activeStream = res.stream;
      }
      if (live.activeSpace?.id && activeStream?.key) {
        this.lastFocusedStreamBySpace.set(live.activeSpace.id, activeStream.key);
      }
    }

    return { ok: true, primaryTerm, primarySession, activeStream };
  }

  /**
   * Scoped fetcher 2: batch-refresh off-tab live enrolled terminals grouped by machine,
   * skipping offline/loading machines and any session whose `fetchedToken` is already current.
   */
  async _syncOffTabMarks({ live, skipTerm = null, skipMachines = new Set(), gen }) {
    const missingByMachine = new Map();
    for (const [term, sk] of live.runningByTerm) {
      if (term === skipTerm || this.staleSessionKeys.has(sk)) continue;
      const termMachine = parseTerminalAddress(term)?.machine ?? null;
      if (skipMachines.has(termMachine) || !this.isMachineReady(termMachine)) continue;
      const token = this._sessionToken(sk, termMachine);
      if (this.sessions.get(sk)?.fetchedToken === token) continue;
      const byKey = missingByMachine.get(termMachine) ?? new Map();
      byKey.set(sk, token);
      missingByMachine.set(termMachine, byKey);
    }

    for (const [termMachine, keyTokens] of missingByMachine) {
      const listArgs = ["session", "list"];
      for (const sk of keyTokens.keys()) {
        listArgs.push("--key", sk);
      }
      listArgs.push("--all", "--fields", "key,stream_id,title,status,recap,next", "--json");
      const listOut = await this.runExec(this.streamsBinFor(termMachine), listArgs, {
        on: termMachine,
      });
      if (gen !== this.readGeneration) return false;
      if (listOut.code === 0) {
        const parsed = parseJsonSafe(listOut.stdout);
        for (const raw of parsed?.items ?? []) {
          const sess = normalizeSession(raw);
          if (sess) {
            this._upsertSession(sess, { detail: false, token: keyTokens.get(sess.key) ?? null });
          }
        }
      }
    }
    return true;
  }

  /**
   * Scoped fetcher 3: refresh detached preview Stream/Session when their cache token changed.
   */
  async _syncPreviews({ activeStreamKey, gen }) {
    if (this.previewStreamKey && this.previewStreamKey !== activeStreamKey) {
      const pTarget = this.resolveReadMachineForKey(this.previewStreamKey);
      if (!pTarget.unavailable) {
        const cached = this.streams.get(this.previewStreamKey);
        if (!(cached?.detail && cached.detailToken === this._streamToken(this.previewStreamKey, pTarget.machine))) {
          const res = await this._fetchStream(this.previewStreamKey, pTarget.machine, { gen });
          if (res.stale) return;
        }
      }
    }
    if (this.previewSessionKey) {
      const sTarget = this.resolveReadMachineForKey(this.previewSessionKey);
      if (!sTarget.unavailable) {
        const cached = this.sessions.get(this.previewSessionKey);
        if (!(cached?.detail && cached.detailToken === this._sessionToken(this.previewSessionKey, sTarget.machine))) {
          await this._fetchSession(this.previewSessionKey, sTarget.machine, { gen });
        }
      }
    }
  }

  _learnHostsFromTerminals(terminalList = [], running = null) {
    if (running) {
      for (const [addr, sessionKey] of running) {
        const termMachine = parseTerminalAddress(addr)?.machine ?? null;
        const hostId = recordHostId(sessionKey);
        if (hostId) this.recordHostMachine(hostId, termMachine);
      }
    }
    for (const term of terminalList ?? []) {
      const parsed = parseTerminalAddress(term);
      if (!parsed) continue;
      const sessionHost = recordHostId(term.labels?.[LABEL_SESSION]);
      if (sessionHost) this.recordHostMachine(sessionHost, parsed.machine);
      const streamHost = recordHostId(term.labels?.[LABEL_STREAM]);
      if (streamHost) this.recordHostMachine(streamHost, parsed.machine);
    }
  }

  _buildObservation({
    allSpaces = null,
    spaces = [],
    activeSpace,
    activeTabId = null,
    visibleTerminals = [],
    focusedTerminal = null,
    terminalList = [],
    panes = [],
    agents = [],
    machineList,
  }, live = null) {
    const resolvedLive =
      live ??
      indexLive(
        {
          allSpaces,
          spaces,
          activeSpace,
          activeTabId,
          visibleTerminals,
          focusedTerminal,
          terminalList,
          panes,
          agents,
        },
        {
          sessions: this.sessions,
          staleSessionKeys: this.staleSessionKeys,
          lastFocusedStreamBySpace: this.lastFocusedStreamBySpace,
        }
      );
    const running = resolvedLive.runningByTerm;
    const visible = resolvedLive.visibleTerminals;
    const terminalSessions = visible
      .filter((t) => running.has(t))
      .map((t) => `${t}=${running.get(t)}`);
    const allRunningSessions = [...running.entries()]
      .map(([t, s]) => `${t}=${s}`)
      .sort();
    const machineStates = Array.isArray(machineList)
      ? machineList
          .filter((m) => m && typeof m.name === "string" && m.name.length > 0)
          .map((m) => `${m.name}=${m.layout ?? "ready"}`)
          .sort()
      : this._hasMachineSnapshot
        ? [...this.machineLayouts.entries()]
            .map(([name, layout]) => `${name}=${layout}`)
            .sort()
        : [];
    const noticeToken = observeNoticeToken(terminalList, LABEL_SAVED);
    const observation = {
      activeSpace,
      activeTabId,
      visibleTerminals: visible,
      focusedTerminal,
      terminalSessions,
      allRunningSessions,
      noticeToken,
      machineStates,
      hostScope: this.hostScope,
    };
    return {
      live: resolvedLive,
      observation,
      key: computeObservationKey(observation),
    };
  }

  /**
   * Compute the canonical observation key for a desktop snapshot without mutating coordinator
   * state. Pass a precomputed `live` index (e.g. from `renderSidebar`) to avoid re-indexing.
   */
  peekObservationKey(snap, live = null) {
    return this._buildObservation(snap ?? {}, live).key;
  }

  /**
   * Observe current reactive desktop state and trigger a refresh only when the
   * observation key changed (or when `force` is true or the fallback timer elapsed).
   */
  observe({
    allSpaces = null,
    spaces = [],
    activeSpace,
    activeTabId = null,
    visibleTerminals = [],
    focusedTerminal = null,
    terminalList = [],
    panes = [],
    agents = [],
    machineList,
    force = false,
    reloadConfig = false,
    contextSynced = false,
    now = Date.now(),
  }) {
    if (Array.isArray(machineList)) {
      const prevLayouts = new Map(this.machineLayouts);
      this._hasMachineSnapshot = true;
      this.machineLayouts.clear();
      for (const m of machineList) {
        if (m && typeof m.name === "string" && m.name.length > 0) {
          const layout = m.layout ?? "ready";
          this.machineLayouts.set(m.name, layout);
          const prev = prevLayouts.get(m.name);
          if (prev !== undefined && prev !== layout) {
            this._bumpMachineEpoch(m.name);
          }
        }
      }
      for (const name of prevLayouts.keys()) {
        if (!this.machineLayouts.has(name)) {
          this._bumpMachineEpoch(name);
        }
      }
    }

    if (force) {
      this.staleSessionKeys.clear();
    }

    const { live, observation, key } = this._buildObservation({
      allSpaces,
      spaces,
      activeSpace,
      activeTabId,
      visibleTerminals,
      focusedTerminal,
      terminalList,
      panes,
      agents,
      machineList,
    });
    if (!contextSynced) {
      this.syncContext(live);
    }

    if (this.activeMachine && this.isMachineReady(this.activeMachine)) {
      void this.ensureHomeDir(this.activeMachine);
    }

    const running = live.runningByTerm;
    this._lastRunning = running;
    this._recordLiveTokens(live);

    // Passively learn hostId -> machine from live running terminals and stream labels.
    this._learnHostsFromTerminals(terminalList, running);

    const stale =
      this.staleFallbackMs > 0 &&
      this.lastCompletedAt > 0 &&
      now - this.lastCompletedAt >= this.staleFallbackMs;

    if (
      !force &&
      !reloadConfig &&
      !stale &&
      (key === this.lastCompletedKey ||
        key === this.lastFailedKey ||
        (key === this.inFlightKey && this.inFlightPromise))
    ) {
      return this.inFlightPromise ?? null;
    }
    return this.refresh({
      observation,
      live,
      terminalList,
      panes,
      agents,
      key,
      force: force || stale,
      reloadConfig,
      now,
    });
  }

  /**
   * Coordinate the scoped fetchers (`_syncActiveTarget`, `_syncOffTabMarks`, `_fetchHostStreams`,
   * `_syncPreviews`) for the current observation, then publish `terminal.marks` and wake views.
   */
  async refresh({
    observation,
    live,
    terminalList = [],
    panes = [],
    agents = [],
    key,
    force = false,
    reloadConfig = false,
    now = Date.now(),
  }) {
    const activeMachine = observation.activeSpace?.machine ?? null;
    const activeScope = observation.hostScope ?? this.hostScope;
    const running = live.runningByTerm;
    const gen = ++this.readGeneration;
    this.inFlightKey = key ?? null;
    this._lastRunning = running;
    this._recordLiveTokens(live);
    if (force) {
      this._globalEpoch += 1;
    }

    const promise = (async () => {
      try {
        await this.ensureConfig({ force: reloadConfig });
        if (gen !== this.readGeneration) return null;

        // If the active remote machine is offline or still loading, record list error and keep
        // healthy machines' off-tab marks up to date.
        if (!this.isMachineReady(activeMachine)) {
          this._getListEntry(activeMachine, activeScope).error = `${activeMachine} is unavailable`;
          const ok = await this._syncOffTabMarks({
            live,
            skipMachines: new Set([activeMachine]),
            gen,
          });
          if (!ok || gen !== this.readGeneration) return null;
          this.readError = null;
          this.lastFailedKey = null;
          this.lastCompletedAt = now;
          this.lastCompletedKey = key ?? null;
          this.publishSharedTerminals(running);
          return null;
        }

        const activeRes = await this._syncActiveTarget({ live, activeMachine, gen });
        if (activeRes.stale || gen !== this.readGeneration) return null;

        if (!activeRes.ok) {
          this.readError = activeRes.error;
          this.lastFailedKey = key ?? null;
          const ok = await this._syncOffTabMarks({
            live,
            skipTerm: activeRes.skipTerm ?? null,
            skipMachines: new Set([activeMachine]),
            gen,
          });
          if (!ok || gen !== this.readGeneration) return null;
          this.publishSharedTerminals(running);
          return null;
        }

        const { primaryTerm, primarySession, activeStream } = activeRes;

        const offTabOk = await this._syncOffTabMarks({
          live,
          skipTerm: primaryTerm,
          gen,
        });
        if (!offTabOk || gen !== this.readGeneration) return null;

        // Reconcile `streams.stream` hc labels on visible enrolled terminals in one pass.
        for (const term of live.visibleTerminals) {
          const sk = running.get(term);
          const sess = sk ? this.sessions.get(sk) : null;
          if (!sess?.stream) continue;
          const currentLabel = live.termByAddr.get(term)?.labels?.[LABEL_STREAM] ?? null;
          if (currentLabel !== sess.stream) {
            await this.runExec(this.hcBin, ["label", term, `${LABEL_STREAM}=${sess.stream}`]);
            if (gen !== this.readGeneration) return null;
          }
        }

        // After off-tab sessions are populated, ensure an unenrolled tab's Space fallback Stream
        // (even on cold boot without a `streams.stream` label) has fresh detail in `this.streams`.
        if (!primarySession && observation.activeSpace) {
          const liveNow = indexLive(
            { activeSpace: observation.activeSpace, panes, terminalList, agents },
            {
              sessions: this.sessions,
              staleSessionKeys: this.staleSessionKeys,
              lastFocusedStreamBySpace: this.lastFocusedStreamBySpace,
            }
          );
          const spaceStreamKey = liveNow.spaceStreamKey;
          const cachedSpaceStream = spaceStreamKey ? this.streams.get(spaceStreamKey) : null;
          if (
            spaceStreamKey &&
            !(
              cachedSpaceStream?.detail &&
              cachedSpaceStream.detailToken === this._streamToken(spaceStreamKey, activeMachine)
            )
          ) {
            const res = await this._fetchStream(spaceStreamKey, activeMachine, { gen });
            if (res.stale || gen !== this.readGeneration) return null;
          }
        }

        // Refresh the active `(activeMachine, activeScope)` Streams bucket when stale and visible,
        // or when an off-tab session on the active scope references an unknown Stream title.
        const activeBucket = this._getListEntry(activeMachine, activeScope);
        const listStale =
          !activeBucket.loaded ||
          activeBucket.fetchedToken !== this._listToken(activeMachine, activeScope);
        let hasUnknownOffTabStream = false;
        for (const [term, sk] of running) {
          const termMachine = parseTerminalAddress(term)?.machine ?? null;
          if (activeScope !== "all" && termMachine !== activeMachine) continue;
          const sess = this.sessions.get(sk);
          if (sess?.stream && !this.streams.has(sess.stream)) {
            hasUnknownOffTabStream = true;
            break;
          }
        }

        const shouldFetchHostStreams =
          (!primarySession && listStale) ||
          (this.preferredView === "all" && listStale) ||
          hasUnknownOffTabStream ||
          (activeBucket.loaded && force);

        if (shouldFetchHostStreams) {
          const listRes = await this._fetchHostStreams({
            machine: activeMachine,
            scope: activeScope,
            force: hasUnknownOffTabStream || force,
            notify: false,
          });
          if (gen !== this.readGeneration || listRes.stale) return null;
          if (!listRes.ok && !primarySession) {
            this.lastFailedKey = key ?? null;
            this.publishSharedTerminals(running);
            return null;
          }
        }

        await this._syncPreviews({
          activeStreamKey: activeStream?.key ?? null,
          gen,
        });
        if (gen !== this.readGeneration) return null;

        this.readError = null;
        this.lastFailedKey = null;
        this.lastCompletedAt = now;
        this.lastCompletedKey = key ?? null;
        this.publishSharedTerminals(running);
        return primarySession
          ? { kind: "stream", stream: activeStream, session: primarySession }
          : { kind: "listing", streams: this.getStreamList(activeMachine, activeScope).items };
      } catch (err) {
        if (gen === this.readGeneration) {
          this.readError = err instanceof Error ? err.message : String(err);
          this.lastFailedKey = key ?? null;
          this.publishSharedTerminals(running);
        }
        return null;
      } finally {
        if (gen === this.readGeneration) {
          this.inFlightKey = null;
          this.inFlightPromise = null;
          this.notifyViews("auto");
        }
      }
    })();
    this.inFlightPromise = promise;
    return promise;
  }

  /**
   * Bind pending open-reference pane IDs from a live `panes()` snapshot and prune closed panes.
   */
  syncOpenReferences(livePanes) {
    if (!Array.isArray(livePanes) || this.openReferences.size === 0) return;
    for (const [mapKey, entry] of this.openReferences) {
      if (entry.paneId) {
        if (!livePanes.some((p) => p?.pane === entry.paneId)) {
          this.openReferences.delete(mapKey);
        }
      } else {
        resolveOpenReferencePaneId(entry, livePanes);
      }
    }
  }

  /**
   * Register a live native `viewer.js` pane instance so repeat clicks refresh its content in place.
   */
  registerOpenViewer(viewerToken, { update = null, livePanes = null } = {}) {
    if (!viewerToken) return null;
    for (const entry of this.openReferences.values()) {
      if (entry.viewerToken === viewerToken) {
        entry.update = update;
        if (Array.isArray(livePanes)) {
          resolveOpenReferencePaneId(entry, livePanes);
        }
        return entry;
      }
    }
    return null;
  }

  /**
   * Remove a native `viewer.js` pane instance from the open-reference registry on close.
   */
  unregisterOpenViewer(viewerToken) {
    if (!viewerToken) return;
    for (const [mapKey, entry] of this.openReferences) {
      if (entry.viewerToken === viewerToken) {
        this.openReferences.delete(mapKey);
      }
    }
  }

  /**
   * Look up a currently open reference pane for `(channel, refKey)`, pruning stale entries.
   */
  findOpenReference(channel, refKey, livePanes) {
    if (!refKey || !Array.isArray(livePanes)) return null;
    const mapKey = `${channel}:${refKey}`;
    const entry = this.openReferences.get(mapKey);
    if (!entry) return null;
    const paneId = resolveOpenReferencePaneId(entry, livePanes);
    if (!paneId) {
      this.openReferences.delete(mapKey);
      return null;
    }
    return entry;
  }

  /**
   * Open a reference (URL, document, or artifact) directly using the public CLI commands.
   */
  async openReference(
    reference,
    {
      activeSpaceId = null,
      activeTabId = null,
      targetPaneId = null,
      mode = null,
      placement = null,
      panes = null,
      getPanes = null,
      run,
      openUrl,
      openOverlay,
    } = {}
  ) {
    if (!reference || typeof reference !== "object") return null;
    await this.ensureConfig();

    // 1. Links (PR, issue, link): open directly via openUrl.
    if (reference.kind === "pr" || reference.kind === "issue" || reference.kind === "link") {
      if (typeof reference.url === "string" && reference.url.length > 0) {
        openUrl?.(reference.url);
        this.actionError = null;
        this.notifyViews();
        return { ok: true };
      }
      this.reportActionError("Could not open reference", "reference has no URL");
      return { ok: false, error: "reference has no URL" };
    }

    const effectivePlacement = placement ?? this.herdrConfig.viewer_placement ?? "pane-right";
    const title = reference.title ?? reference.filename ?? "";
    const filename = reference.filename ?? title;
    const refKey = referenceKey(reference);
    const readLivePanes = () => {
      if (typeof getPanes === "function") {
        try {
          const current = getPanes();
          if (Array.isArray(current)) return current;
        } catch {
          // Fall back to static panes snapshot
        }
      }
      return Array.isArray(panes) ? panes : null;
    };

    // 2. Documents and Artifacts.
    let readArgs = null;
    let viewArgs = null;
    let targetMachine = this.activeMachine;
    if (reference.kind === "document") {
      if (!reference.session || !reference.path) {
        this.reportActionError(
          "Could not open document",
          "document reference is missing session or path"
        );
        return { ok: false, error: "document reference is missing session or path" };
      }
      const owner = await this.ensureWriteMachineForKey(reference.session);
      if (!owner.ok) {
        this.reportActionError(`Could not open ${title || "document"}`, owner.error);
        return { ok: false, error: owner.error };
      }
      targetMachine = owner.machine;
      readArgs = ["session", "document", "read", reference.session, reference.path];
      viewArgs = ["session", "document", "view", reference.session, reference.path];
    } else if (reference.kind === "artifact") {
      if (!reference.key) {
        this.reportActionError("Could not open artifact", "artifact reference is missing key");
        return { ok: false, error: "artifact reference is missing key" };
      }
      const readTarget = this.resolveReadMachineForKey(reference.key);
      if (readTarget.unavailable) {
        const msg = `${readTarget.unavailable} is offline`;
        this.reportActionError(`Could not open ${title || "artifact"}`, msg);
        return { ok: false, error: msg };
      }
      targetMachine = readTarget.machine;
      readArgs = ["artifact", "read", reference.key];
      viewArgs = ["artifact", "view", reference.key];
    } else {
      const msg = `unsupported reference kind: ${reference.kind}`;
      this.reportActionError("Could not open reference", msg);
      return { ok: false, error: msg };
    }

    const runMode = resolveDocumentViewerMode({
      kind: reference.kind,
      explicitMode: mode ?? null,
      viewerMode: this.herdrConfig.viewer_mode ?? "editor",
      remoteViewerMode: this.herdrConfig.viewer_remote_mode ?? null,
      targetMachine,
      activeMachine: this.activeMachine,
    });

    if (runMode === "system") {
      const out = await this.runExec(this.streamsBinFor(null), [...viewArgs, "--mode", "system"]);
      if (out.code !== 0) {
        const msg = extractCliError(out, "could not open document").message;
        this.reportActionError(`Could not open ${title || reference.kind}`, msg);
        return { ok: false, error: msg };
      }
      this.actionError = null;
      this.notifyViews();
      return { ok: true, mode: "system" };
    }

    if (runMode === "native") {
      const out = await this.runExec(this.streamsBinFor(targetMachine), readArgs, {
        on: targetMachine,
      });
      if (out.code !== 0) {
        const msg = extractCliError(out, "could not read reference").message;
        this.reportActionError(`Could not open ${title || reference.kind}`, msg);
        return { ok: false, error: msg };
      }
      const prepared = prepareNativeContent(out.stdout ?? "");
      if (!prepared.ok) {
        this.reportActionError(`Could not open ${title || reference.kind}`, prepared.error);
        return { ok: false, error: prepared.error };
      }
      const livePanesNow = readLivePanes();
      if (effectivePlacement !== "floating" && refKey && livePanesNow) {
        const existing = this.findOpenReference("native", refKey, livePanesNow);
        if (existing?.paneId) {
          existing.update?.({
            content: prepared.content,
            truncated: prepared.truncated,
          });
          run?.("pane.focus", { pane: existing.paneId });
          this.actionError = null;
          this.notifyViews();
          return { ok: true, focused: true, paneId: existing.paneId };
        }
      }
      const beforePaneIds =
        effectivePlacement !== "floating" && refKey && livePanesNow
          ? new Set(livePanesNow.map((p) => p?.pane).filter(Boolean))
          : null;
      const viewerToken =
        effectivePlacement !== "floating" && refKey ? `rv-${++this._viewerTokenSeq}` : null;
      const outcome = dispatchReferencePresentation(
        {
          kind: "show_content",
          placement: effectivePlacement,
          title,
          filename,
          content: prepared.content,
          truncated: prepared.truncated,
        },
        {
          activeSpaceId,
          activeTabId,
          targetPaneId,
          reference,
          viewerToken,
          tabNaming: this.tabNaming,
          streamsBin: this.streamsBinFor(targetMachine),
          run,
          openOverlay,
        }
      );
      if (!outcome.ok) {
        this.reportActionError(`Could not open ${title || reference.kind}`, outcome.error);
      } else {
        if (refKey && viewerToken && beforePaneIds) {
          this.openReferences.set(`native:${refKey}`, {
            refKey,
            channel: "native",
            paneId: null,
            beforePaneIds,
            expectedMod: "streams",
            viewerToken,
            update: null,
          });
        }
        this.actionError = null;
        this.notifyViews();
      }
      return outcome;
    }

    const livePanesNow = readLivePanes();
    if (refKey && livePanesNow) {
      const existing = this.findOpenReference("terminal", refKey, livePanesNow);
      if (existing?.paneId) {
        run?.("pane.focus", { pane: existing.paneId });
        this.actionError = null;
        this.notifyViews();
        return { ok: true, focused: true, paneId: existing.paneId };
      }
    }

    const shouldForwardMode =
      Boolean(mode) || (targetMachine !== null && this.herdrConfig.viewer_remote_mode != null);
    const launchArgs =
      shouldForwardMode && runMode !== "native" ? [...viewArgs, "--mode", runMode] : viewArgs;
    const beforePaneIds =
      refKey && livePanesNow ? new Set(livePanesNow.map((p) => p?.pane).filter(Boolean)) : null;

    const outcome = dispatchReferencePresentation(
      {
        kind: "launch_command",
        placement: effectivePlacement,
        title,
        args: launchArgs,
      },
      {
        activeSpaceId,
        activeTabId,
        targetPaneId,
        reference,
        tabNaming: this.tabNaming,
        streamsBin: this.streamsBinFor(this.activeMachine),
        run,
        openOverlay,
      }
    );
    if (!outcome.ok) {
      this.reportActionError(`Could not open ${title || reference.kind}`, outcome.error);
    } else {
      if (refKey && beforePaneIds) {
        this.openReferences.set(`terminal:${refKey}`, {
          refKey,
          channel: "terminal",
          paneId: null,
          beforePaneIds,
          expectedMod: null,
          viewerToken: null,
          update: null,
        });
      }
      this.actionError = null;
      this.notifyViews();
    }
    return outcome;
  }

  /**
  /**
   * Open a Stream (or specific Session(s) of a Stream) by querying `session list --stream`,
   * reusing already-running or launching Sessions, resolving the Stream's Space, and creating
   * missing Tabs/Spaces natively via `herdr-app do space.new|tab.new` running `streams session resume KEY`.
   */
  async openWork(
    {
      stream,
      sessions = { kind: "all_eligible" },
      spaces = [],
      terminalList = [],
      panes = [],
      agents = [],
    },
    { run, focusTerminal } = {}
  ) {
    if (!stream) return null;
    const isSelected = sessions?.kind === "selected" && Array.isArray(sessions.session_ids);
    const isBulkOpen =
      !isSelected &&
      (sessions == null || sessions.kind === "all_eligible" || sessions.kind === "only_active");

    let effectiveSessions = sessions;
    const addedKeys = [];
    if (isSelected) {
      const freshIds = sessions.session_ids.filter((id) => !this.pending.has(`resume:${id}`));
      if (freshIds.length === 0) return { ok: false, duplicate: true };
      for (const id of freshIds) {
        const pKey = `resume:${id}`;
        this.pending.set(pKey, true);
        addedKeys.push(pKey);
      }
      effectiveSessions = { ...sessions, session_ids: freshIds };
    } else if (isBulkOpen) {
      const pKey = `stream:${stream}`;
      if (this.pending.has(pKey)) return { ok: false, duplicate: true };
      this.pending.set(pKey, "Opening…");
      addedKeys.push(pKey);
    }
    this.notifyViews();
    try {
      return await this._openWorkInner(
        { stream, sessions: effectiveSessions, spaces, terminalList, panes, agents, addedKeys },
        { run, focusTerminal }
      );
    } finally {
      for (const pKey of addedKeys) this.pending.delete(pKey);
      this.notifyViews();
    }
  }

  async _openWorkInner(
    {
      stream,
      sessions = { kind: "all_eligible" },
      spaces = [],
      terminalList = [],
      panes = [],
      agents = [],
      addedKeys = [],
    },
    { run, focusTerminal } = {}
  ) {
    await this.ensureConfig();
    this._learnHostsFromTerminals(terminalList);

    const target = await this.ensureWriteMachineForKey(stream);
    if (!target.ok) {
      this.reportActionError("Could not open Stream", target.error);
      return { ok: false, error: target.error };
    }
    const targetMachine = target.machine;
    const bin = this.streamsBinFor(targetMachine);

    let streamTitle = this.streams.get(stream)?.title?.trim() ?? "";
    if (!streamTitle) {
      const streamRes = await this._fetchStream(stream, targetMachine);
      if (streamRes.ok) {
        streamTitle = streamRes.stream?.title?.trim() ?? "";
      }
    }

    const listArgs = [
      "session",
      "list",
      "--stream",
      stream,
      "--all",
      "--fields",
      "key,title,status,harness,directory",
      "--json",
    ];
    const listOut = await this.runExec(bin, listArgs, { on: targetMachine });
    if (listOut.code !== 0) {
      const msg = extractCliError(listOut, "could not list Sessions for Stream").message;
      this.reportActionError("Could not open Stream", msg);
      return { ok: false, error: msg };
    }
    const parsed = parseJsonSafe(listOut.stdout);
    const allSessions = (parsed?.items ?? []).map(normalizeSession).filter(Boolean);

    // Keep requested Sessions, active-only openable Sessions, or all eligible (active + parked) openable Sessions.
    let kept;
    if (sessions?.kind === "selected" && Array.isArray(sessions.session_ids)) {
      const wanted = new Set(sessions.session_ids);
      kept = allSessions.filter((s) => wanted.has(s.key) || wanted.has(s.id));
    } else if (sessions?.kind === "only_active") {
      kept = allSessions.filter((s) => OPENABLE_HARNESSES.has(s.harness) && s.status === "active");
    } else {
      kept = allSessions.filter(
        (s) => OPENABLE_HARNESSES.has(s.harness) && (s.status === "active" || s.status === "parked")
      );
    }

    if (kept.length === 0) {
      const msg =
        sessions?.kind === "selected"
          ? "Selected Session was not found in this Stream."
          : "No eligible Sessions to open for this Stream.";
      this.reportActionError("Could not resume Session", msg);
      return { ok: false, error: msg, launched: [], reused: [], missingDirectory: [] };
    }

    const ownedPendingSet = new Set(addedKeys);
    let targetSpaceId = null;
    let hasFocusedLead = false;

    const focusExistingTarget = (existing) => {
      if (existing.pane) {
        run?.("pane.focus", { pane: existing.pane });
      } else if (existing.terminal) {
        if (focusTerminal) {
          focusTerminal(existing.terminal);
        } else {
          run?.("pane.focus", { terminal: existing.terminal });
        }
      }
    };

    const resolveSpaceForSession = (sess) => {
      if (targetSpaceId) return targetSpaceId;
      const found = findTargetSpaceForStream({
        streamKey: stream,
        streamTitle,
        sessionCwd: sess.directory?.path ?? null,
        sessionRepoRoot: sess.directory?.repository?.root ?? null,
        targetMachine,
        spaces,
        panes,
        terminalList,
        agents,
        sessions: this.sessions,
        spaceBindings: this.spaceBindings,
      });
      if (found) return found;
      // Check freshly created Stream space bindings not yet reflected in `spaces()`.
      const now = Date.now();
      for (const [spaceId, boundStream] of this.spaceBindings) {
        if (boundStream !== stream) continue;
        const created = this._spaceBindingCreatedAt.get(spaceId);
        if (created && created.machine === targetMachine && now - created.at < SPACE_BINDING_GRACE_MS) {
          return spaceId;
        }
      }
      return null;
    };

    const launched = [];
    const reused = [];
    const missingDirectory = [];

    for (const sess of kept) {
      const sessLabel = sess.title || sess.key;
      const resumeKey = `resume:${sess.key}`;
      // Guard against single + bulk racing on the same Session key.
      if (this.pending.has(resumeKey) && !ownedPendingSet.has(resumeKey)) {
        continue;
      }
      if (!ownedPendingSet.has(resumeKey)) {
        this.pending.set(resumeKey, true);
        addedKeys.push(resumeKey);
        ownedPendingSet.add(resumeKey);
        this.notifyViews();
      }

      const existing = findActiveOrLaunchingSessionTarget({
        sessionKey: sess.key,
        targetMachine,
        panes,
        terminalList,
        agents,
        trackedLaunch: this.launchingSessions.get(sess.key) ?? null,
      });
      if (existing) {
        reused.push({
          session: sess.key,
          terminal: existing.terminal,
          ...(existing.pane ? { pane: existing.pane } : {}),
        });
        if (!hasFocusedLead) {
          hasFocusedLead = true;
          focusExistingTarget(existing);
        }
        continue;
      }

      const cwd = sess.directory?.path;
      if (typeof cwd !== "string" || cwd.length === 0) {
        missingDirectory.push(sess.key);
        continue;
      }

      const resolvedSpace = resolveSpaceForSession(sess);
      const shouldFocus = !hasFocusedLead;
      const argv = [bin, "session", "resume", sess.key];
      const cmd = resolvedSpace ? "tab.new" : "space.new";
      const payload = resolvedSpace
        ? {
            space: resolvedSpace,
            ...(this.tabNaming && sess.title ? { name: sess.title } : {}),
            folder: cwd,
            argv,
            focus: shouldFocus,
          }
        : {
            ...(this.workspaceNaming && streamTitle ? { name: streamTitle } : {}),
            ...(this.tabNaming && sess.title ? { tab: sess.title } : {}),
            folder: cwd,
            argv,
            machine: targetMachine ?? "",
            focus: shouldFocus,
          };

      const runOut = await this.runExec(this.herdrAppBin, ["do", cmd, JSON.stringify(payload)]);
      if (runOut.code !== 0) {
        const parsedErr = extractCliError(runOut, `could not resume ${sessLabel}`);
        const maybeMissingCwd =
          !runOut.transportError &&
          (parsedErr.kind === "spawn_failed" ||
            /no such file or directory|os error 2|does not exist|not a directory|invalid folder|folder/i.test(
              parsedErr.message
            ));
        let dirMissing = false;
        if (maybeMissingCwd) {
          const dirCheck = await this.runExec("test", ["-d", cwd], { on: targetMachine });
          dirMissing = !dirCheck.transportError && dirCheck.code === 1;
        }
        if (dirMissing) {
          const resolvedHome =
            this.homeDirFor(targetMachine) ??
            (targetMachine ? await this.ensureHomeDir(targetMachine) : this.homeDir);
          const formatted = formatMissingDirectoryError({
            session: sess,
            cwd,
            homeDir: resolvedHome,
          });
          this.reportActionError(formatted.title, formatted.message, {
            copyText: formatted.copyText,
            copyLabel: formatted.copyLabel,
          });
          return { ok: false, error: formatted.message, launched, reused, missingDirectory };
        }
        const hintSuffix = parsedErr.hint ? ` (${parsedErr.hint})` : "";
        const msg = `${parsedErr.message}${hintSuffix}`;
        this.reportActionError(`Could not resume "${sessLabel}"`, msg);
        return { ok: false, error: msg, launched, reused, missingDirectory };
      }

      const created = parseJsonSafe(runOut.stdout) ?? {};
      const createdSpace =
        typeof created.space === "string" && created.space
          ? qualifyForMachine(created.space, targetMachine)
          : resolvedSpace;
      const createdTab =
        typeof created.tab === "string" && created.tab
          ? qualifyForMachine(created.tab, targetMachine)
          : null;
      const createdPane =
        typeof created.pane === "string" && created.pane
          ? qualifyForMachine(created.pane, targetMachine)
          : null;
      const createdTerminal =
        typeof created.terminal === "string" && created.terminal
          ? qualifyForMachine(created.terminal, targetMachine)
          : null;

      if (!resolvedSpace && createdSpace) {
        this.bindSpaceToStream(createdSpace, stream, targetMachine);
      }
      if (createdSpace) {
        targetSpaceId = createdSpace;
      }
      if (createdTerminal || createdPane) {
        this.launchingSessions.set(sess.key, {
          terminal: createdTerminal,
          pane: createdPane,
          space: createdSpace,
          tab: createdTab,
          machine: targetMachine,
          at: Date.now(),
          seenInTerminals: false,
        });
      }
      if (shouldFocus) {
        hasFocusedLead = true;
      }
      launched.push({
        session: sess.key,
        space: createdSpace,
        tab: createdTab,
        pane: createdPane,
        terminal: createdTerminal,
        cwd,
      });
    }

    if (missingDirectory.length > 0) {
      const msg = `Skipped Session without directory: ${missingDirectory.join(", ")}`;
      this.reportActionError("Session has no saved directory", msg, { level: "warning" });
    } else {
      this.actionError = null;
    }
    this.lastCompletedKey = null;
    this.notifyViews();
    return { ok: true, space: targetSpaceId, launched, reused, missingDirectory };
  }
}
