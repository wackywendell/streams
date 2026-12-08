import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import * as edits from "../../shared/report-edits.mjs";
import * as cli from "../../shared/streams-cli.mjs";

export const REPORT_STATUSES = ["active", "waiting", "blocked", "parked", "done"] as const;
export const STATUSES = [...REPORT_STATUSES, "closed"] as const;
export const MODES = ["automatic", "manual"] as const;
export const REFERENCE_KINDS = ["document", "pr", "issue", "link"] as const;
export const REFERENCE_ROLES = ["deliverable", "dependency", "brief", "background"] as const;
export const REFERENCE_STATUSES = ["active", "fulfilled", "dropped"] as const;

export function literalUnion<const T extends readonly string[]>(
  values: T,
  options?: Record<string, unknown>
) {
  return Type.Union(
    values.map((v) => Type.Literal(v)),
    options
  );
}

const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

export const ReportStatusSchema = literalUnion(REPORT_STATUSES);
export const StatusSchema = literalUnion(STATUSES);
export const ModeSchema = literalUnion(MODES);
export const NamingSettingsSchema = Type.Object(
  {
    stream: ModeSchema,
    session: ModeSchema,
  },
  { additionalProperties: false }
);

export const TitleSchema = Type.Object(
  {
    text: Type.String(),
    manual: Type.Boolean(),
  },
  { additionalProperties: false }
);

export const TextPairSchema = Type.Object(
  {
    text: Type.String(),
    short: nullable(Type.String()),
  },
  { additionalProperties: false }
);

export const GoalSchema = Type.Object(
  {
    text: Type.String(),
    short: nullable(Type.String()),
    manual: Type.Boolean(),
  },
  { additionalProperties: false }
);

export const RepositoryInfoSchema = Type.Object(
  {
    url: nullable(Type.String()),
    within: nullable(Type.String()),
    branch: nullable(Type.String()),
  },
  { additionalProperties: false }
);

export const SessionDirectorySchema = Type.Object(
  {
    path: Type.String(),
    repository: nullable(RepositoryInfoSchema),
  },
  { additionalProperties: false }
);

export const ReferenceKindSchema = literalUnion(REFERENCE_KINDS);
export const ReferenceRoleSchema = literalUnion(REFERENCE_ROLES);
export const ReferenceStatusSchema = literalUnion(REFERENCE_STATUSES);

export const ReferenceEntrySchema = Type.Object(
  {
    kind: ReferenceKindSchema,
    name: Type.String(),
    purpose: Type.String(),
    role: ReferenceRoleSchema,
    status: ReferenceStatusSchema,
    manual: Type.Boolean(),
  },
  { additionalProperties: false }
);

export const ArtifactEntrySchema = Type.Object(
  {
    description: Type.String(),
  },
  { additionalProperties: false }
);

export const DocumentFileStateSchema = Type.Union([
  Type.Object({ path: Type.String() }, { additionalProperties: false }),
  Type.Object({ reason: Type.String() }, { additionalProperties: false }),
]);

export const UnreadableRecordSchema = Type.Object({
  kind: literalUnion(["host", "stream", "session"] as const),
  host: Type.String(),
  path: Type.String(),
  cause: Type.String(),
  repair: Type.String(),
});

export const SessionWireSchema = Type.Object({
  key: Type.Optional(Type.String()),
  host_id: Type.String(),
  harness: Type.String(),
  id: Type.String(),
  stream_id: Type.String(),
  title: TitleSchema,
  status: StatusSchema,
  recap: nullable(TextPairSchema),
  next: nullable(TextPairSchema),
  directory: nullable(SessionDirectorySchema),
  references: Type.Record(Type.String(), ReferenceEntrySchema),
  artifacts: Type.Record(Type.String(), ArtifactEntrySchema),
  document_files: Type.Optional(Type.Record(Type.String(), DocumentFileStateSchema)),
  revision: Type.Integer({ minimum: 0 }),
  updated_at_ms: Type.Integer({ minimum: 0 }),
});

export const StreamSessionSummarySchema = Type.Object({
  key: Type.Optional(Type.String()),
  harness: SessionWireSchema.properties.harness,
  title: SessionWireSchema.properties.title,
  status: SessionWireSchema.properties.status,
  recap: Type.Optional(SessionWireSchema.properties.recap),
  next: Type.Optional(SessionWireSchema.properties.next),
});

