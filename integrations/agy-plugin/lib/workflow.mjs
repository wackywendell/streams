import { basename } from "node:path";
import {
  automaticStreamFieldNames,
  buildSessionReportEdit,
  buildStreamReportEdit,
} from "./prompts.mjs";
import { sessionKeyOf, streamKeyOf } from "./streams-cli.mjs";

/**
 * Sync Streams Session title -> agy conversation title (one-way) when agy.naming.session is true.
 */
export async function syncTitleIfEnabled({ conversationId, session, config, lsClient, log, signal }) {
  if (!config?.agy?.naming?.session) return false;
  if (!lsClient?.available || !session?.title?.text) return false;
  try {
    const updated = await lsClient.syncTitle(conversationId, session.title.text, signal);
    if (updated) log?.({ type: "title_synced", title: session.title.text });
    return updated;
  } catch (error) {
    log?.({
      type: "title_sync_error",
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * SessionStart hook logic:
 * - If enrolled: attach HC terminal labels, mark parked->active, and sync title one-way.
 * - If unenrolled: clear stale streams.session terminal label (preserving streams.stream).
 */
export async function runSessionStart({ conversationId, cli, lsClient, log, signal }) {
  if (!conversationId) return { enrolled: false };
  const session = await cli.showSession(conversationId, signal);
  if (!session) {
    try {
      await cli.writeSessionLabel(null, signal, undefined, { clearReportError: true });
    } catch {
      // Best-effort outside Herdr.
    }
    return { enrolled: false };
  }

  const sessionKey = sessionKeyOf(session);
  const streamKey = `${session.host_id}/${session.stream_id}`;
  try {
    await cli.writeSessionLabel(sessionKey, signal, streamKey, { clearReportError: true });
  } catch {
    // Best-effort outside Herdr.
  }

  if (session.status === "parked") {
    try {
      await cli.markLifecycle(conversationId, "resume", signal);
    } catch (error) {
      log?.({
        type: "resume_lifecycle_error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let config = null;
  try {
    config = await cli.getConfig(signal);
  } catch {
    // If config fails, skip optional title sync cleanly.
  }
  if (config) {
    await syncTitleIfEnabled({ conversationId, session, config, lsClient, log, signal });
  }
  return { enrolled: true, sessionKey, streamKey };
}

/**
 * Stop-hook background reporting pass:
 * 1. Check config (mode, enrollment, frequency, context) and transcript delta.
 * 2. Enroll unenrolled sessions when automatic enrollment is enabled.
 * 3. Run Session report and apply `streams session edit` with `before` guards.
 * 4. Run Stream report when automatic Stream fields are editable.
 * 5. Sync Streams Session title -> agy conversation title (one-way).
 */
export async function runAgyReport({
  conversationId,
  cwd,
  transcriptPath,
  cli,
  lsClient,
  readTranscript,
  createGenerator,
  stateStore,
  signal,
  force = false,
  instructions = "",
}) {
  const trimmedInstructions = typeof instructions === "string" ? instructions.trim() : "";
  const config = await cli.getConfig(signal);
  const agyConfig = config.agy ?? {};
  const reporting = agyConfig.reporting ?? {};
  const sessionLogging = Boolean(reporting.session_logging);
  const log = sessionLogging && stateStore
    ? (event) => stateStore.appendLog(conversationId, event)
    : undefined;

  if (!force && reporting.mode !== "automatic") {
    log?.({ type: "skip", reason: "manual_mode" });
    return { reported: false, reason: "manual_mode" };
  }

  const contextMode = reporting.context === "full" ? "full" : "trimmed";
  const transcript = readTranscript(transcriptPath, contextMode);
  if (transcript.userTurns === 0 || transcript.messages.length === 0) {
    log?.({ type: "skip", reason: "empty_transcript" });
    return { reported: false, reason: "empty_transcript" };
  }

  const meta = stateStore?.readMeta(conversationId) ?? { lastStepIndex: -1, lastReportedTurns: 0 };
  if (!force && transcript.lastStepIndex >= 0 && transcript.lastStepIndex <= meta.lastStepIndex) {
    log?.({ type: "skip", reason: "no_new_steps", lastStepIndex: transcript.lastStepIndex });
    return { reported: false, reason: "no_new_steps" };
  }

  const frequency = Number.isInteger(reporting.frequency) && reporting.frequency >= 1 ? reporting.frequency : 1;
  const turnsDelta = transcript.userTurns - meta.lastReportedTurns;
  if (!force && turnsDelta < frequency) {
    log?.({
      type: "skip",
      reason: "frequency_wait",
      userTurns: transcript.userTurns,
      lastReportedTurns: meta.lastReportedTurns,
      frequency,
    });
    return { reported: false, reason: "frequency_wait" };
  }

  const generate = createGenerator({
    command: agyConfig.command || "agy",
    model: reporting.model ?? null,
    cwd,
    parentConversationId: conversationId,
    lsClient,
    log,
  });

  let savedAny = false;
  let createdNewStream = false;
  let catalog = await cli.context(conversationId, signal);

  // 1. Enrollment when no Session exists yet.
  if (!catalog.session) {
    if (!force && reporting.enrollment !== "automatic") {
      log?.({ type: "skip", reason: "manual_enrollment" });
      return { reported: false, reason: "manual_enrollment" };
    }

    const hint = await cli.enrollmentCandidates(signal);
    const preboundStream = hint?.attachedStream ?? null;
    const candidates = preboundStream ? [] : (hint?.candidates ?? []);
    const enrollCatalog = preboundStream ? { ...catalog, stream: preboundStream } : catalog;
    const candidateKeys = new Set(candidates.map((c) => c.key));

    const enrolled = await generate(
      {
        type: "enroll",
        working_directory_name: basename(cwd),
        catalog: enrollCatalog,
        messages: transcript.messages,
        ...(candidates.length > 0 ? { candidate_streams: candidates } : {}),
        ...(trimmedInstructions ? { instructions: trimmedInstructions } : {}),
      },
      signal
    );

    if (!enrolled.meaningful && !force) {
      stateStore?.writeMeta(conversationId, {
        lastStepIndex: transcript.lastStepIndex,
        lastReportedTurns: transcript.userTurns,
      });
      log?.({ type: "skip", reason: "not_meaningful" });
      return { reported: false, reason: "not_meaningful" };
    }

    const sessionTitle = enrolled.session?.title?.trim();
    const streamTitle = enrolled.stream?.title?.trim();
    const chosenStreamKey = enrolled.stream_key?.trim() || "";
    const matchedCandidateKey =
      chosenStreamKey && candidateKeys.has(chosenStreamKey) ? chosenStreamKey : null;

    if (!sessionTitle) {
      throw new Error("Enrollment requires a meaningful Session title");
    }
    if (!preboundStream && !matchedCandidateKey && !streamTitle) {
      throw new Error(
        chosenStreamKey
          ? `Enrollment returned unknown Stream key: ${chosenStreamKey}`
          : "Enrollment requires meaningful Stream and Session titles"
      );
    }

    let streamKey;
    if (preboundStream) {
      streamKey = streamKeyOf(preboundStream);
    } else if (matchedCandidateKey) {
      streamKey = matchedCandidateKey;
    } else {
      const created = await cli.createStream(
        {
          title: streamTitle,
          titleMode: "automatic",
          ...(enrolled.stream?.goal?.text?.trim()
            ? {
                goal: enrolled.stream.goal.text.trim(),
                goalShort: enrolled.stream.goal.short?.trim() || undefined,
                goalMode: "automatic",
              }
            : {}),
        },
        signal
      );
      streamKey = created.key;
      createdNewStream = true;
    }

    const createdSession = await cli.createSession(
      conversationId,
      {
        stream: streamKey,
        title: sessionTitle,
        titleMode: "automatic",
        directory: cwd,
      },
      signal
    );
    savedAny = true;
    log?.({ type: "enrolled", streamKey, sessionKey: createdSession.key, sessionTitle });

    try {
      await cli.writeSessionLabel(createdSession.key, signal, streamKey);
    } catch {
      // Best-effort outside Herdr.
    }

    catalog = await cli.context(conversationId, signal);
    if (!catalog.session) {
      return { reported: savedAny, reason: "session_missing_after_enroll" };
    }
  } else {
    // Ensure terminal labels stay aligned if agy started before enrollment or resumed cleanly.
    try {
      await cli.writeSessionLabel(
        sessionKeyOf(catalog.session),
        signal,
        `${catalog.session.host_id}/${catalog.session.stream_id}`
      );
    } catch {
      // Best-effort outside Herdr.
    }
  }

  // 2. Session report (progress + references + branch in one edit).
  const sessionInferred = await generate(
    {
      type: "session",
      catalog,
      messages: transcript.messages,
      ...(trimmedInstructions ? { instructions: trimmedInstructions } : {}),
    },
    signal
  );
  const sessionBody = buildSessionReportEdit(
    catalog.session,
    catalog.naming,
    sessionInferred.changes ?? {},
    sessionInferred.reference_proposals
  );
  if (sessionBody) {
    const res = await cli.editSession(sessionKeyOf(catalog.session), sessionBody, signal);
    savedAny = true;
    log?.({ type: "session_edited", key: res.key, not_written: res.not_written });
  }

  // Re-read Session/Stream after Session edit before Stream report and title sync.
  catalog = await cli.context(conversationId, signal);
  if (!catalog.session) return { reported: savedAny };

  // 3. Stream report when automatic Stream fields are editable.
  // Skip when enrollment just created this Stream (it already inferred title & goal from the
  // same evidence) or when nothing changed on the Session, unless user instructions were given.
  const shouldUpdateStream =
    catalog.stream &&
    automaticStreamFieldNames(catalog).length > 0 &&
    (!createdNewStream || Boolean(trimmedInstructions)) &&
    (savedAny || Boolean(trimmedInstructions));
  if (shouldUpdateStream) {
    const streamInferred = await generate(
      {
        type: "stream",
        catalog,
        messages: [],
        ...(trimmedInstructions ? { instructions: trimmedInstructions } : {}),
      },
      signal
    );
    const streamBody = buildStreamReportEdit(
      catalog.stream,
      catalog.naming,
      streamInferred.changes ?? {}
    );
    if (streamBody) {
      const res = await cli.editStream(streamKeyOf(catalog.stream), streamBody, signal);
      savedAny = true;
      log?.({ type: "stream_edited", key: res.key, not_written: res.not_written });
    }
  }

  // 4. One-way Streams -> agy title sync.
  await syncTitleIfEnabled({
    conversationId,
    session: catalog.session,
    config,
    lsClient,
    log,
    signal,
  });

  stateStore?.writeMeta(conversationId, {
    lastStepIndex: transcript.lastStepIndex,
    lastReportedTurns: transcript.userTurns,
  });

  return { reported: savedAny };
}
