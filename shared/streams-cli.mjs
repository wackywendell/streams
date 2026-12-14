import { spawn } from "node:child_process";

const object = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const unsafeReferenceCharacter = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function safeReferenceJson(value) {
  return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
    const code = character.codePointAt(0);
    const escape = (unit) => `\\u${unit.toString(16).padStart(4, "0")}`;
    return code <= 0xffff
      ? escape(code)
      : escape(0xd800 + ((code - 0x10000) >> 10)) + escape(0xdc00 + ((code - 0x10000) & 0x3ff));
  });
}

export function referenceText(value) {
  return unsafeReferenceCharacter.test(value) ? safeReferenceJson(value) : value;
}

export function streamKeyOf(stream) {
  return stream.key ?? `${stream.host_id}/${stream.id}`;
}

export function sessionKeyOf(session) {
  return session.key ?? `${session.host_id}/${session.harness}/${session.id}`;
}

export function unreadableNotice(unreadable) {
  if (!unreadable.length) return "";
  return [
    `${unreadable.length} unreadable record${unreadable.length === 1 ? " is" : "s are"} not listed:`,
    ...unreadable.map((record) => `${record.path}: ${record.cause}\n ${record.repair}`),
  ].join("\n");
}

export function syncNeedsAttention(result) {
  if (result.needs_attention === true) return true;
  if (result.local === "repair-required") return true;
  return (
    result.sharing !== undefined &&
    ["failed", "blocked", "uncertain"].includes(result.sharing)
  );
}

export function formatSyncOutcome(result) {
  const summary = result.sharing
    ? `${result.sharing} (local: ${result.local})`
    : result.local;
  const detail = typeof result.detail === "string" ? result.detail.trim() : "";
  return detail ? `${summary} — ${detail}` : summary;
}

export function formatNotWritten(notWritten) {
  const lines = [];
  for (const [field, value] of Object.entries(notWritten)) {
    if (field === "references" && object(value)) {
      for (const [refKey, current] of Object.entries(value)) {
        lines.push(`reference ${referenceText(refKey)} not written (current: ${safeReferenceJson(current)})`);
      }
    } else {
      lines.push(`${field} not written (current: ${safeReferenceJson(value)})`);
    }
  }
  return lines;
}

export function formatEditSummary(label, result) {
  const skipped = formatNotWritten(result.not_written);
  if (skipped.length === 0) return label;
  return `${label}\n${skipped.join("\n")}`;
}

export class StreamsCliError extends Error {
  constructor(message, kind = "error", candidates = undefined) {
    super(message);
    this.kind = kind;
    this.candidates = candidates;
  }
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function throwCliError(output, fallback) {
  const parsed = parseJson(output.stdout);
  if (object(parsed) && object(parsed.error) && typeof parsed.error.message === "string") {
    throw new StreamsCliError(
      parsed.error.message,
      typeof parsed.error.kind === "string" ? parsed.error.kind : "error",
      Array.isArray(parsed.error.candidates) ? parsed.error.candidates : undefined
    );
  }
  const message = output.stderr.trim() || output.stdout.trim() || fallback;
  throw new StreamsCliError(message, "error");
}

/**
 * Spawn `streams`, `hc`, or another executable with bounded timeout, AbortSignal,
 * and Unix process-group cleanup.
 */
export function createProcessRunner(env = process.env, { resolveStreamsBin } = {}) {
  return (program, args, options = {}) => {
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("Command cancelled")
      );
    }
    const executable =
      program === "streams"
        ? resolveStreamsBin
          ? resolveStreamsBin(env)
          : env.STREAMS_BIN_PATH || "streams"
        : program === "hc"
          ? env.HC_BIN_PATH || "hc"
          : program;
    return new Promise((resolve, reject) => {
      const isolateGroup = process.platform !== "win32";
      const child = spawn(executable, args, {
        cwd: options.cwd,
        env: { ...env, ...(options.env ?? {}) },
        detached: isolateGroup,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let killTimer;
      const sendSignal = (sig) => {
        if (isolateGroup && Number.isInteger(child.pid) && child.pid > 0) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {
            // Fall back to signalling direct child PID.
          }
        }
        child.kill(sig);
      };
      const terminate = () => {
        if (child.killed || child.exitCode !== null || child.signalCode !== null) return;
        sendSignal("SIGTERM");
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) sendSignal("SIGKILL");
        }, 500);
        killTimer.unref?.();
      };
      const done = (fn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => {
        terminate();
        done(() =>
          reject(signal?.reason instanceof Error ? signal.reason : new Error("Command cancelled"))
        );
      };
      const timeout = options.timeout ?? 30_000;
      const timer = setTimeout(() => {
        terminate();
        done(() =>
          reject(new Error(`${program} ${args.slice(0, 2).join(" ")} timed out after ${timeout}ms`))
        );
      }, timeout);
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr?.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (error) => done(() => reject(error)));
      child.on("close", (code) => {
        done(() => resolve({ code: code ?? 1, stdout, stderr }));
      });
      if (options.stdin !== undefined) {
        child.stdin?.end(options.stdin);
      } else {
        child.stdin?.end();
      }
    });
  };
}

