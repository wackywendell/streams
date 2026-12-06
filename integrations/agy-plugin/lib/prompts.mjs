import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

const installedPromptsUrl = new URL("./reporting-prompts.mjs", import.meta.url);
const repoPromptsUrl = new URL("../../../prompts/reporting.mjs", import.meta.url);
const {
  ENROLLMENT_GOAL_DESCRIPTIONS,
  ENROLLMENT_STREAM_KEY_DESCRIPTION,
  REFERENCE_PROPOSAL_DESCRIPTIONS,
  SESSION_FIELD_DESCRIPTIONS,
  STREAM_FIELD_DESCRIPTIONS,
  buildTaskSystemPrompt,
} = await import(existsSync(installedPromptsUrl) ? installedPromptsUrl.href : repoPromptsUrl.href);

export const REPORT_STATUSES = ["active", "waiting", "blocked", "parked", "done"];
export const REFERENCE_KINDS = ["document", "pr", "issue", "link"];
export const REFERENCE_ROLES = ["deliverable", "dependency", "brief", "background"];
export const REFERENCE_STATUSES = ["active", "fulfilled", "dropped"];

const UNSAFE_CHAR_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function isReferenceText(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.isWellFormed() &&
    !UNSAFE_CHAR_RE.test(value)
  );
}

function cleanText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && isReferenceText(trimmed) ? trimmed : null;
}

