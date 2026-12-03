import { convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { helperSessionLogger } from "./helper-log.ts";
import { providerLogOptions, type ProviderLogEvent } from "./provider-log.ts";
export { helperSessionLogger } from "./helper-log.ts";
import { setTimeout } from "node:timers/promises";
import { Type } from "typebox";
import { Check, Errors } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  automaticSessionFieldNames,
  automaticStreamFieldNames,
  canAutoEditStreamGoal,
  canAutoEditStreamTitle,
  type RawReferenceProposal,
  type SessionModelChanges,
  type StreamModelChanges,
  type TextPairInput,
} from "./core.ts";
import type { LocalContext } from "./streams.ts";
import {
  GoalSchema,
  ReferenceEntrySchema,
  ReportStatusSchema,
  SessionModelChangesSchema,
  StreamModelChangesSchema,
  TextPairInputSchema,
  TitleSchema,
  referenceProposalSchema as wireReferenceProposalSchema,
  textPairInputSchema,
} from "./wire.ts";
import {
  ENROLLMENT_GOAL_DESCRIPTIONS,
  ENROLLMENT_STREAM_KEY_DESCRIPTION,
  REFERENCE_PROPOSAL_DESCRIPTIONS,
  SESSION_FIELD_DESCRIPTIONS,
  STREAM_FIELD_DESCRIPTIONS,
  buildTaskSystemPrompt,
} from "../../prompts/reporting.mjs";

/** Drop the entire incomplete batch, and results with no surviving earlier call. */
export function completedMessages(messages: any[]): any[] {
  const kept: any[] = [];
  const allowed = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === "assistant") {
      if (["pending", "aborted", "error", "deferred"].includes(message.stopReason)) continue;
      const calls = message.content.filter((block: any) => block.type === "toolCall");
      const following: any[] = [];
      for (let j = i + 1; j < messages.length && messages[j].role === "toolResult"; j++) {
        following.push(messages[j]);
      }
      if (
        calls.some(
          (call: any) => following.filter((result) => result.toolCallId === call.id).length !== 1
        )
      ) {
        continue;
      }
      calls.forEach((call: any) => allowed.add(call.id));
    }
    if (message.role === "toolResult") {
      if (!allowed.delete(message.toolCallId)) continue;
    }
    if (message.role === "custom" && message.customType?.startsWith("stream-")) continue;
    kept.push(message);
  }
  return kept;
}

function fileActivity(calls: any[]): { operation: string; path: string }[] {
  return calls.flatMap((call) => {
    const operation = call?.name?.split(".").at(-1);
    const path = call?.arguments?.path;
    return ["read", "write", "edit"].includes(operation) &&
      typeof path === "string" &&
      path.trim() &&
      path.isWellFormed() &&
      !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)
      ? [{ operation, path }]
      : [];
  });
}

const activityText = (activity: ReturnType<typeof fileActivity>) => ({
  type: "text",
  text: `Attempted file activity (paths only; not proof of success): ${JSON.stringify(activity)}`,
});

export function projectMessages(source: any[], mode: "trimmed" | "full" = "trimmed"): any[] {
  let messages = completedMessages(source);
  if (mode === "trimmed") {
    messages = messages.flatMap((message: any) => {
      if (message.role === "toolResult") {
        const activity =
          message.toolName?.split(".").at(-1) === "codemode" &&
          Array.isArray(message.nestedCalls?.calls)
            ? fileActivity(message.nestedCalls.calls)
            : [];
        return activity.length
          ? [{ role: "user", content: [activityText(activity)], timestamp: message.timestamp }]
          : [];
      }
      if (["bashExecution", "system"].includes(message.role)) return [];
      if (message.role !== "assistant" && message.role !== "user") return [message];
      if (typeof message.content === "string") return [message];
      const content = message.content.filter(
        (block: any) =>
          block.type === "text" || (message.role === "user" && block.type === "image")
      );
      const activity =
        message.role === "assistant"
          ? fileActivity(message.content.filter((block: any) => block.type === "toolCall"))
          : [];
      if (activity.length) content.push(activityText(activity));
      return content.length
        ? [{ ...message, content, ...(message.role === "assistant" ? { stopReason: "stop" } : {}) }]
        : [];
    });
  }
  return structuredClone(messages);
}

