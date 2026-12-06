import { sessionKeyOf, streamKeyOf } from "./streams-cli.mjs";
import { syncTitleIfEnabled } from "./workflow.mjs";

const SLASH_COMMAND_RE = /^\/streams:(status|name|report)(?:\s+([\s\S]*))?$/;

const NAME_USAGE =
  "Usage: /streams:name [session|stream] <title> | /streams:name [session|stream] automatic|manual";

export function parseStreamsSlashCommand(rawInput) {
  if (typeof rawInput !== "string") return null;
  const trimmed = rawInput.trim();
  const match = SLASH_COMMAND_RE.exec(trimmed);
  if (!match) return null;
  return {
    command: match[1],
    args: (match[2] ?? "").trim(),
  };
}

export function parseNameArgs(rawArgs) {
  const trimmed = typeof rawArgs === "string" ? rawArgs.trim() : "";
  if (!trimmed) return { kind: "show" };

  if (trimmed === "automatic" || trimmed === "manual") {
    return { kind: "mode", target: "session", mode: trimmed };
  }

  const targetMatch = /^(session|stream)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (targetMatch) {
    const target = targetMatch[1];
    const rest = (targetMatch[2] ?? "").trim();
    if (!rest) {
      return { kind: "error", message: NAME_USAGE };
    }
    if (rest === "automatic" || rest === "manual") {
      return { kind: "mode", target, mode: rest };
    }
    return { kind: "title", target, text: rest };
  }

  return { kind: "title", target: "session", text: trimmed };
}

/**
 * Format a PreInvocation hook response that terminates the turn before calling the main LLM.
 *
 * Workaround for an upstream agy 1.5.25 bug in `hookcaller.go` (`utils.ScrubInternalFields`):
 * setting `systemMessage.metadata.user_markdown` causes `agy` to panic with
 * `type mismatch: cannot convert string to message` and fail open into the main LLM.
 * Once upstream fixes `systemMessage.metadata` scrubbing, switch the non-error branch to:
 *   `{ systemMessage: { systemMessage: "", metadata: { user_markdown: text } } }`
 * so command output renders inline without entering model context.
 */
export function buildPreInvocationResponse({ text, error = false }) {
  if (error) {
    return {
      injectSteps: [{ errorMessage: { userMessage: text } }],
      terminationBehavior: "terminate",
    };
  }
  return {
    injectSteps: [{ systemMessage: { systemMessage: text } }],
    terminationBehavior: "terminate",
  };
}

function titleModeLabel(field) {
  return field?.manual ? "manual" : "automatic";
}

function formatStatusEnrolled(session, stream) {
  const lines = [];
  if (stream) {
    lines.push(
      `Stream: ${stream.title?.text ?? "(untitled)"} (${titleModeLabel(stream.title)}, ${stream.status}) [${streamKeyOf(stream)}]`
    );
    if (stream.goal?.text) {
      lines.push(`Goal: ${stream.goal.text} (${titleModeLabel(stream.goal)})`);
    }
  }
  lines.push(
    `Session: ${session.title?.text ?? "(untitled)"} (${titleModeLabel(session.title)}, ${session.status}) [${sessionKeyOf(session)}]`
  );
  if (session.recap?.text) {
    lines.push(`Recap: ${session.recap.text}`);
  }
  if (session.next?.text) {
    lines.push(`Next: ${session.next.text}`);
  }

  const activeRefs = Object.entries(session.references ?? {}).filter(
    ([, ref]) => ref && ref.status !== "dropped"
  );
  if (activeRefs.length > 0) {
    lines.push(`References (${activeRefs.length}):`);
    for (const [key, ref] of activeRefs) {
      lines.push(`- ${ref.name || key} (${ref.kind}, ${ref.role}, ${ref.status}): ${key}`);
    }
  }

  const artifacts = Object.entries(session.artifacts ?? {});
  if (artifacts.length > 0) {
    lines.push(`Artifacts (${artifacts.length}):`);
    for (const [name, meta] of artifacts) {
      const desc = meta?.description ? ` — ${meta.description}` : "";
      lines.push(`- ${name}${desc}`);
    }
  }

  return lines.join("\n");
}

function formatStatusUnenrolled(conversationId, streams) {
  const lines = [`Conversation agy/${conversationId} is not enrolled in Streams yet.`];
  const open = (streams ?? []).filter((s) => s.status !== "done" && s.status !== "closed");
  if (open.length > 0) {
    lines.push("", "Open local Streams:");
    for (const item of open.slice(0, 10)) {
      lines.push(`- ${item.title?.text ?? "(untitled)"} (${item.status}) [${streamKeyOf(item)}]`);
    }
  }
  lines.push("", "Run /streams:report to enroll and checkpoint this conversation.");
  return lines.join("\n");
}

async function waitForSessionIfLocked({ conversationId, cli, stateStore, signal, maxWaitMs = 2000 }) {
  let session = await cli.showSession(conversationId, signal);
  if (session || !stateStore?.isLocked?.(conversationId)) return session;

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && stateStore.isLocked(conversationId)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    session = await cli.showSession(conversationId, signal);
    if (session) return session;
  }
  return cli.showSession(conversationId, signal);
}