/**
 * Shared public `streams` CLI + `hc` wrapper used by both the Pi extension and the agy plugin.
 */
export class StreamsCli {
  constructor(
    cwd,
    runner = undefined,
    env = process.env,
    { harness = "pi", resolveStreamsBin = undefined, validators = {} } = {}
  ) {
    this.cwd = cwd;
    this.env = env;
    this.harness = harness;
    this.runner = runner ?? createProcessRunner(env, { resolveStreamsBin });
    this.validators = validators;
    this.namingDefaults = { stream: "automatic", session: "automatic" };
  }

  qualifySession(sessionId) {
    return sessionId.includes("/") ? sessionId : `${this.harness}/${sessionId}`;
  }

  async runJson(args, options = {}) {
    const out = await this.runner("streams", args, {
      cwd: this.cwd,
      stdin: options.stdin,
      timeout: options.timeout,
      signal: options.signal,
    });
    if (out.code !== 0 && !(options.allowExit3 && out.code === 3)) {
      throwCliError(out, `streams ${args.slice(0, 2).join(" ")} failed (exit ${out.code})`);
    }
    const parsed = parseJson(out.stdout);
    if (parsed === undefined) {
      throw new StreamsCliError(`Invalid JSON from streams ${args.slice(0, 2).join(" ")}`);
    }
    return { value: parsed, code: out.code };
  }

  async getConfig(signal) {
    const { value } = await this.runJson(["config", "get", "--json"], { signal });
    const snapshot = this.validators.config ? this.validators.config(value) : value;
    if (!object(snapshot) || !object(snapshot.naming)) {
      throw new StreamsCliError("Invalid configuration snapshot");
    }
    this.namingDefaults = {
      stream: snapshot.naming.stream === "manual" ? "manual" : "automatic",
      session: snapshot.naming.session === "manual" ? "manual" : "automatic",
    };
    return snapshot;
  }

  async setConfig(key, val, signal) {
    await this.runJson(["config", "set", key, val, "--json"], { signal });
    return this.getConfig(signal);
  }

  async unsetConfig(key, signal) {
    await this.runJson(["config", "unset", key, "--json"], { signal });
    return this.getConfig(signal);
  }

  async showSession(sessionId, signal) {
    const target = this.qualifySession(sessionId);
    const out = await this.runner("streams", ["session", "show", target, "--json"], {
      cwd: this.cwd,
      signal,
    });
    if (out.code !== 0) {
      const parsed = parseJson(out.stdout);
      if (object(parsed) && object(parsed.error) && parsed.error.kind === "not-found") {
        return null;
      }
      throwCliError(out, `session show ${target} failed`);
    }
    const parsed = parseJson(out.stdout);
    if (this.validators.session) {
      if (!this.validators.session(parsed)) throw new StreamsCliError("Invalid Session record from CLI");
    } else if (!object(parsed) || typeof parsed.id !== "string") {
      throw new StreamsCliError("Invalid Session record from CLI");
    }
    return parsed;
  }

