import * as shared from "../../shared/streams-cli.mjs";
import { resolveStreamsBin } from "./streams-bin.ts";
import {
  isSession,
  isStream,
  isUnreadableRecord,
  type EditBody,
  type EditResult,
  type LocalContext,
  type Mode,
  type NamingSettings,
  type SessionWire,
  type Status,
  type StreamWire,
  type UnreadableRecord,
} from "./wire.ts";

export { isReferenceText } from "./wire.ts";
export type {
  ArtifactEntry,
  DocumentFileState,
  EditBody,
  EditResult,
  Goal,
  LocalContext,
  Mode,
  NamingSettings,
  ReferenceEntry,
  ReferenceKind,
  ReferenceRole,
  ReferenceStatus,
  RepositoryInfo,
  SessionDirectory,
  SessionWire,
  Status,
  StreamWire,
  TextPair,
  Title,
  UnreadableRecord,
} from "./wire.ts";

export type CardMode = "automatic" | "manual";

export type ConfigSnapshot = {
  naming: NamingSettings;
  herdr: {
    viewer: {
      mode: "editor" | "less" | "hunk" | "native" | "system";
      remote_mode?: "editor" | "less" | "hunk" | "native";
      placement: "tab" | "pane-right" | "pane-down" | "floating";
    };
    naming: { tab: boolean; workspace: boolean };
    cards: { auto_open: CardMode };
    timeout_ms: number;
    pane_height_fraction: number;
  };
  pi: {
    naming: { session: boolean; import_edits: boolean };
    reporting: {
      mode: Mode;
      enrollment: Mode;
      frequency: number;
      context: "trimmed" | "full";
      model: { provider: string; id: string } | null;
      session_logging: boolean;
      debug_commands: boolean;
    };
  };
};

export type SyncResult = {
  local: "unchanged" | "committed" | "repair-required";
  sharing?: "local-only" | "confirmed" | "blocked" | "failed" | "uncertain";
  detail?: string;
  needs_attention?: boolean;
  [key: string]: unknown;
};

export type ArtifactRequest =
  | { action: "write"; name: string; description: string; text?: string; file?: string; description_only?: boolean }
  | { action: "read"; reference: string; offset?: number; limit?: number }
  | { action: "delete"; reference: string }
  | { action: "list_session"; session?: string }
  | { action: "list_stream"; stream: string };

export type StreamListing = {
  items: StreamWire[];
  unreadable: UnreadableRecord[];
  more: boolean;
};

export type ProcessOutput = {
  code: number;
  stdout: string;
  stderr: string;
};

export type ProcessRunner = (
  program: "streams" | "hc",
  args: string[],
  options?: { cwd?: string; stdin?: string; timeout?: number; signal?: AbortSignal }
) => Promise<ProcessOutput>;

export const {
  StreamsCliError,
  formatEditSummary,
  formatNotWritten,
  formatSyncOutcome,
  referenceText,
  safeReferenceJson,
  sessionKeyOf,
  streamKeyOf,
  syncNeedsAttention,
  unreadableNotice,
} = shared as {
  StreamsCliError: new (message: string, kind?: string, candidates?: string[]) => Error & {
    kind?: string;
    candidates?: string[];
  };
  formatEditSummary: (label: string, result: EditResult) => string;
  formatNotWritten: (notWritten: Record<string, unknown>) => string[];
  formatSyncOutcome: (result: SyncResult) => string;
  referenceText: (value: string) => string;
  safeReferenceJson: (value: unknown) => string;
  sessionKeyOf: (session: { key?: string; host_id: string; harness: string; id: string }) => string;
  streamKeyOf: (stream: { key?: string; host_id: string; id: string }) => string;
  syncNeedsAttention: (result: SyncResult) => boolean;
  unreadableNotice: (unreadable: UnreadableRecord[]) => string;
};
export type StreamsCliError = InstanceType<typeof StreamsCliError>;

const object = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Default process runner: invokes `streams` (via `resolveStreamsBin`) or `hc` directly, one process per call. */
export function createProcessRunner(env: NodeJS.ProcessEnv = process.env): ProcessRunner {
  return shared.createProcessRunner(env, { resolveStreamsBin });
}