async function handleStatus({ conversationId, cli, signal }) {
  const session = await cli.showSession(conversationId, signal);
  if (!session) {
    let items = [];
    try {
      const list = await cli.listStreams({ all: false, signal });
      items = list.items;
    } catch {
      // Fall back to a plain unenrolled message if catalog isn't initialized.
    }
    return buildPreInvocationResponse({ text: formatStatusUnenrolled(conversationId, items) });
  }

  const stream = await cli.showStream(`${session.host_id}/${session.stream_id}`, signal);
  return buildPreInvocationResponse({ text: formatStatusEnrolled(session, stream) });
}

async function handleName({ conversationId, args, cli, lsClient, stateStore, signal }) {
  const parsed = parseNameArgs(args);
  if (parsed.kind === "error") {
    return buildPreInvocationResponse({ text: parsed.message, error: true });
  }

  const session = await waitForSessionIfLocked({ conversationId, cli, stateStore, signal });
  if (!session) {
    return buildPreInvocationResponse({
      text: `Conversation agy/${conversationId} is not enrolled yet. Run /streams:report first.`,
      error: true,
    });
  }

  const streamKey = `${session.host_id}/${session.stream_id}`;
  if (parsed.kind === "show") {
    const stream = await cli.showStream(streamKey, signal);
    const text = [
      `Stream: ${stream.title?.text ?? "(untitled)"} (${titleModeLabel(stream.title)})`,
      `Session: ${session.title?.text ?? "(untitled)"} (${titleModeLabel(session.title)})`,
      NAME_USAGE,
    ].join("\n");
    return buildPreInvocationResponse({ text });
  }

  if (parsed.target === "session") {
    const nextTitle =
      parsed.kind === "title"
        ? { text: parsed.text, manual: true }
        : { text: session.title.text, manual: parsed.mode === "manual" };

    const res = await cli.editSession(
      sessionKeyOf(session),
      { changes: { title: nextTitle }, before: { title: session.title } },
      signal
    );
    if (Object.hasOwn(res.not_written, "title")) {
      return buildPreInvocationResponse({
        text: "Session title was modified concurrently; re-run /streams:name to try again.",
        error: true,
      });
    }

    if (parsed.kind === "title") {
      try {
        const config = await cli.getConfig(signal);
        await syncTitleIfEnabled({
          conversationId,
          session: { ...session, title: nextTitle },
          config,
          lsClient,
          signal,
        });
      } catch {
        // Best-effort title mirror; Streams record save already succeeded.
      }
    }

    const mode = titleModeLabel(nextTitle);
    const text =
      parsed.kind === "title"
        ? `Session title set to "${nextTitle.text}" (${mode}).`
        : `Session title mode set to ${mode} ("${nextTitle.text}").`;
    return buildPreInvocationResponse({ text });
  }

  const stream = await cli.showStream(streamKey, signal);
  const nextTitle =
    parsed.kind === "title"
      ? { text: parsed.text, manual: true }
      : { text: stream.title.text, manual: parsed.mode === "manual" };

  const res = await cli.editStream(
    streamKeyOf(stream),
    { changes: { title: nextTitle }, before: { title: stream.title } },
    signal
  );
  if (Object.hasOwn(res.not_written, "title")) {
    return buildPreInvocationResponse({
      text: "Stream title was modified concurrently; re-run /streams:name to try again.",
      error: true,
    });
  }

  const mode = titleModeLabel(nextTitle);
  const text =
    parsed.kind === "title"
      ? `Stream title set to "${nextTitle.text}" (${mode}).`
      : `Stream title mode set to ${mode} ("${nextTitle.text}").`;
  return buildPreInvocationResponse({ text });
}

function handleReport({ conversationId, cwd, transcriptPath, instructions, spawnWorker }) {
  if (!transcriptPath) {
    return buildPreInvocationResponse({
      text: "Cannot run /streams:report: missing conversation transcript path.",
      error: true,
    });
  }
  const payload = {
    conversationId,
    cwd,
    transcriptPath,
    force: true,
    ...(instructions ? { instructions } : {}),
  };
  spawnWorker(payload);
  const text = instructions
    ? `Streams report started in background (instructions: ${instructions}).`
    : "Streams report started in background.";
  return buildPreInvocationResponse({ text });
}

export async function handlePreInvocation({
  input,
  cli,
  lsClient,
  stateStore,
  spawnWorker,
  signal,
}) {
  if (typeof input?.invocationNum === "number" && input.invocationNum !== 0) {
    return {};
  }

  const parsed = parseStreamsSlashCommand(input?.lastUserInput);
  if (!parsed) return {};

  const conversationId =
    typeof input?.conversationId === "string" ? input.conversationId.trim() : "";
  if (!conversationId) {
    return buildPreInvocationResponse({
      text: `Cannot run /streams:${parsed.command}: missing conversation ID.`,
      error: true,
    });
  }

  const cwd =
    (typeof input?.cwd === "string" && input.cwd.trim()) ||
    (Array.isArray(input?.workspacePaths) && typeof input.workspacePaths[0] === "string"
      ? input.workspacePaths[0]
      : process.cwd());
  const transcriptPath =
    typeof input?.transcriptPath === "string" ? input.transcriptPath.trim() : "";

  try {
    if (parsed.command === "status") {
      return await handleStatus({ conversationId, cli, signal });
    }
    if (parsed.command === "name") {
      return await handleName({
        conversationId,
        args: parsed.args,
        cli,
        lsClient,
        stateStore,
        signal,
      });
    }
    return handleReport({
      conversationId,
      cwd,
      transcriptPath,
      instructions: parsed.args,
      spawnWorker,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return buildPreInvocationResponse({
      text: `/streams:${parsed.command} failed: ${message}`,
      error: true,
    });
  }
}
