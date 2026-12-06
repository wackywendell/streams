import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function sanitizeId(id) {
  return String(id || "unknown").replace(/[^A-Za-z0-9._-]/g, "_");
}

export function resolveStateDir(env = process.env) {
  if (env.PLUGIN_DATA?.trim()) {
    return env.PLUGIN_DATA.trim();
  }
  const stateHome = env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "state");
  return join(stateHome, "streams", "agy");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export class ConversationStateStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.locksDir = join(stateDir, "locks");
    this.metaDir = join(stateDir, "state");
    this.logsDir = join(stateDir, "logs");
  }

  lockPath(conversationId) {
    return join(this.locksDir, `${sanitizeId(conversationId)}.lock`);
  }

  pendingPath(conversationId) {
    return join(this.locksDir, `${sanitizeId(conversationId)}.pending.json`);
  }

  metaPath(conversationId) {
    return join(this.metaDir, `${sanitizeId(conversationId)}.json`);
  }

  logPath(conversationId) {
    return join(this.logsDir, `${sanitizeId(conversationId)}.jsonl`);
  }

  isLocked(conversationId) {
    const lockDir = this.lockPath(conversationId);
    if (!existsSync(lockDir)) return false;
    try {
      const holderPid = Number.parseInt(readFileSync(join(lockDir, "pid"), "utf8").trim(), 10);
      return Number.isInteger(holderPid) && isPidAlive(holderPid);
    } catch {
      return false;
    }
  }

  /**
   * Acquire an exclusive non-blocking lock for `conversationId`.
   * If already locked by a live worker, records `payload` as pending so the active
   * worker coalesces another pass when finished, and returns null.
   */
  tryAcquire(conversationId, payload) {
    mkdirSync(this.locksDir, { recursive: true });
    const lockDir = this.lockPath(conversationId);
    const pidFile = join(lockDir, "pid");

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        mkdirSync(lockDir);
        writeFileSync(pidFile, String(process.pid), "utf8");
        return () => {
          rmSync(lockDir, { recursive: true, force: true });
        };
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        let holderPid = NaN;
        try {
          holderPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
        } catch {
          // Lock directory may be mid-creation or stale without pid file.
        }
        if (Number.isInteger(holderPid) && isPidAlive(holderPid)) {
          let merged = payload;
          const pendingFile = this.pendingPath(conversationId);
          if (existsSync(pendingFile)) {
            try {
              const prev = JSON.parse(readFileSync(pendingFile, "utf8"))?.payload;
              if (prev && typeof prev === "object") {
                merged = {
                  ...payload,
                  ...(prev.force || payload?.force ? { force: true } : {}),
                  ...(payload?.instructions
                    ? { instructions: payload.instructions }
                    : prev.instructions
                      ? { instructions: prev.instructions }
                      : {}),
                };
              }
            } catch {
              // Overwrite malformed pending payload.
            }
          }
          writeFileSync(
            pendingFile,
            JSON.stringify({ payload: merged, updatedAt: Date.now() }),
            "utf8"
          );
          return null;
        }
        // Stale lock from a dead worker: remove and retry once.
        rmSync(lockDir, { recursive: true, force: true });
      }
    }
    return null;
  }

  consumePending(conversationId) {
    const file = this.pendingPath(conversationId);
    if (!existsSync(file)) return null;
    try {
      const raw = readFileSync(file, "utf8");
      rmSync(file, { force: true });
      const parsed = JSON.parse(raw);
      return parsed?.payload ?? null;
    } catch {
      rmSync(file, { force: true });
      return null;
    }
  }

  readMeta(conversationId) {
    const file = this.metaPath(conversationId);
    if (!existsSync(file)) return { lastStepIndex: -1, lastReportedTurns: 0 };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      return {
        lastStepIndex: Number.isInteger(parsed?.lastStepIndex) ? parsed.lastStepIndex : -1,
        lastReportedTurns: Number.isInteger(parsed?.lastReportedTurns) ? parsed.lastReportedTurns : 0,
      };
    } catch {
      return { lastStepIndex: -1, lastReportedTurns: 0 };
    }
  }

  writeMeta(conversationId, meta) {
    mkdirSync(this.metaDir, { recursive: true });
    writeFileSync(this.metaPath(conversationId), JSON.stringify(meta), "utf8");
  }

  appendLog(conversationId, event) {
    mkdirSync(this.logsDir, { recursive: true });
    appendFileSync(
      this.logPath(conversationId),
      `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`,
      "utf8"
    );
  }
}