export function referenceUrl(value) {
  if (!isReferenceText(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function realpathOrOriginal(target) {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

export function normalizeDocumentKey(directoryPath, rawPath) {
  if (!directoryPath || !isReferenceText(rawPath)) return null;
  const root = realpathOrOriginal(resolve(directoryPath));
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
  const resolved = realpathOrOriginal(candidate);
  const rel = relative(root, resolved);
  if (!rel || rel === "." || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    return null;
  }
  return rel.split(sep).join("/");
}

export function canAutoEditStreamTitle(stream, naming) {
  return !stream.title.manual && naming.stream === "automatic";
}

export function canAutoEditStreamGoal(stream) {
  return !stream.goal?.manual;
}

export function canAutoEditSessionTitle(session, naming) {
  return !session.title.manual && naming.session === "automatic";
}

export function automaticStreamFieldNames(context) {
  if (!context.stream) return [];
  const fields = [];
  if (canAutoEditStreamTitle(context.stream, context.naming)) fields.push("title");
  if (canAutoEditStreamGoal(context.stream)) fields.push("goal");
  return fields;
}

export function automaticSessionFieldNames(context) {
  if (!context.session) return [];
  const fields = [];
  if (canAutoEditSessionTitle(context.session, context.naming)) fields.push("title");
  fields.push("status", "recap", "next");
  if (context.session.directory?.repository) fields.push("branch");
  return fields;
}

const textPairSchema = (textDesc, shortDesc) => ({
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: {
    text: { type: "string", description: textDesc },
    short: {
      anyOf: [{ type: "string", description: shortDesc }, { type: "null" }],
    },
  },
});

const referenceProposalSchema = {
  type: "object",
  additionalProperties: false,
  required: ["key", "kind", "name", "purpose", "role", "status"],
  properties: {
    key: {
      type: "string",
      description: REFERENCE_PROPOSAL_DESCRIPTIONS.key,
    },
    kind: { type: "string", enum: REFERENCE_KINDS },
    name: { type: "string", description: REFERENCE_PROPOSAL_DESCRIPTIONS.name },
    purpose: { type: "string", description: REFERENCE_PROPOSAL_DESCRIPTIONS.purpose },
    role: { type: "string", enum: REFERENCE_ROLES },
    status: { type: "string", enum: REFERENCE_STATUSES },
  },
};

const SESSION_FIELD_SCHEMAS = {
  title: {
    type: "string",
    description: SESSION_FIELD_DESCRIPTIONS.title,
  },
  status: {
    type: "string",
    enum: REPORT_STATUSES,
    description: SESSION_FIELD_DESCRIPTIONS.status,
  },
  recap: textPairSchema(
    SESSION_FIELD_DESCRIPTIONS.recap.text,
    SESSION_FIELD_DESCRIPTIONS.recap.short
  ),
  next: {
    anyOf: [
      textPairSchema(
        SESSION_FIELD_DESCRIPTIONS.next.text,
        SESSION_FIELD_DESCRIPTIONS.next.short
      ),
      { type: "null" },
    ],
  },
  branch: {
    type: "string",
    description: SESSION_FIELD_DESCRIPTIONS.branch,
  },
};

const STREAM_FIELD_SCHEMAS = {
  title: {
    type: "string",
    description: STREAM_FIELD_DESCRIPTIONS.title,
  },
  goal: textPairSchema(
    STREAM_FIELD_DESCRIPTIONS.goal.text,
    STREAM_FIELD_DESCRIPTIONS.goal.short
  ),
};

function renderTranscriptEvidence(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return "(no transcript messages)";
  return messages
    .map((msg, idx) => `[${idx + 1} ${msg.role}]\n${msg.text}`)
    .join("\n\n");
}

export function buildInferenceTask(request) {
  let schema;
  let instructions;
  let catalog;

  if (request.type === "enroll") {
    const hasCandidates = !request.catalog.stream && Boolean(request.candidate_streams?.length);
    const props = {
      meaningful: { type: "boolean" },
      session: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: { title: { type: "string" } },
      },
    };
    if (!request.catalog.stream) {
      if (hasCandidates) {
        props.stream_key = {
          type: "string",
          description: ENROLLMENT_STREAM_KEY_DESCRIPTION,
        };
      }
      props.stream = {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string" },
          goal: textPairSchema(
            ENROLLMENT_GOAL_DESCRIPTIONS.text,
            ENROLLMENT_GOAL_DESCRIPTIONS.short
          ),
        },
      };
    }
    schema = {
      type: "object",
      additionalProperties: false,
      required: ["meaningful"],
      properties: props,
    };
    instructions = buildTaskSystemPrompt("enroll", { outputMode: "json" });
    catalog = structuredClone(request.catalog);
  } else if (request.type === "session") {
    const allowed = automaticSessionFieldNames(request.catalog);
    schema = {
      type: "object",
      additionalProperties: false,
      required: ["changes"],
      properties: {
        changes: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(allowed.map((k) => [k, SESSION_FIELD_SCHEMAS[k]])),
        },
        reference_proposals: {
          type: "array",
          items: referenceProposalSchema,
        },
      },
    };
    instructions = buildTaskSystemPrompt("session", { allowed, outputMode: "json" });
    const st = request.catalog.stream;
    catalog = {
      stream: st ? { id: st.id, title: st.title, goal: st.goal } : null,
      session: structuredClone(request.catalog.session),
    };
  } else {
    const allowed = automaticStreamFieldNames(request.catalog);
    schema = {
      type: "object",
      additionalProperties: false,
      required: ["changes"],
      properties: {
        changes: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(allowed.map((k) => [k, STREAM_FIELD_SCHEMAS[k]])),
        },
      },
    };
    instructions = buildTaskSystemPrompt("stream", { allowed, outputMode: "json" });
    const st = request.catalog.stream;
    catalog = {
      stream: st ? { id: st.id, title: st.title, goal: st.goal } : null,
      sessions: request.catalog.session ? [structuredClone(request.catalog.session)] : [],
    };
  }

  const envelope = {
    task: request.type,
    catalog,
    ...(request.type === "enroll" && request.working_directory_name
      ? { working_directory_name: request.working_directory_name }
      : {}),
    ...(request.type === "enroll" &&
    !request.catalog.stream &&
    request.candidate_streams?.length
      ? { candidate_streams: request.candidate_streams }
      : {}),
  };

  const promptSections = [
    instructions,
    "--- TASK INPUT (JSON) ---",
    JSON.stringify(envelope, null, 2),
  ];
  if (typeof request.instructions === "string" && request.instructions.trim()) {
    promptSections.push("--- USER INSTRUCTIONS ---", request.instructions.trim());
  }
  if (request.type !== "stream") {
    promptSections.push("--- CONVERSATION EVIDENCE ---", renderTranscriptEvidence(request.messages));
  }
  promptSections.push(
    "Respond strictly with JSON matching the provided JSON Schema. Do not run tools or include prose."
  );

  return {
    schema,
    prompt: promptSections.join("\n\n"),
  };
}