export function checkpointContext(
  manager: ExtensionContext["sessionManager"],
  mode: "trimmed" | "full" = "trimmed"
): { messages: any[]; leafId: string | null } {
  return {
    messages: projectMessages(manager.buildSessionProjection().messages, mode),
    leafId: manager.getLeafId(),
  };
}

export function assertContextFits(
  model: { contextWindow?: number },
  systemPrompt: string,
  messages: any[]
): void {
  const tokens =
    Math.ceil(systemPrompt.length / 4) +
    messages.reduce((total, message) => total + estimateTokens(message), 0);
  if (model.contextWindow && tokens > model.contextWindow * 0.9) {
    throw new Error(
      `Report input exceeds the model context budget (${tokens} tokens). Compact the main conversation or choose a larger model. No history was dropped.`
    );
  }
}

export type EnrollmentCandidateStream = {
  key: string;
  title: string;
  goal?: string;
  status: string;
  in_current_space?: boolean;
  from_parent_terminal?: boolean;
};

type InferenceInput = { catalog: LocalContext; messages: any[]; instructions?: string };
export type EnrollmentInference = InferenceInput & {
  type: "enroll";
  working_directory_name?: string;
  candidate_streams?: EnrollmentCandidateStream[];
};
export type ReportInference = InferenceInput & { type: "session" | "stream"; reset?: boolean };
export type DiscussionInference = InferenceInput & {
  type: "discussion";
  discussion?: { role: "user" | "assistant"; text: string }[];
};
export type Inference = EnrollmentInference | ReportInference | DiscussionInference;

export type EnrollmentResult = {
  meaningful: boolean;
  stream_key?: string;
  stream?: { title: string; goal?: TextPairInput };
  session?: { title: string };
};
export type SessionReportResult = {
  changes: SessionModelChanges;
  reference_proposals?: RawReferenceProposal[];
};
export type StreamReportResult = {
  changes: StreamModelChanges;
};
export type ReportResult = SessionReportResult | StreamReportResult;
export type DiscussionEdit = {
  kind: "stream" | "session";
  changes: Record<string, unknown>;
};
export type DiscussionResult = {
  reply: string;
  edit?: DiscussionEdit;
};
export type Inferred = EnrollmentResult | ReportResult | DiscussionResult;
export type InferenceResult<T extends Inference> = T extends EnrollmentInference
  ? EnrollmentResult
  : T extends { type: "session" }
    ? SessionReportResult
    : T extends { type: "stream" }
      ? StreamReportResult
      : DiscussionResult;

type FieldDescription = string | { text: string; short: string };

function annotateField(node: any, desc: FieldDescription): void {
  if (!node || typeof node !== "object") return;
  if (typeof desc === "string") {
    node.description = desc;
    return;
  }
  if (node.type === "object" && node.properties?.text) {
    node.properties.text.description = desc.text;
    const strBranch = node.properties.short?.anyOf?.find((b: any) => b.type === "string");
    if (strBranch) strBranch.description = desc.short;
    return;
  }
  if (Array.isArray(node.anyOf)) {
    for (const branch of node.anyOf) annotateField(branch, desc);
  }
}

function pickAnnotatedChangesSchema<K extends string>(
  base: { properties: Record<K, any> },
  allowed: readonly K[],
  descriptions: Record<K, FieldDescription>,
  allowEmpty: boolean
) {
  const picked = structuredClone(
    Type.Object(
      Object.fromEntries(allowed.map((key) => [key, base.properties[key]])),
      {
        additionalProperties: false,
        ...(allowEmpty ? {} : { minProperties: 1 }),
      }
    )
  ) as any;
  for (const key of allowed) {
    annotateField(picked.properties[key], descriptions[key]);
  }
  return picked;
}

const referenceProposalSchema = wireReferenceProposalSchema(REFERENCE_PROPOSAL_DESCRIPTIONS);

const discussionTitleSchema = Type.Object(
  {
    text: TitleSchema.properties.text,
    manual: Type.Optional(TitleSchema.properties.manual),
  },
  { additionalProperties: false }
);