  async showStream(streamKey, signal) {
    const { value } = await this.runJson(["stream", "show", streamKey, "--json"], { signal });
    if (this.validators.stream) {
      if (!this.validators.stream(value)) throw new StreamsCliError("Invalid Stream record from CLI");
    } else if (!object(value) || typeof value.id !== "string") {
      throw new StreamsCliError("Invalid Stream record from CLI");
    }
    return value;
  }

  async context(sessionId, signal) {
    const session = await this.showSession(sessionId, signal);
    if (!session) {
      return { session: null, stream: null, naming: { ...this.namingDefaults } };
    }
    const stream = await this.showStream(`${session.host_id}/${session.stream_id}`, signal);
    return { session, stream, naming: { ...this.namingDefaults } };
  }

  async listStreams(options = {}) {
    const args = [
      "stream",
      "list",
      "--local",
      "--fields",
      "key,host_id,id,title,goal,status,revision,updated_at_ms",
      "--json",
    ];
    if (options.all) args.push("--all");
    const { value } = await this.runJson(args, { signal: options.signal });
    if (
      !object(value) ||
      !Array.isArray(value.items) ||
      (this.validators.unreadable &&
        (!Array.isArray(value.unreadable) || !value.unreadable.every(this.validators.unreadable)))
    ) {
      throw new StreamsCliError("Invalid stream list response from CLI");
    }
    return {
      items: value.items,
      unreadable: Array.isArray(value.unreadable) ? value.unreadable : [],
      more: Boolean(value.more),
    };
  }

  async listStreamSessions(streamKey, signal) {
    const { value } = await this.runJson(
      [
        "session",
        "list",
        "--stream",
        streamKey,
        "--all",
        "--fields",
        "key,host_id,harness,id,stream_id,title,status,recap,next,directory,references,artifacts,revision,updated_at_ms",
        "--json",
      ],
      { signal }
    );
    if (!object(value) || !Array.isArray(value.items)) {
      throw new StreamsCliError("Invalid session list response from CLI");
    }
    return {
      items: value.items,
      unreadable: Array.isArray(value.unreadable) ? value.unreadable : [],
    };
  }

  async createStream(input, signal) {
    const args = ["stream", "create", "--title", input.title];
    if (input.titleMode) args.push("--title-mode", input.titleMode);
    if (input.goal) {
      args.push("--goal", input.goal);
      if (input.goalShort) args.push("--goal-short", input.goalShort);
      if (input.goalMode) args.push("--goal-mode", input.goalMode);
    }
    args.push("--json");
    const { value } = await this.runJson(args, { signal });
    if (!object(value) || typeof value.key !== "string") {
      throw new StreamsCliError("Invalid stream create response from CLI");
    }
    return { key: value.key, files: Array.isArray(value.files) ? value.files : [] };
  }

  async createSession(sessionId, input, signal) {
    const pair = this.qualifySession(sessionId);
    const args = [
      "session",
      "create",
      pair,
      "--stream",
      input.stream,
      "--title",
      input.title,
    ];
    if (input.titleMode) args.push("--title-mode", input.titleMode);
    if (input.directory) args.push("--directory", input.directory);
    args.push("--json");
    const { value } = await this.runJson(args, { signal });
    if (!object(value) || typeof value.key !== "string") {
      throw new StreamsCliError("Invalid session create response from CLI");
    }
    return { key: value.key, files: Array.isArray(value.files) ? value.files : [] };
  }

  async editSession(target, body, signal) {
    const selector = this.qualifySession(target);
    const { value, code } = await this.runJson(
      ["session", "edit", selector, "--input", "-", "--json"],
      { stdin: JSON.stringify(body), signal, allowExit3: true }
    );
    if (!object(value) || typeof value.key !== "string" || !object(value.not_written)) {
      throw new StreamsCliError("Invalid session edit response from CLI");
    }
    return { key: value.key, not_written: value.not_written, partial: code === 3 };
  }

  async editStream(streamKey, body, signal) {
    const { value, code } = await this.runJson(
      ["stream", "edit", streamKey, "--input", "-", "--json"],
      { stdin: JSON.stringify(body), signal, allowExit3: true }
    );
    if (!object(value) || typeof value.key !== "string" || !object(value.not_written)) {
      throw new StreamsCliError("Invalid stream edit response from CLI");
    }
    return { key: value.key, not_written: value.not_written, partial: code === 3 };
  }