export const StreamWireSchema = Type.Object({
  key: Type.Optional(Type.String()),
  host_id: Type.String(),
  id: Type.String(),
  title: TitleSchema,
  goal: nullable(GoalSchema),
  status: Type.Optional(StatusSchema),
  sessions: Type.Optional(Type.Array(StreamSessionSummarySchema)),
  unreadable: Type.Optional(Type.Array(UnreadableRecordSchema)),
  last_activity_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  revision: Type.Integer({ minimum: 0 }),
  updated_at_ms: Type.Integer({ minimum: 0 }),
});

export const LocalContextSchema = Type.Object({
  session: nullable(SessionWireSchema),
  stream: nullable(StreamWireSchema),
  naming: NamingSettingsSchema,
});

/** Model-facing `{ text, short? }` input derived directly from `TextPairSchema`. */
export function textPairInputSchema(descriptions?: { text?: string; short?: string }) {
  return Type.Object(
    {
      text: descriptions?.text
        ? Type.String({ description: descriptions.text })
        : TextPairSchema.properties.text,
      short: Type.Optional(
        descriptions?.short
          ? nullable(Type.String({ description: descriptions.short }))
          : TextPairSchema.properties.short
      ),
    },
    { additionalProperties: false }
  );
}

export const TextPairInputSchema = textPairInputSchema();

/** Model-facing reference proposal derived directly from `ReferenceEntrySchema` (omits `manual`, adds `key`). */
export function referenceProposalSchema(descriptions?: {
  key?: string;
  name?: string;
  purpose?: string;
}) {
  const { manual: _manual, ...entryProps } = ReferenceEntrySchema.properties;
  return Type.Object(
    {
      key: Type.String(descriptions?.key ? { description: descriptions.key } : undefined),
      ...entryProps,
      ...(descriptions?.name ? { name: Type.String({ description: descriptions.name }) } : {}),
      ...(descriptions?.purpose
        ? { purpose: Type.String({ description: descriptions.purpose }) }
        : {}),
    },
    { additionalProperties: false }
  );
}

export const ReferenceProposalSchema = referenceProposalSchema();

/**
 * Automatic Session report delta schema, derived from `SessionWireSchema` / `TitleSchema` /
 * `TextPairSchema` / `RepositoryInfoSchema`. Only `next` is nullable (clearable).
 */
export const SessionModelChangesSchema = Type.Object(
  {
    title: Type.Optional(TitleSchema.properties.text),
    status: Type.Optional(ReportStatusSchema),
    recap: Type.Optional(TextPairInputSchema),
    next: Type.Optional(nullable(TextPairInputSchema)),
    branch: Type.Optional(Type.String()),
  },
  { additionalProperties: false }
);

/**
 * Automatic Stream report delta schema, derived from `StreamWireSchema` / `TitleSchema` /
 * `GoalSchema` (without `manual`). Non-nullable: omit unchanged fields.
 */
export const StreamModelChangesSchema = Type.Object(
  {
    title: Type.Optional(TitleSchema.properties.text),
    goal: Type.Optional(TextPairInputSchema),
  },
  { additionalProperties: false }
);

export type ReportStatus = Static<typeof ReportStatusSchema>;
export type Status = Static<typeof StatusSchema>;
export type Mode = Static<typeof ModeSchema>;
export type NamingSettings = Static<typeof NamingSettingsSchema>;

export type Title = Static<typeof TitleSchema>;
export type Goal = Static<typeof GoalSchema>;
export type TextPair = Static<typeof TextPairSchema>;
export type TextPairInput = Static<typeof TextPairInputSchema>;

export type RepositoryInfo = Static<typeof RepositoryInfoSchema>;
export type SessionDirectory = Static<typeof SessionDirectorySchema>;

export type ReferenceKind = Static<typeof ReferenceKindSchema>;
export type ReferenceRole = Static<typeof ReferenceRoleSchema>;
export type ReferenceStatus = Static<typeof ReferenceStatusSchema>;
export type ReferenceEntry = Static<typeof ReferenceEntrySchema>;
export type RawReferenceProposal = Static<typeof ReferenceProposalSchema>;

export type ArtifactEntry = Static<typeof ArtifactEntrySchema>;
export type DocumentFileState = Static<typeof DocumentFileStateSchema>;
export type UnreadableRecord = Static<typeof UnreadableRecordSchema>;
export type StreamWire = Static<typeof StreamWireSchema>;
export type SessionWire = Static<typeof SessionWireSchema>;
export type LocalContext = Static<typeof LocalContextSchema>;