function validateConfigSnapshot(raw: unknown): ConfigSnapshot {
  if (!object(raw)) throw new StreamsCliError("Invalid configuration snapshot");
  const naming = raw.naming;
  if (
    !object(naming) ||
    !["automatic", "manual"].includes(naming.stream) ||
    !["automatic", "manual"].includes(naming.session)
  ) {
    throw new StreamsCliError("Invalid configuration snapshot");
  }
  const herdr = raw.herdr;
  if (
    !object(herdr) ||
    !object(herdr.viewer) ||
    !["editor", "less", "hunk", "native", "system"].includes(herdr.viewer.mode) ||
    (herdr.viewer.remote_mode !== undefined &&
      !["editor", "less", "hunk", "native"].includes(herdr.viewer.remote_mode)) ||
    !["tab", "pane-right", "pane-down", "floating"].includes(herdr.viewer.placement) ||
    !object(herdr.naming) ||
    typeof herdr.naming.tab !== "boolean" ||
    typeof herdr.naming.workspace !== "boolean" ||
    !object(herdr.cards) ||
    !["automatic", "manual"].includes(herdr.cards.auto_open) ||
    !Number.isInteger(herdr.timeout_ms) ||
    herdr.timeout_ms < 1 ||
    typeof herdr.pane_height_fraction !== "number"
  ) {
    throw new StreamsCliError("Invalid configuration snapshot");
  }
  const pi = raw.pi;
  if (
    !object(pi) ||
    !object(pi.naming) ||
    typeof pi.naming.session !== "boolean" ||
    typeof pi.naming.import_edits !== "boolean"
  ) {
    throw new StreamsCliError("Invalid configuration snapshot");
  }
  const rep = pi.reporting;
  if (
    !object(rep) ||
    !["automatic", "manual"].includes(rep.mode) ||
    !["automatic", "manual"].includes(rep.enrollment) ||
    !Number.isInteger(rep.frequency) ||
    rep.frequency < 1 ||
    !["trimmed", "full"].includes(rep.context) ||
    typeof rep.session_logging !== "boolean" ||
    typeof rep.debug_commands !== "boolean"
  ) {
    throw new StreamsCliError("Invalid configuration snapshot");
  }
  if (
    rep.model !== null &&
    rep.model !== undefined &&
    (!object(rep.model) ||
      typeof rep.model.provider !== "string" ||
      !rep.model.provider.trim() ||
      typeof rep.model.id !== "string" ||
      !rep.model.id.trim())
  ) {
    throw new StreamsCliError("Invalid configuration snapshot");
  }
  return {
    naming: { stream: naming.stream, session: naming.session },
    herdr: herdr as ConfigSnapshot["herdr"],
    pi: {
      naming: pi.naming as ConfigSnapshot["pi"]["naming"],
      reporting: {
        ...rep,
        model: rep.model ?? null,
      } as ConfigSnapshot["pi"]["reporting"],
    },
  };
}

export interface StreamCli {
  readonly cwd: string;
  readonly runner: ProcessRunner;
  runJson(
    args: string[],
    options?: { stdin?: string; timeout?: number; signal?: AbortSignal; allowExit3?: boolean }
  ): Promise<{ value: any; code: number }>;
  showSession(sessionId: string, signal?: AbortSignal): Promise<SessionWire | null>;
  showStream(streamKey: string, signal?: AbortSignal): Promise<StreamWire>;
  context(sessionId: string, signal?: AbortSignal): Promise<LocalContext>;
  listStreams(options?: { all?: boolean; signal?: AbortSignal }): Promise<StreamListing>;
  listStreamSessions(
    streamKey: string,
    signal?: AbortSignal
  ): Promise<{ items: SessionWire[]; unreadable: UnreadableRecord[] }>;
  createStream(
    input: { title: string; titleMode?: Mode; goal?: string; goalShort?: string; goalMode?: Mode },
    signal?: AbortSignal
  ): Promise<{ key: string; files: string[] }>;
  createSession(
    sessionId: string,
    input: { stream: string; title: string; titleMode?: Mode; directory?: string },
    signal?: AbortSignal
  ): Promise<{ key: string; files: string[] }>;
  editSession(target: string, body: EditBody, signal?: AbortSignal): Promise<EditResult>;
  editStream(streamKey: string, body: EditBody, signal?: AbortSignal): Promise<EditResult>;
  markLifecycle(
    sessionId: string,
    action: "resume" | "park",
    signal?: AbortSignal
  ): Promise<{ changed: boolean; session: SessionWire | null }>;
  getConfig(signal?: AbortSignal): Promise<ConfigSnapshot>;
  setConfig(key: string, val: string, signal?: AbortSignal): Promise<ConfigSnapshot>;
  unsetConfig(key: string, signal?: AbortSignal): Promise<ConfigSnapshot>;
  sync(
    signal?: AbortSignal,
    timeoutMs?: number,
    options?: { ifConfigured?: boolean; background?: boolean }
  ): Promise<SyncResult>;
  writeSessionLabel(
    sessionKey: string | null,
    signal?: AbortSignal,
    streamKey?: string | null
  ): Promise<void>;
  enrollmentCandidates(signal?: AbortSignal): Promise<{
    attachedStream: StreamWire | null;
    candidates: {
      key: string;
      title: string;
      goal?: string;
      status: string;
      in_current_space?: boolean;
      from_parent_terminal?: boolean;
    }[];
  }>;
}