const discussionGoalSchema = Type.Union([
  Type.Object(
    {
      text: GoalSchema.properties.text,
      short: Type.Optional(GoalSchema.properties.short),
      manual: Type.Optional(GoalSchema.properties.manual),
    },
    { additionalProperties: false }
  ),
  Type.Null(),
]);

const discussionTextPairSchema = Type.Union([TextPairInputSchema, Type.Null()]);

const discussionReferenceEntrySchema = (() => {
  const { manual, ...rest } = ReferenceEntrySchema.properties;
  return Type.Object({ ...rest, manual: Type.Optional(manual) }, { additionalProperties: false });
})();

export function sessionChangesSchema(catalog: LocalContext, allowEmpty = true) {
  return pickAnnotatedChangesSchema(
    SessionModelChangesSchema,
    automaticSessionFieldNames(catalog),
    SESSION_FIELD_DESCRIPTIONS as Record<keyof SessionModelChanges, FieldDescription>,
    allowEmpty
  );
}

export function streamChangesSchema(catalog: LocalContext, allowEmpty = true) {
  return pickAnnotatedChangesSchema(
    StreamModelChangesSchema,
    automaticStreamFieldNames(catalog),
    STREAM_FIELD_DESCRIPTIONS as Record<keyof StreamModelChanges, FieldDescription>,
    allowEmpty
  );
}

export type InferencePayload = {
  systemPrompt: string;
  messages: any[];
  tools: { name: "record_card"; description: string; parameters: any }[];
};

export function buildInferencePayload(request: Inference, timestamp = 0): InferencePayload {
  let schema: any;
  if (request.type === "enroll") {
    const hasCandidates = !request.catalog.stream && Boolean(request.candidate_streams?.length);
    schema = Type.Object(
      {
        meaningful: Type.Boolean(),
        ...(request.catalog.stream
          ? {}
          : {
              ...(hasCandidates
                ? {
                    stream_key: Type.Optional(
                      Type.String({
                        description: ENROLLMENT_STREAM_KEY_DESCRIPTION,
                      })
                    ),
                  }
                : {}),
              stream: Type.Optional(
                Type.Object(
                  {
                    title: TitleSchema.properties.text,
                    goal: Type.Optional(textPairInputSchema(ENROLLMENT_GOAL_DESCRIPTIONS)),
                  },
                  { additionalProperties: false }
                )
              ),
            }),
        session: Type.Optional(
          Type.Object({ title: TitleSchema.properties.text }, { additionalProperties: false })
        ),
      },
      { additionalProperties: false }
    );
  } else if (request.type === "discussion") {
    const edits: any[] = [];
    if (request.catalog.stream) {
      edits.push(
        Type.Object(
          {
            kind: Type.Literal("stream"),
            changes: Type.Object(
              {
                title: Type.Optional(discussionTitleSchema),
                goal: Type.Optional(discussionGoalSchema),
              },
              { additionalProperties: false, minProperties: 1 }
            ),
          },
          { additionalProperties: false }
        )
      );
    }
    if (request.catalog.session) {
      edits.push(
        Type.Object(
          {
            kind: Type.Literal("session"),
            changes: Type.Object(
              {
                title: Type.Optional(discussionTitleSchema),
                status: Type.Optional(ReportStatusSchema),
                recap: Type.Optional(discussionTextPairSchema),
                next: Type.Optional(discussionTextPairSchema),
                references: Type.Optional(
                  Type.Record(Type.String(), discussionReferenceEntrySchema)
                ),
              },
              { additionalProperties: false, minProperties: 1 }
            ),
          },
          { additionalProperties: false }
        )
      );
    }
    schema = Type.Object(
      {
        reply: Type.String(),
        ...(edits.length ? { edit: Type.Optional(Type.Union(edits)) } : {}),
      },
      { additionalProperties: false }
    );
  } else if (request.type === "session") {
    schema = Type.Object(
      {
        changes: sessionChangesSchema(request.catalog),
        reference_proposals: Type.Optional(Type.Array(referenceProposalSchema)),
      },
      { additionalProperties: false }
    );
  } else {
    schema = Type.Object(
      { changes: streamChangesSchema(request.catalog) },
      { additionalProperties: false }
    );
  }

  const messages = request.type === "stream" ? [] : convertToLlm(request.messages);
  const resetting = "reset" in request && Boolean(request.reset);
  const reset = resetting
    ? "Infer all allowed automatic fields fresh from provided evidence, including a fresh short-handle title when title is an allowed automatic field. Do not anchor on the prior card or return an empty no-change delta. Respect manual fields."
    : undefined;

  let catalog: unknown;
  if (request.type === "session" && request.catalog.session) {
    const sess = structuredClone(request.catalog.session);
    const st = request.catalog.stream;
    catalog = {
      stream: st ? { id: st.id, title: st.title, goal: st.goal } : null,
      session: resetting
        ? {
            id: sess.id,
            host_id: sess.host_id,
            stream_id: sess.stream_id,
            harness: sess.harness,
            title: sess.title.manual ? sess.title : undefined,
            directory: sess.directory,
            references: sess.references,
            document_files: sess.document_files,
          }
        : sess,
    };
  } else if (request.type === "stream" && request.catalog.stream) {
    const st = structuredClone(request.catalog.stream);
    if (resetting) {
      if (canAutoEditStreamTitle(st, request.catalog.naming)) {
        st.title = { text: "", manual: false };
      }
      if (canAutoEditStreamGoal(st)) {
        st.goal = null;
      }
    }
    catalog = {
      stream: { id: st.id, title: st.title, goal: st.goal },
      sessions: request.catalog.session ? [request.catalog.session] : [],
    };
  } else {
    catalog = structuredClone(request.catalog);
  }

  messages.push({
    role: "user",
    content: JSON.stringify({
      task: request.type,
      catalog,
      working_directory_name: request.type === "enroll" ? request.working_directory_name || undefined : undefined,
      candidate_streams:
        request.type === "enroll" && !request.catalog.stream && request.candidate_streams?.length
          ? request.candidate_streams
          : undefined,
      instructions: request.instructions,
      reset,
      discussion: request.type === "discussion" ? request.discussion : undefined,
    }),
    timestamp,
  });

  const allowed =
    request.type === "session" || request.type === "stream"
      ? Object.keys(schema.properties.changes.properties)
      : [];
  const prompt = buildTaskSystemPrompt(request.type, { allowed, outputMode: "tool" });

  return {
    systemPrompt: prompt,
    messages,
    tools: [
      {
        name: "record_card",
        description: "Return the structured report or discussion response",
        parameters: schema,
      },
    ],
  };
}