  async markLifecycle(sessionId, action, signal) {
    const session = await this.showSession(sessionId, signal);
    if (!session) return { changed: false, session: null };
    const next =
      action === "resume"
        ? session.status === "parked"
          ? "active"
          : null
        : session.status === "active"
          ? "parked"
          : null;
    if (!next) return { changed: false, session };
    const res = await this.editSession(
      sessionKeyOf(session),
      { changes: { status: next }, before: { status: session.status } },
      signal
    );
    const changed = !Object.hasOwn(res.not_written, "status");
    return { changed, session };
  }

  async sync(signal, timeoutMs = 30_000, options = {}) {
    const timeoutSeconds = Math.max(1, Math.floor(timeoutMs / 1000));
    const args = ["catalog", "sync", "--json", "--timeout", String(timeoutSeconds)];
    if (options.ifConfigured) args.push("--if-configured");
    if (options.background) args.push("--background");
    const runnerTimeoutMs = timeoutMs + 5_000;
    const output = await this.runner("streams", args, {
      cwd: this.cwd,
      timeout: runnerTimeoutMs,
      signal,
    });
    if (output.code !== 0 && output.code !== 3) {
      throwCliError(output, `streams catalog sync failed (exit ${output.code})`);
    }
    if (options.background && output.code === 0 && output.stdout.trim() === "") {
      return {
        local: "unchanged",
        sharing: "local-only",
        detail: "",
        needs_attention: false,
      };
    }
    const value = parseJson(output.stdout);
    if (!object(value) || typeof value.local !== "string") {
      throw new StreamsCliError("Invalid catalog sync response from CLI");
    }
    return {
      ...value,
      needs_attention: output.code === 3 || syncNeedsAttention(value),
    };
  }

  async writeSessionLabel(sessionKey, signal, streamKey, { clearReportError = false } = {}) {
    const terminalId = this.env.HC_TERMINAL_ID;
    if (!terminalId) return;
    const pairs = [`streams.session=${sessionKey ?? ""}`];
    if (streamKey !== undefined) {
      pairs.push(`streams.stream=${streamKey ?? ""}`);
    }
    if (clearReportError) {
      pairs.push("streams.report_error=");
    }
    const out = await this.runner("hc", ["label", terminalId, ...pairs], {
      cwd: this.cwd,
      timeout: 5_000,
      signal,
    });
    if (out.code !== 0) {
      throw new StreamsCliError(
        out.stderr.trim() || `hc label ${terminalId} streams.session failed`,
        "error"
      );
    }
  }

  async writeReportErrorLabel(errorText, signal) {
    const terminalId = this.env.HC_TERMINAL_ID;
    if (!terminalId) return;
    let clean = "";
    if (typeof errorText === "string" && errorText.trim()) {
      const collapsed = errorText.replace(/\s+/g, " ").trim();
      clean = collapsed.length > 160 ? `${collapsed.slice(0, 159)}…` : collapsed;
    }
    const out = await this.runner("hc", ["label", terminalId, `streams.report_error=${clean}`], {
      cwd: this.cwd,
      timeout: 5_000,
      signal,
    });
    if (out.code !== 0) {
      throw new StreamsCliError(
        out.stderr.trim() || `hc label ${terminalId} streams.report_error failed`,
        "error"
      );
    }
  }

