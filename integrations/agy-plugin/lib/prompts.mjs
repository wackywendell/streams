import { existsSync } from "node:fs";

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

const installedEditsUrl = new URL("./shared/report-edits.mjs", import.meta.url);
const repoEditsUrl = new URL("../../../shared/report-edits.mjs", import.meta.url);
export const {
  REPORT_STATUSES,
  REFERENCE_KINDS,
  REFERENCE_ROLES,
  REFERENCE_STATUSES,
  isReferenceText,
  referenceUrl,
  githubRepoWebUrl,
  normalizeReferenceUrlKey,
  normalizeDocumentKey,
  canAutoEditStreamTitle,
  canAutoEditStreamGoal,
  canAutoEditSessionTitle,
  automaticStreamFieldNames,
  automaticSessionFieldNames,
  buildSessionReportEdit,
  buildStreamReportEdit,
} = await import(existsSync(installedEditsUrl) ? installedEditsUrl.href : repoEditsUrl.href);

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
    "Submit your JSON answer immediately by calling the `finish` tool with arguments matching the schema (or, if no `finish` tool is available, respond strictly with raw JSON). Do not call any other tools, inspect files, or include prose."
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
