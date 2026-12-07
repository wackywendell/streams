import { isDeepStrictEqual } from "node:util";
import {
  isReferenceText,
  normalizeDocumentKey,
  REFERENCE_KINDS,
  REFERENCE_ROLES,
  REFERENCE_STATUSES,
  referenceUrl,
  sessionKeyOf,
  streamKeyOf,
  type EditBody,
  type EditResult,
  type Goal,
  type LocalContext,
  type NamingSettings,
  type RawReferenceProposal,
  type ReferenceEntry,
  type SessionModelChanges,
  type SessionWire,
  type StreamModelChanges,
  type StreamWire,
  type TextPair,
  type TextPairInput,
  type Title,
} from "./wire.ts";
import * as edits from "../../shared/report-edits.mjs";
import { referenceText, type StreamCli } from "./streams.ts";

export type { RawReferenceProposal, SessionModelChanges, StreamModelChanges, TextPairInput };

export const {
  canAutoEditStreamTitle,
  canAutoEditStreamGoal,
  canAutoEditSessionTitle,
  automaticStreamFieldNames,
  automaticSessionFieldNames,
  buildSessionReportEdit,
  buildStreamReportEdit,
  summarizeWrittenReferences,
  buildBeforeForChanges,
} = edits as {
  canAutoEditStreamTitle: (stream: StreamWire, naming: NamingSettings) => boolean;
  canAutoEditStreamGoal: (stream: StreamWire) => boolean;
  canAutoEditSessionTitle: (session: SessionWire, naming: NamingSettings) => boolean;
  automaticStreamFieldNames: (context: LocalContext) => (keyof StreamModelChanges)[];
  automaticSessionFieldNames: (context: LocalContext) => (keyof SessionModelChanges)[];
  buildSessionReportEdit: (
    session: SessionWire,
    naming: NamingSettings,
    rawChanges: SessionModelChanges,
    rawProposals: RawReferenceProposal[] | undefined,
    notices?: string[]
  ) => EditBody | null;
  buildStreamReportEdit: (
    stream: StreamWire,
    naming: NamingSettings,
    rawChanges: StreamModelChanges
  ) => EditBody | null;
  summarizeWrittenReferences: (body: EditBody, result: EditResult) => string[];
  buildBeforeForChanges: (
    record: StreamWire | SessionWire,
    changes: Record<string, unknown>
  ) => Record<string, unknown>;
};

/** RFC 7386 merge matching Rust `operations::edits::merge_value` (null sets null; absent keeps base). */
function mergeValue(base: unknown, patch: unknown): unknown {
  if (
    patch !== null &&
    typeof patch === "object" &&
    !Array.isArray(patch) &&
    base !== null &&
    typeof base === "object" &&
    !Array.isArray(base)
  ) {
    const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
      out[k] = v === null ? null : mergeValue(out[k], v);
    }
    return out;
  }
  return structuredClone(patch);
}

/**
 * Pure in-memory format-6 edit simulation (used by prompt-lab replay).
 * Applies each unit whose saved value matches `before` and reports refused units in `not_written`.
 */
export function applyEditLocally<T extends StreamWire | SessionWire>(
  current: T,
  body: EditBody
): { after: T; result: EditResult } {
  const after = structuredClone(current);
  const notWritten: Record<string, unknown> = {};
  const key =
    "harness" in current
      ? sessionKeyOf(current as SessionWire)
      : streamKeyOf(current as StreamWire);

  for (const [field, change] of Object.entries(body.changes)) {
    if (field === "references" && change && typeof change === "object" && !Array.isArray(change)) {
      const savedRefs = (current as SessionWire).references;
      const afterRefs = (after as SessionWire).references;
      const beforeRefs = body.before?.references as Record<string, unknown> | undefined;
      const refNotWritten: Record<string, unknown> = {};
      for (const [refKey, refChange] of Object.entries(change as Record<string, unknown>)) {
        const curVal = Object.hasOwn(savedRefs, refKey) ? savedRefs[refKey] : null;
        const hasBefore = beforeRefs !== undefined;
        const desired = hasBefore
          ? mergeValue(beforeRefs[refKey], refChange)
          : structuredClone(refChange);
        const admit = !hasBefore || isDeepStrictEqual(curVal, beforeRefs[refKey]);
        if (admit) {
          afterRefs[refKey] = desired as ReferenceEntry;
        }
        const finalVal = Object.hasOwn(afterRefs, refKey) ? afterRefs[refKey] : null;
        if (!isDeepStrictEqual(finalVal, desired)) {
          refNotWritten[refKey] = structuredClone(finalVal);
        }
      }
      if (Object.keys(refNotWritten).length > 0) {
        notWritten.references = refNotWritten;
      }
      continue;
    }

    const curVal = (current as Record<string, unknown>)[field];
    const hasBefore = body.before !== undefined;
    const desired = hasBefore ? mergeValue(body.before![field], change) : structuredClone(change);
    const admit = !hasBefore || isDeepStrictEqual(curVal, body.before![field]);
    if (admit) {
      (after as Record<string, unknown>)[field] = desired;
    }
    const finalVal = (after as Record<string, unknown>)[field];
    if (!isDeepStrictEqual(finalVal, desired)) {
      notWritten[field] = structuredClone(finalVal);
    }
  }

  if (!isDeepStrictEqual(after, current)) {
    after.revision += 1;
    after.updated_at_ms = Date.now();
  }
  return {
    after,
    result: {
      key,
      not_written: notWritten,
      partial: Object.keys(notWritten).length > 0,
    },
  };
}

/** Retained single-field manual edit for the Pi panel. */
export class FieldEdit {
  readonly base: LocalContext;
  value: unknown;
  error?: string;

  constructor(
    readonly kind: "stream" | "session",
    context: LocalContext,
    readonly field: string
  ) {
    this.base = structuredClone(context);
    this.value = structuredClone((context[kind] as Record<string, unknown> | null)?.[field] ?? null);
  }

  get dirty(): boolean {
    return !isDeepStrictEqual(
      this.value,
      (this.base[this.kind] as Record<string, unknown> | null)?.[this.field] ?? null
    );
  }

  refresh(context: LocalContext): void {
    if (!this.dirty && !this.error) {
      Object.assign(this.base, structuredClone(context));
      this.value = structuredClone((context[this.kind] as Record<string, unknown> | null)?.[this.field] ?? null);
    }
  }

  rebase(context: LocalContext): void {
    Object.assign(this.base, structuredClone(context));
    this.error = undefined;
  }

  async save(
    cli: Pick<StreamCli, "editStream" | "editSession">,
    onResult?: (result: EditResult) => void
  ): Promise<EditResult | undefined> {
    try {
      if (!this.dirty) return;
      const record = this.base[this.kind];
      if (!record) throw new Error(`No attached ${this.kind}`);
      const body: EditBody = {
        changes: { [this.field]: this.value },
        before: { [this.field]: structuredClone((record as Record<string, unknown>)[this.field] ?? null) },
      };
      const result =
        this.kind === "stream"
          ? await cli.editStream(streamKeyOf(record as StreamWire), body)
          : await cli.editSession(sessionKeyOf(record as SessionWire), body);
      onResult?.(result);
      if (Object.hasOwn(result.not_written, this.field)) {
        throw new Error(
          `Field ${this.field} changed concurrently. Your input is retained; rebase on the live field or discard.`
        );
      }
      this.error = undefined;
      return result;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }
}