function schemaAllowsNull(schema: any): boolean {
  if (!schema || typeof schema !== "object") return false;
  if (schema.type === "null") return true;
  return Array.isArray(schema.anyOf) && schema.anyOf.some(schemaAllowsNull);
}

function formatSchemaPath(instancePath: string): string {
  return instancePath ? instancePath.replace(/^\//, "").replaceAll("/", ".") : "arguments";
}

export function formatSchemaErrors(schema: any, value: unknown): string {
  const byPath = new Map<string, any[]>();
  for (const error of Errors(schema, value)) {
    const path = error.instancePath || "";
    const list = byPath.get(path) ?? [];
    list.push(error);
    byPath.set(path, list);
  }
  const allPaths = [...byPath.keys()];
  const hasChild = (p: string) =>
    allPaths.some(
      (other) => other !== p && (p === "" ? other.startsWith("/") : other.startsWith(`${p}/`))
    );

  const parts: string[] = [];
  for (const [path, list] of byPath) {
    // TypeBox emits a `boolean` ("schema is false") error on each extra key in addition to
    // the parent's `additionalProperties` error; keep only the named parent error.
    if (list.every((e) => e.keyword === "boolean")) {
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (byPath.get(parent)?.some((e) => e.keyword === "additionalProperties")) continue;
    }
    const filtered = hasChild(path)
      ? list.filter(
          (e) => e.keyword !== "anyOf" && !(e.keyword === "type" && e.params?.type === "null")
        )
      : list;
    if (filtered.length === 0) continue;

    const label = formatSchemaPath(path);
    const constValues = filtered
      .filter((e) => e.keyword === "const" && e.params && "allowedValue" in e.params)
      .map((e) => String(e.params.allowedValue));
    if (constValues.length > 0) {
      parts.push(`${label}: expected ${[...new Set(constValues)].join(" | ")}`);
      continue;
    }

    const types = filtered
      .filter((e) => e.keyword === "type" && e.params?.type)
      .map((e) => String(e.params.type));
    if (types.length > 0 && filtered.every((e) => e.keyword === "type" || e.keyword === "anyOf")) {
      parts.push(`${label}: expected ${[...new Set(types)].join(" or ")}`);
      continue;
    }

    const messages: string[] = [];
    for (const e of filtered) {
      if (e.keyword === "anyOf") continue;
      if (e.keyword === "additionalProperties" && Array.isArray(e.params?.additionalProperties)) {
        messages.push(`unexpected field ${e.params.additionalProperties.join(", ")}`);
      } else if (e.keyword === "required" && Array.isArray(e.params?.requiredProperties)) {
        messages.push(`missing required field ${e.params.requiredProperties.join(", ")}`);
      } else {
        messages.push(e.message);
      }
    }
    parts.push(`${label}: ${[...new Set(messages.length ? messages : [filtered[0].message])].join(", ")}`);
  }
  return parts.join("; ");
}

export function parseInferenceResponse<T extends Inference>(
  request: T,
  response: AssistantMessage,
  payload = buildInferencePayload(request)
): InferenceResult<T> {
  const schema =
    request.type === "session"
      ? Type.Object(
          {
            changes: sessionChangesSchema(request.catalog),
            reference_proposals: Type.Optional(Type.Unknown()),
          },
          { additionalProperties: false }
        )
      : payload.tools[0].parameters;

  const calls = response.content.filter((block) => block.type === "toolCall");
  if (calls.length !== 1 || calls[0].name !== "record_card") {
    throw new Error("Reporting model must return exactly one structured record_card call");
  }
  const rawArgs = structuredClone(calls[0].arguments) as Record<string, any>;

  if (
    (request.type === "session" || request.type === "stream") &&
    rawArgs?.changes &&
    typeof rawArgs.changes === "object" &&
    !Array.isArray(rawArgs.changes)
  ) {
    const changeProps = schema.properties.changes.properties as Record<string, any>;
    const allowed = new Set(Object.keys(changeProps));
    for (const [key, value] of Object.entries(rawArgs.changes)) {
      if (!allowed.has(key)) {
        delete rawArgs.changes[key];
        continue;
      }
      const nullable = schemaAllowsNull(changeProps[key]);
      if (value === null) {
        if (!nullable) delete rawArgs.changes[key];
        continue;
      }
      if (typeof value === "string" && !value.trim()) {
        if (nullable) rawArgs.changes[key] = null;
        else delete rawArgs.changes[key];
        continue;
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        if (typeof value.short === "string" && !value.short.trim()) {
          value.short = null;
        }
        if (typeof value.text === "string" && !value.text.trim()) {
          if (nullable) rawArgs.changes[key] = null;
          else delete rawArgs.changes[key];
        }
      }
    }
  } else if (
    request.type === "enroll" &&
    rawArgs?.stream &&
    typeof rawArgs.stream === "object" &&
    !Array.isArray(rawArgs.stream)
  ) {
    const goal = rawArgs.stream.goal;
    if (goal === null || (typeof goal === "string" && !goal.trim())) {
      delete rawArgs.stream.goal;
    } else if (goal && typeof goal === "object" && !Array.isArray(goal)) {
      if (typeof goal.short === "string" && !goal.short.trim()) goal.short = null;
      if (typeof goal.text === "string" && !goal.text.trim()) delete rawArgs.stream.goal;
    }
  }

  if (!Check(schema, rawArgs)) {
    const summary = formatSchemaErrors(schema, rawArgs);
    throw new Error(
      `Reporting model returned invalid structured card fields; nothing was saved (${summary})`
    );
  }
  return rawArgs as InferenceResult<T>;
}

export type InferenceRuntime = {
  model: ExtensionContext["model"];
  modelRegistry: Pick<ExtensionContext["modelRegistry"], "find" | "complete">;
};
export type ModelSelection = { provider: string; id: string };
export type InferenceEvent =
  | ProviderLogEvent
  | { type: "request"; request: Inference; payload: InferencePayload; model: ModelSelection }
  | { type: "attempt"; attempt: number }
  | { type: "attempt-error"; attempt: number; error: string }
  | { type: "response"; response: AssistantMessage }
  | { type: "result"; result: Inferred }
  | { type: "error"; error: string; cancelled: boolean };
export type InferenceObserver = (event: InferenceEvent) => void;

const transientError =
  /(?:\b(?:429|502|503|504)\b|upstream connect error|disconnect\/reset before headers|connection termination|overloaded|ECONNRESET|ETIMEDOUT)/i;

async function completeWithRetry(
  complete: () => Promise<AssistantMessage>,
  signal: AbortSignal,
  observe?: InferenceObserver
): Promise<AssistantMessage> {
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw new Error("Reporting cancelled");
    observe?.({ type: "attempt", attempt: attempt + 1 });
    let response: AssistantMessage | undefined;
    let failure: unknown;
    try {
      response = await complete();
    } catch (error) {
      failure = error;
      observe?.({ type: "attempt-error", attempt: attempt + 1, error: String(error) });
    }
    if (response) {
      observe?.({ type: "response", response });
      if (response.stopReason !== "error") return response;
      failure = new Error(response.errorMessage ?? "Reporting model failed");
    }
    if (signal.aborted) throw new Error("Reporting cancelled");
    if (attempt >= 2 || !transientError.test(String(failure))) throw failure;
    await setTimeout(150 * (attempt + 1), undefined, { signal });
  }
}