  async readHcTerminal(address, signal) {
    try {
      const out = await this.runner("hc", ["get", address, "--json"], {
        cwd: this.cwd,
        timeout: 3_000,
        signal,
      });
      if (out.code !== 0) return null;
      const parsed = parseJson(out.stdout);
      return object(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async enrollmentCandidates(signal) {
    const spaceStreamKeys = new Set();
    const parentStreamKeys = new Set();
    const terminalId = this.env.HC_TERMINAL_ID;

    if (terminalId) {
      const self = await this.readHcTerminal(terminalId, signal);
      const selfStream = self?.labels?.["streams.stream"]?.trim();
      if (selfStream) {
        try {
          const attachedStream = await this.showStream(selfStream, signal);
          return { attachedStream, candidates: [] };
        } catch {
          // Stale label; continue with candidate discovery.
        }
      }

      const parentAddr =
        typeof self?.parent === "string" && self.parent.trim() ? self.parent.trim() : null;
      const spaceId = self?.labels?.["herdr.space"]?.trim() || null;

      if (parentAddr) {
        const parentInfo = await this.readHcTerminal(parentAddr, signal);
        const parentStream = parentInfo?.labels?.["streams.stream"]?.trim();
        if (parentStream) {
          parentStreamKeys.add(parentStream);
          if (spaceId && parentInfo?.labels?.["herdr.space"]?.trim() === spaceId) {
            spaceStreamKeys.add(parentStream);
          }
        }
      }

      if (spaceId) {
        try {
          const lsOut = await this.runner(
            "hc",
            ["ls", "--label", `herdr.space=${spaceId}`, "--json"],
            { cwd: this.cwd, timeout: 3_000, signal }
          );
          if (lsOut.code === 0) {
            const parsed = parseJson(lsOut.stdout);
            const rawItems = Array.isArray(parsed)
              ? parsed
              : object(parsed) && Array.isArray(parsed.terminals)
                ? parsed.terminals
                : [];
            const siblingAddresses = [];
            for (const entry of rawItems) {
              if (!object(entry)) continue;
              const inlineStream = entry.labels?.["streams.stream"]?.trim();
              if (inlineStream) {
                spaceStreamKeys.add(inlineStream);
              } else if (typeof entry.address === "string" && entry.address && entry.address !== terminalId) {
                siblingAddresses.push(entry.address);
              }
            }
            const siblings = await Promise.all(
              siblingAddresses.slice(0, 16).map((addr) => this.readHcTerminal(addr, signal))
            );
            for (const sib of siblings) {
              const sibStream = sib?.labels?.["streams.stream"]?.trim();
              if (sibStream) spaceStreamKeys.add(sibStream);
            }
          }
        } catch {
          // Non-fatal: fall back to catalog listing only.
        }
      }
    }

    const byKey = new Map();
    try {
      const listed = await this.listStreams({ signal });
      for (const stream of listed.items) {
        byKey.set(streamKeyOf(stream), stream);
      }
    } catch {
      // Non-fatal: still include any Stream explicitly found via hc labels.
    }

    // Ensure Streams referenced by current-space siblings or parent are present even if marked done.
    const extraKeys = [...new Set([...parentStreamKeys, ...spaceStreamKeys])].filter(
      (key) => !byKey.has(key)
    );
    if (extraKeys.length > 0) {
      const fetched = await Promise.all(
        extraKeys.map(async (key) => {
          try {
            return await this.showStream(key, signal);
          } catch {
            return null;
          }
        })
      );
      for (const stream of fetched) {
        if (stream) byKey.set(streamKeyOf(stream), stream);
      }
    }

    const ranked = [...byKey.entries()]
      .filter(([, s]) => s.status !== "closed")
      .sort(([keyA, a], [keyB, b]) => {
        const parentDiff = Number(parentStreamKeys.has(keyB)) - Number(parentStreamKeys.has(keyA));
        if (parentDiff !== 0) return parentDiff;
        const spaceDiff = Number(spaceStreamKeys.has(keyB)) - Number(spaceStreamKeys.has(keyA));
        if (spaceDiff !== 0) return spaceDiff;
        const aTime = a.updated_at_ms ?? 0;
        const bTime = b.updated_at_ms ?? 0;
        if (bTime !== aTime) return bTime - aTime;
        return a.title.text.localeCompare(b.title.text);
      })
      .slice(0, 25)
      .map(([key, stream]) => ({
        key,
        title: stream.title.text,
        ...(stream.goal?.text ? { goal: stream.goal.text } : {}),
        status: stream.status,
        ...(spaceStreamKeys.has(key) ? { in_current_space: true } : {}),
        ...(parentStreamKeys.has(key) ? { from_parent_terminal: true } : {}),
      }));

    return { attachedStream: null, candidates: ranked };
  }
}