/**
 * Pi's `streams` CLI client. The shared base (`shared/streams-cli.mjs`) is also used by the agy
 * plugin; this subclass adds Pi's record validators, config snapshot, artifacts and cards.
 */
export class StreamCli extends shared.StreamsCli {
  constructor(cwd: string, runner?: ProcessRunner, env: NodeJS.ProcessEnv = process.env) {
    super(cwd, runner, env, {
      harness: "pi",
      resolveStreamsBin,
      validators: {
        config: validateConfigSnapshot,
        session: isSession,
        stream: isStream,
        unreadable: isUnreadableRecord,
      },
    });
  }

  async artifact(
    sessionId: string,
    request: ArtifactRequest,
    signal?: AbortSignal
  ): Promise<Record<string, any>> {
    const pair = `pi/${sessionId}`;
    if (request.action === "write") {
      const args = [
        "artifact",
        "write",
        request.name,
        "--session",
        pair,
        "--description",
        request.description,
      ];
      if (request.file !== undefined) {
        args.push("--file", request.file);
      } else if (request.text === undefined || request.description_only) {
        args.push("--description-only");
      }
      args.push("--json");
      const { value } = await this.runJson(args, {
        stdin: request.text,
        signal,
      });
      return value;
    }
    if (request.action === "delete") {
      const { value } = await this.runJson(
        ["artifact", "delete", request.reference, "--confirm", "--json"],
        { signal, allowExit3: true }
      );
      return value;
    }
    if (request.action === "read") {
      const out = await this.runner("streams", ["artifact", "read", request.reference], {
        cwd: this.cwd,
        signal,
      });
      if (out.code !== 0) throwCliError(out, `artifact read ${request.reference} failed`);
      const buf = Buffer.from(out.stdout, "utf8");
      const offset = request.offset ?? 0;
      const limit = request.limit ?? 32_768;
      const slice = buf.subarray(offset, offset + limit);
      const content = slice.toString("utf8");
      const nextOffset = offset + slice.length < buf.length ? offset + slice.length : null;
      return {
        reference: request.reference,
        total_bytes: buf.length,
        offset,
        bytes: slice.length,
        ...(nextOffset !== null ? { next_offset: nextOffset } : {}),
        content,
      };
    }
    if (request.action === "list_stream") {
      const { value } = await this.runJson(
        ["artifact", "list", "--stream", request.stream, "--json"],
        { signal }
      );
      return value;
    }
    const targetSession = request.session ?? pair;
    const { value } = await this.runJson(
      ["artifact", "list", "--session", targetSession, "--json"],
      { signal }
    );
    return value;
  }

  /** Classic Herdr card commands (`card open`, `card close`, `card mode`). */
  async cardOpen(sessionId: string, pluginRoot?: string, signal?: AbortSignal): Promise<Record<string, any>> {
    const args = ["card", "open", `pi/${sessionId}`];
    if (pluginRoot) args.push("--plugin-root", pluginRoot);
    args.push("--json");
    const { value } = await this.runJson(args, { signal });
    return value;
  }

  async cardClose(sessionId: string, signal?: AbortSignal): Promise<Record<string, any>> {
    const { value } = await this.runJson(["card", "close", `pi/${sessionId}`, "--json"], {
      signal,
    });
    return value;
  }

  async cardMode(
    sessionId: string,
    mode?: CardMode,
    signal?: AbortSignal
  ): Promise<Record<string, any>> {
    const args = ["card", "mode", `pi/${sessionId}`];
    if (mode) args.push(mode);
    args.push("--json");
    const { value } = await this.runJson(args, { signal });
    return value;
  }
}