/** Model execution has no session, UI, catalog-write or native capabilities. */
export async function runPreparedInference<T extends Inference>(
  runtime: InferenceRuntime,
  prepared: { input: T; model_request: InferencePayload },
  signal: AbortSignal,
  configured?: ModelSelection,
  observe?: InferenceObserver
): Promise<InferenceResult<T>> {
  const model = configured
    ? runtime.modelRegistry.find(configured.provider, configured.id)
    : runtime.model;
  if (!model) {
    throw new Error(
      "Configured reporting model is unavailable. Choose an available provider/model; no fallback was used."
    );
  }
  const request = structuredClone(prepared.input);
  const payload = structuredClone(prepared.model_request);
  observe?.({ type: "request", request, payload, model: { provider: model.provider, id: model.id } });
  try {
    assertContextFits(
      model,
      payload.systemPrompt + JSON.stringify(payload.tools[0].parameters),
      payload.messages
    );
    const options = {
      signal,
      ...(model.api === "openai-responses"
        ? { toolChoice: { type: "function" as const, name: "record_card" } }
        : {}),
      ...(observe ? providerLogOptions(observe) : {}),
    };
    const response = await completeWithRetry(
      () => runtime.modelRegistry.complete(model, structuredClone(payload), options),
      signal,
      observe
    );
    if (signal.aborted || response.stopReason === "aborted") {
      throw new Error("Reporting cancelled");
    }
    const result = parseInferenceResponse(request, response, payload);
    observe?.({ type: "result", result });
    return result;
  } catch (error) {
    observe?.({ type: "error", error: String(error), cancelled: signal.aborted });
    throw error;
  }
}