export function normalizeInferenceOutput(request, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Reporting model returned a non-object structured response");
  }
  const value = structuredClone(raw);

  if (request.type === "enroll") {
    if (typeof value.meaningful !== "boolean") {
      throw new Error("Enrollment response must include boolean meaningful");
    }
    if (value.stream && typeof value.stream === "object" && !Array.isArray(value.stream)) {
      const goal = value.stream.goal;
      if (goal === null || (typeof goal === "string" && !goal.trim())) {
        delete value.stream.goal;
      } else if (goal && typeof goal === "object" && !Array.isArray(goal)) {
        if (typeof goal.short === "string" && !goal.short.trim()) goal.short = null;
        if (typeof goal.text === "string" && !goal.text.trim()) delete value.stream.goal;
      }
    }
    return value;
  }

  if (!value.changes || typeof value.changes !== "object" || Array.isArray(value.changes)) {
    throw new Error("Report response must include a changes object");
  }

  const allowed = new Set(
    request.type === "session"
      ? automaticSessionFieldNames(request.catalog)
      : automaticStreamFieldNames(request.catalog)
  );
  for (const [key, fieldValue] of Object.entries(value.changes)) {
    if (!allowed.has(key)) {
      delete value.changes[key];
      continue;
    }
    const nullable = request.type === "session" && key === "next";
    if (fieldValue === null) {
      if (!nullable) delete value.changes[key];
      continue;
    }
    if (typeof fieldValue === "string" && !fieldValue.trim()) {
      if (nullable) value.changes[key] = null;
      else delete value.changes[key];
      continue;
    }
    if (fieldValue && typeof fieldValue === "object" && !Array.isArray(fieldValue)) {
      if (typeof fieldValue.short === "string" && !fieldValue.short.trim()) {
        fieldValue.short = null;
      }
      if (typeof fieldValue.text === "string" && !fieldValue.text.trim()) {
        if (nullable) value.changes[key] = null;
        else delete value.changes[key];
      }
    }
  }
  if (
    request.type === "session" &&
    Object.hasOwn(value.changes, "status") &&
    !REPORT_STATUSES.includes(value.changes.status)
  ) {
    delete value.changes.status;
  }
  return value;
}

function textPairFromInput(current, input, clearable) {
  if (input === undefined) return undefined;
  if (input === null) return clearable ? null : undefined;
  if (typeof input !== "object" || Array.isArray(input)) return undefined;
  const nextText = cleanText(input.text);
  if (!nextText) return clearable ? null : undefined;
  const hasShort = Object.hasOwn(input, "short") && input.short !== undefined;
  const nextShort = hasShort
    ? cleanText(input.short)
    : nextText !== current?.text
      ? null
      : (current?.short ?? null);
  return { text: nextText, short: nextShort };
}

