import { spawn } from "node:child_process";

const object = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export class StreamsCliError extends Error {
  constructor(message, kind = "error", candidates = undefined) {
    super(message);
    this.kind = kind;
    this.candidates = candidates;
  }
}

export function sessionKeyOf(session) {
  return `${session.host_id}/${session.harness}/${session.id}`;
}

export function streamKeyOf(stream) {
  return `${stream.host_id}/${stream.id}`;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function throwCliError(output, fallback) {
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

export function createProcessRunner(env = process.env) {
  return (program, args, options = {}) => {
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("Command cancelled")
      );
    }
    const executable =
      program === "streams"
        ? env.STREAMS_BIN_PATH || "streams"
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

export class AgyStreamsCli {
  constructor(cwd, runner = undefined, env = process.env, harness = "agy") {
    this.cwd = cwd;
    this.env = env;
    this.harness = harness;
    this.runner = runner ?? createProcessRunner(env);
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
    if (!object(value) || !object(value.naming) || !object(value.agy)) {
      throw new StreamsCliError("Invalid configuration snapshot");
    }
    this.namingDefaults = {
      stream: value.naming.stream === "manual" ? "manual" : "automatic",
      session: value.naming.session === "manual" ? "manual" : "automatic",
    };
    return value;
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
    if (!object(parsed) || typeof parsed.id !== "string") {
      throw new StreamsCliError("Invalid Session record from CLI");
    }
    return parsed;
  }

  async showStream(streamKey, signal) {
    const { value } = await this.runJson(["stream", "show", streamKey, "--json"], { signal });
    if (!object(value) || typeof value.id !== "string") {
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
    if (!object(value) || !Array.isArray(value.items)) {
      throw new StreamsCliError("Invalid stream list response from CLI");
    }
    return value;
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
    return value;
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
    return value;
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

  async writeSessionLabel(sessionKey, signal, streamKey) {
    const terminalId = this.env.HC_TERMINAL_ID;
    if (!terminalId) return;
    const pairs = [`streams.session=${sessionKey ?? ""}`];
    if (streamKey !== undefined) {
      pairs.push(`streams.stream=${streamKey ?? ""}`);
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
        if (parentStream) parentStreamKeys.add(parentStream);
      }

      if (spaceId) {
        try {
          const out = await this.runner("hc", ["ls", "--json"], {
            cwd: this.cwd,
            timeout: 3_000,
            signal,
          });
          if (out.code === 0) {
            const parsed = parseJson(out.stdout);
            const terms = Array.isArray(parsed)
              ? parsed
              : Array.isArray(parsed?.terminals)
                ? parsed.terminals
                : [];
            for (const term of terms) {
              if (term?.labels?.["herdr.space"]?.trim() !== spaceId) continue;
              const sk = term?.labels?.["streams.stream"]?.trim();
              if (sk) spaceStreamKeys.add(sk);
            }
          }
        } catch {
          // Best-effort hint.
        }
      }
    }

    let items = [];
    try {
      const listing = await this.listStreams({ all: false, signal });
      items = listing.items;
    } catch {
      return { attachedStream: null, candidates: [] };
    }

    const candidates = items
      .filter((s) => s.status !== "done" && s.status !== "closed")
      .map((s) => {
        const key = streamKeyOf(s);
        const goalText = s.goal?.text?.trim() || undefined;
        return {
          key,
          title: s.title.text,
          ...(goalText ? { goal: goalText } : {}),
          status: s.status,
          ...(spaceStreamKeys.has(key) ? { in_current_space: true } : {}),
          ...(parentStreamKeys.has(key) ? { from_parent_terminal: true } : {}),
        };
      });

    candidates.sort((a, b) => {
      const rank = (c) => (c.from_parent_terminal ? 0 : c.in_current_space ? 1 : 2);
      return rank(a) - rank(b);
    });

    return { attachedStream: null, candidates: candidates.slice(0, 20) };
  }
}