export function runInference<T extends Inference>(
  runtime: InferenceRuntime,
  request: T,
  signal: AbortSignal,
  configured?: ModelSelection,
  observe?: InferenceObserver
): Promise<InferenceResult<T>> {
  return runPreparedInference(
    runtime,
    { input: request, model_request: buildInferencePayload(request, Date.now()) },
    signal,
    configured,
    observe
  );
}

export type InferenceLogOptions = {
  directory: string;
  onCreate?(value: { session_id: string; session_file: string }): void;
};
export type InferenceSource = {
  cwd: string;
  sessionId: string;
  leafId: string | null;
  sessionFile?: string;
};
type InferenceContext = InferenceRuntime & Pick<ExtensionContext, "cwd" | "sessionManager">;

export function infer<T extends Inference>(
  ctx: InferenceContext,
  request: T,
  signal: AbortSignal,
  configured?: ModelSelection,
  logging?: InferenceLogOptions
): Promise<InferenceResult<T>> {
  const source = logging
    ? {
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
        leafId: ctx.sessionManager.getLeafId(),
        sessionFile: ctx.sessionManager.getSessionFile(),
      }
    : undefined;
  return runInference(
    ctx,
    request,
    signal,
    configured,
    source && helperSessionLogger(source, logging!)
  );
}