export function buildSessionReportEdit(session, naming, rawChanges, rawProposals) {
  const changes = {};
  const before = {};

  if (Object.hasOwn(rawChanges, "title") && canAutoEditSessionTitle(session, naming)) {
    const nextText = cleanText(rawChanges.title);
    if (nextText && nextText !== session.title.text) {
      changes.title = { text: nextText, manual: false };
      before.title = structuredClone(session.title);
    }
  }

  if (
    Object.hasOwn(rawChanges, "status") &&
    typeof rawChanges.status === "string" &&
    REPORT_STATUSES.includes(rawChanges.status) &&
    rawChanges.status !== session.status
  ) {
    changes.status = rawChanges.status;
    before.status = session.status;
  }

  for (const field of ["recap", "next"]) {
    if (!Object.hasOwn(rawChanges, field)) continue;
    const next = textPairFromInput(session[field], rawChanges[field], field === "next");
    if (next !== undefined && !isDeepStrictEqual(next, session[field])) {
      changes[field] = next;
      before[field] = structuredClone(session[field]);
    }
  }

  if (Object.hasOwn(rawChanges, "branch") && session.directory?.repository) {
    const nextBranch = cleanText(rawChanges.branch);
    if (nextBranch && nextBranch !== session.directory.repository.branch) {
      changes.directory = {
        path: session.directory.path,
        repository: {
          ...session.directory.repository,
          branch: nextBranch,
        },
      };
      before.directory = structuredClone(session.directory);
    }
  }

  if (Array.isArray(rawProposals) && rawProposals.length > 0) {
    const refChanges = {};
    const refBefore = {};
    const seen = new Set();

    for (const raw of rawProposals) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const { kind, role, status } = raw;
      if (!REFERENCE_KINDS.includes(kind)) continue;
      if (typeof raw.key !== "string" || !raw.key.trim()) continue;
      const name = cleanText(raw.name);
      const purpose = cleanText(raw.purpose);
      if (!name || !purpose || !REFERENCE_ROLES.includes(role) || !REFERENCE_STATUSES.includes(status)) {
        continue;
      }

      let normalizedKey;
      if (kind === "document") {
        normalizedKey = normalizeDocumentKey(session.directory?.path, raw.key.trim());
        if (!normalizedKey) continue;
      } else {
        const trimmed = raw.key.trim();
        if (!referenceUrl(trimmed)) continue;
        normalizedKey = trimmed;
      }

      if (seen.has(normalizedKey)) continue;
      seen.add(normalizedKey);

      const existing = session.references?.[normalizedKey] ?? null;
      if (existing?.status === "dropped") continue;

      let desired;
      if (existing?.manual) {
        if (status === existing.status) continue;
        desired = {
          kind: existing.kind,
          name: existing.name,
          purpose: existing.purpose,
          role: existing.role,
          status,
          manual: true,
        };
      } else {
        desired = { kind, name, purpose, role, status, manual: false };
        if (existing && isDeepStrictEqual(existing, desired)) continue;
      }

      refChanges[normalizedKey] = desired;
      refBefore[normalizedKey] = existing ? structuredClone(existing) : null;
    }

    if (Object.keys(refChanges).length > 0) {
      changes.references = refChanges;
      before.references = refBefore;
    }
  }

  if (Object.keys(changes).length === 0) return null;
  return { changes, before };
}

export function buildStreamReportEdit(stream, naming, rawChanges) {
  const changes = {};
  const before = {};

  if (Object.hasOwn(rawChanges, "title") && canAutoEditStreamTitle(stream, naming)) {
    const nextText = cleanText(rawChanges.title);
    if (nextText && nextText !== stream.title.text) {
      changes.title = { text: nextText, manual: false };
      before.title = structuredClone(stream.title);
    }
  }

  if (Object.hasOwn(rawChanges, "goal") && canAutoEditStreamGoal(stream)) {
    const pair = textPairFromInput(stream.goal, rawChanges.goal, false);
    if (pair) {
      const nextGoal = { ...pair, manual: false };
      if (!isDeepStrictEqual(nextGoal, stream.goal)) {
        changes.goal = nextGoal;
        before.goal = structuredClone(stream.goal);
      }
    }
  }

  if (Object.keys(changes).length === 0) return null;
  return { changes, before };
}