export type SessionModelChanges = Static<typeof SessionModelChangesSchema>;
export type StreamModelChanges = Static<typeof StreamModelChangesSchema>;

export type EditBody = {
  changes: Record<string, unknown>;
  before?: Record<string, unknown>;
};

export type EditResult = {
  key: string;
  not_written: Record<string, unknown>;
  partial?: boolean;
};

/** Text rules the schemas cannot express: no NUL, well-formed, not blank. */
export const isReferenceText = edits.isReferenceText as (value: unknown) => value is string;
export const isPathKey = edits.isPathKey as (value: unknown) => value is string;
export const referenceUrl = edits.referenceUrl as (value: string) => URL | undefined;
export const githubRepoWebUrl = edits.githubRepoWebUrl as (
  remoteUrl: string | null | undefined
) => string | null;
export const normalizeReferenceUrlKey = edits.normalizeReferenceUrlKey as (
  repositoryUrl: string | null | undefined,
  kind: ReferenceKind,
  rawKey: string
) => string | null;
export const normalizeDocumentKey = edits.normalizeDocumentKey as (
  directoryPath: string | null | undefined,
  rawPath: string
) => string | null;
export const streamKeyOf = cli.streamKeyOf as (
  stream: Pick<StreamWire, "host_id" | "id" | "key">
) => string;
export const sessionKeyOf = cli.sessionKeyOf as (
  session: Pick<SessionWire, "host_id" | "harness" | "id" | "key">
) => string;

const texts = (...values: (string | null | undefined)[]) =>
  values.every((v) => v == null || isReferenceText(v));

const textPairOk = (pair: TextPair | null | undefined) =>
  pair == null || texts(pair.text, pair.short);

export function isReferenceEntry(value: unknown): value is ReferenceEntry {
  return Check(ReferenceEntrySchema, value) && texts(value.name, value.purpose);
}

export function isValidReferencePair(key: string, entry: ReferenceEntry): boolean {
  if (entry.kind === "document") return isPathKey(key);
  return referenceUrl(key) !== undefined;
}

export function isUnreadableRecord(value: unknown): value is UnreadableRecord {
  return Check(UnreadableRecordSchema, value);
}

export function isStream(value: unknown): value is StreamWire {
  return (
    Check(StreamWireSchema, value) &&
    texts(value.title.text, value.goal?.text, value.goal?.short) &&
    (value.sessions ?? []).every((s) => texts(s.title.text) && textPairOk(s.recap) && textPairOk(s.next))
  );
}

export function isSession(value: unknown): value is SessionWire {
  return (
    Check(SessionWireSchema, value) &&
    texts(value.title.text, value.directory?.path) &&
    textPairOk(value.recap) &&
    textPairOk(value.next) &&
    Object.entries(value.references).every(
      ([key, entry]) => texts(entry.name, entry.purpose) && isValidReferencePair(key, entry)
    ) &&
    Object.entries(value.artifacts).every(
      ([name, entry]) => isReferenceText(name) && isReferenceText(entry.description)
    )
  );
}

/**
 * Accept a frozen catalog snapshot (prompt-lab captures and requests). Snapshots are opaque JSON
 * from `streams ... --json`: only the identity fields that tie a Session to its Stream are checked,
 * so the lab never needs updating when the catalog schema grows. The CLI is the validator.
 */
export function parseLocalContext(value: unknown): LocalContext {
  const record = (v: unknown, ...keys: string[]): v is Record<string, unknown> =>
    !!v && typeof v === "object" && !Array.isArray(v) && keys.every((k) => typeof (v as any)[k] === "string");
  const mode = (v: unknown) => v === "automatic" || v === "manual";
  const c = value as any;
  if (
    !record(c) ||
    !(c.session === null || record(c.session, "host_id", "harness", "id", "stream_id")) ||
    !(c.stream === null || record(c.stream, "host_id", "id")) ||
    !record(c.naming) ||
    !mode(c.naming.stream) ||
    !mode(c.naming.session)
  ) {
    throw new Error("Invalid local catalog context");
  }
  const { session, stream } = c;
  if (session && (!stream || session.host_id !== stream.host_id || session.stream_id !== stream.id)) {
    throw new Error("Inconsistent addressed catalog context");
  }
  return c as LocalContext;
}
