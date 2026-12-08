import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { referenceText } from "./streams-cli.mjs";

export const REPORT_STATUSES = ["active", "waiting", "blocked", "parked", "done"];
export const STATUSES = [...REPORT_STATUSES, "closed"];
export const MODES = ["automatic", "manual"];
export const REFERENCE_KINDS = ["document", "pr", "issue", "link"];
export const REFERENCE_ROLES = ["deliverable", "dependency", "brief", "background"];
export const REFERENCE_STATUSES = ["active", "fulfilled", "dropped"];

export function isReferenceText(value) {
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    !/[\ud800-\udfff]/u.test(value) &&
    /[^\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u.test(
      value
    )
  );
}

export function isPathKey(value) {
  if (!isReferenceText(value)) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (value.startsWith("/") || value.includes("\\")) return false;
  const segments = value.split("/");
  if (segments[0]?.includes(":")) return false;
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

export function referenceUrl(value) {
  if (!isReferenceText(value) || /[\\\p{White_Space}\p{Cc}\p{Cf}]/u.test(value)) {
    return undefined;
  }
  try {
    if (/[\p{Cc}\p{Cf}]/u.test(decodeURIComponent(value))) return undefined;
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) &&
      url.host &&
      !url.username &&
      !url.password
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

const GITHUB_HOST_PREFIX = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const GITHUB_SLUG = /^[A-Za-z0-9._-]+$/;
const REPO_NUMBER_SHORTHAND = /^#([1-9][0-9]*)$/;

function isGithubHost(host) {
  const lower = host.toLowerCase();
  if (lower === "github.com") return true;
  if (!lower.endsWith(".github.com")) return false;
  return GITHUB_HOST_PREFIX.test(lower.slice(0, -".github.com".length));
}

function parseGithubOwnerRepo(rawPath) {
  const cleaned = rawPath.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = cleaned.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (
    !GITHUB_SLUG.test(owner) ||
    !GITHUB_SLUG.test(repo) ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".."
  ) {
    return null;
  }
  return `https://github.com/${owner}/${repo}`;
}

/**
 * Derive a canonical `https://github.com/<owner>/<repo>` web URL from a GitHub
 * git remote URL (including `*.github.com` SSH host aliases such as `ddoghq.github.com`).
 * Returns `null` for non-GitHub or unrecognized remotes.
 */
export function githubRepoWebUrl(remoteUrl) {
  if (!isReferenceText(remoteUrl) || /[\p{White_Space}\p{Cc}\p{Cf}]/u.test(remoteUrl)) {
    return null;
  }
  const trimmed = remoteUrl.trim();

  if (!trimmed.includes("://")) {
    const match = /^(?:[^@/:]+@)?([^@/:]+):(.+)$/.exec(trimmed);
    if (!match) return null;
    const [, host, path] = match;
    if (!isGithubHost(host)) return null;
    return parseGithubOwnerRepo(path);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
  if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.port) return null;
  if (parsed.search || parsed.hash) return null;
  if (!isGithubHost(parsed.hostname)) return null;
  return parseGithubOwnerRepo(parsed.pathname);
}

/**
 * Resolve a `#N` PR or issue shorthand against a GitHub `directory.repository.url`.
 * Full HTTP(S) URLs pass through unchanged; unrecognized remotes or keys return `null`.
 */
export function normalizeReferenceUrlKey(repositoryUrl, kind, rawKey) {
  if (!isReferenceText(rawKey)) return null;
  const trimmed = rawKey.trim();
  if (referenceUrl(trimmed)) return trimmed;
  if (kind !== "pr" && kind !== "issue") return null;
  const match = REPO_NUMBER_SHORTHAND.exec(trimmed);
  if (!match) return null;
  const repoWebUrl = githubRepoWebUrl(repositoryUrl);
  if (!repoWebUrl) return null;
  const segment = kind === "pr" ? "pull" : "issues";
  return `${repoWebUrl}/${segment}/${match[1]}`;
}

/**
 * Turn a raw document path (relative or absolute) into a relative path key under `directoryPath`.
 * Refuses `..`, paths outside `directoryPath`, and invalid path keys.
 * Resolves the longest existing ancestor of the parent directory via `realpathSync` when direct
 * prefix stripping fails (so macOS `/var` vs `/private/var` works), keeping the final name unchanged.
 */
export function normalizeDocumentKey(directoryPath, rawPath) {
  if (!isReferenceText(rawPath)) return null;
  if (!directoryPath || !isAbsolute(directoryPath)) return null;
  if (rawPath.includes("\\")) return null;
  if (!isAbsolute(rawPath)) {
    const trimmed = rawPath.replace(/^(?:\.\/)+/, "");
    return isPathKey(trimmed) ? trimmed : null;
  }
  const rawSegments = rawPath.split("/");
  if (rawSegments.includes("..")) return null;

  const tryStrip = (base, candidate) => {
    const rel = relative(base, candidate);
    if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return null;
    const normalized = sep === "/" ? rel : rel.split(sep).join("/");
    return isPathKey(normalized) ? normalized : null;
  };

  const direct = tryStrip(directoryPath, rawPath);
  if (direct) return direct;

  let canonicalBase = directoryPath;
  try {
    canonicalBase = realpathSync(directoryPath);
  } catch {
    // Keep original directoryPath if it does not exist on disk.
  }

  const fileName = basename(rawPath);
  let cursor = dirname(rawPath);
  const tail = [fileName];
  while (cursor && cursor !== dirname(cursor)) {
    try {
      const resolvedAncestor = realpathSync(cursor);
      const rebuilt = resolve(resolvedAncestor, ...tail.reverse());
      return tryStrip(canonicalBase, rebuilt);
    } catch {
      tail.push(basename(cursor));
      cursor = dirname(cursor);
    }
  }
  return null;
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

function cleanText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && isReferenceText(trimmed) ? trimmed : null;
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

/**
 * Filter model Session proposals against format-6 rules, producing a single
 * `session edit --input -` body with exact `before` values.
 */
export function buildSessionReportEdit(session, naming, rawChanges, rawProposals, notices = []) {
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
      if (!kind || !REFERENCE_KINDS.includes(kind)) continue;
      if (typeof raw.key !== "string" || !raw.key.trim()) continue;
      const name = cleanText(raw.name);
      const purpose = cleanText(raw.purpose);
      if (
        !name ||
        !purpose ||
        !role ||
        !REFERENCE_ROLES.includes(role) ||
        !status ||
        !REFERENCE_STATUSES.includes(status)
      ) {
        continue;
      }

      let normalizedKey;
      if (kind === "document") {
        const key = normalizeDocumentKey(session.directory?.path, raw.key.trim());
        if (!key) {
          notices.push(
            `Skipped document outside Session directory (${referenceText(raw.key)}); save external outputs with the artifact tool instead.`
          );
          continue;
        }
        normalizedKey = key;
      } else {
        const key = normalizeReferenceUrlKey(session.directory?.repository?.url, kind, raw.key);
        if (!key) continue;
        normalizedKey = key;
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

/**
 * Filter model Stream proposals against format-6 rules, producing a single
 * `stream edit --input -` body with exact `before` values.
 */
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

/** Summarize reference entries that landed (omitted from `not_written.references`). */
export function summarizeWrittenReferences(body, result) {
  const sent = body.changes.references;
  if (!sent || typeof sent !== "object" || Array.isArray(sent)) return [];
  const before = body.before?.references ?? {};
  const notWritten = result.not_written.references ?? {};
  const messages = [];

  for (const [key, entry] of Object.entries(sent)) {
    if (Object.hasOwn(notWritten, key)) continue;
    const prev = before[key] ?? null;
    if (!prev) {
      messages.push(`Reference added: ${referenceText(entry.name)}`);
    } else if (prev.status !== entry.status) {
      messages.push(`Reference ${entry.status}: ${referenceText(entry.name)}`);
    }
  }
  return messages;
}

/** Build a `before` map for a record matching every key in `changes` (and inside `references`). */
export function buildBeforeForChanges(record, changes) {
  const before = {};
  for (const [key, value] of Object.entries(changes)) {
    if (key === "references" && value && typeof value === "object" && !Array.isArray(value)) {
      const savedRefs = record.references ?? {};
      const refBefore = {};
      for (const refKey of Object.keys(value)) {
        refBefore[refKey] = Object.hasOwn(savedRefs, refKey)
          ? structuredClone(savedRefs[refKey])
          : null;
      }
      before.references = refBefore;
    } else {
      before[key] = structuredClone(record[key] ?? null);
    }
  }
  return before;
}
