/**
 * Structured video version changes, cut-aware timeline mapping, and prompt secret checks.
 * Design inspired by agentnativeinc/v2 (MIT); clean-room TypeScript implementation with zero deps.
 */

export const CHANGE_KINDS = ["text", "captions", "graphics", "video", "voice", "music", "sfx"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];
export type ChangeQualifier = "added" | "retimed";

export type SpanChange = {
  form: "span";
  from: number;
  to: number;
  text: string;
  kind?: ChangeKind;
  src?: string;
  qualifier?: ChangeQualifier;
};

export type CutChange = {
  form: "cut";
  at: number;
  removed: number;
  text: string;
};

export type WholeChange = {
  form: "whole";
  text: string;
  kind?: ChangeKind;
  src?: string;
};

export type VersionChange = SpanChange | CutChange | WholeChange;

export type VersionSnapshot = {
  id: string;
  title: string;
  prompts: string[];
  model?: string;
  savedAt: string;
  changes: VersionChange[];
  resolves?: string[];
};

export type ProjectedChange = {
  versionId: string;
  form: VersionChange["form"];
  text: string;
  from: number;
  to: number;
  removed?: number;
  kind?: ChangeKind;
  src?: string;
  qualifier?: ChangeQualifier;
  gone: boolean;
};

const EPS = 1e-3;
const KIND_SET = new Set<string>(CHANGE_KINDS);
const TIME_RE = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/;

function parseSeconds(token: string): number | null {
  const m = TIME_RE.exec(token);
  if (!m) return null;
  const mins = m[1] ? Number(m[1]) : 0;
  const secs = Number(m[2]);
  if (!Number.isFinite(mins) || !Number.isFinite(secs) || secs < 0) return null;
  if (m[1] && secs >= 60) return null;
  return round3(mins * 60 + secs);
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function parseKindAndSrc(rest: string): { kind?: ChangeKind; src?: string; text: string } {
  const trimmed = rest.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const head = trimmed.slice(0, colonIdx).trim();
    const tail = trimmed.slice(colonIdx + 1).trim();
    const parts = head.split(/\s+/);
    if (parts.length >= 1 && parts.length <= 2 && KIND_SET.has(parts[0]!)) {
      return {
        kind: parts[0] as ChangeKind,
        ...(parts[1] ? { src: parts[1] } : {}),
        text: tail,
      };
    }
  }
  const firstSpace = trimmed.indexOf(" ");
  if (firstSpace > 0) {
    const first = trimmed.slice(0, firstSpace);
    if (KIND_SET.has(first)) {
      return { kind: first as ChangeKind, text: trimmed.slice(firstSpace + 1).trim() };
    }
  }
  return { text: trimmed };
}

/**
 * Parse a compact change specification line:
 * - Cut:    `cut 0:03.4 3.4s removed filler pause`
 * - Span:   `0:04-0:09 [added|retimed] [kind [src]:] description`
 * - Moment: `0:12 [added|retimed] [kind [src]:] description`
 * - Whole:  `[kind [src]:] description`
 */
export function parseChangeSpec(raw: string): VersionChange {
  const line = raw.trim();
  if (!line) throw new Error("change spec cannot be empty");

  if (/^cut\s+/i.test(line)) {
    const parts = line.split(/\s+/);
    if (parts.length < 4) throw new Error(`malformed cut spec: ${raw}`);
    const at = parseSeconds(parts[1]!);
    const durMatch = /^(\d+(?:\.\d+)?)s$/i.exec(parts[2]!);
    if (at === null || !durMatch) throw new Error(`malformed cut timing: ${raw}`);
    const removed = round3(Number(durMatch[1]));
    if (!Number.isFinite(removed) || removed <= 0) throw new Error(`cut duration must be > 0: ${raw}`);
    const text = parts.slice(3).join(" ").trim();
    if (!text) throw new Error(`cut spec needs a description: ${raw}`);
    return { form: "cut", at, removed, text };
  }

  const firstSpace = line.indexOf(" ");
  if (firstSpace > 0) {
    const first = line.slice(0, firstSpace);
    let rest = line.slice(firstSpace + 1).trim();
    const dashParts = first.split("-");
    if (dashParts.length === 2) {
      const from = parseSeconds(dashParts[0]!);
      const to = parseSeconds(dashParts[1]!);
      if (from !== null && to !== null) {
        if (to < from) throw new Error(`backward span (${from}s > ${to}s): ${raw}`);
        let qualifier: ChangeQualifier | undefined;
        const qMatch = /^(added|retimed)\s+(.+)$/.exec(rest);
        if (qMatch) {
          qualifier = qMatch[1] as ChangeQualifier;
          rest = qMatch[2]!;
        }
        const { kind, src, text } = parseKindAndSrc(rest);
        if (!text) throw new Error(`change spec needs a description: ${raw}`);
        return { form: "span", from, to, text, ...(kind ? { kind } : {}), ...(src ? { src } : {}), ...(qualifier ? { qualifier } : {}) };
      }
    } else if (dashParts.length === 1) {
      const at = parseSeconds(first);
      if (at !== null) {
        let qualifier: ChangeQualifier | undefined;
        const qMatch = /^(added|retimed)\s+(.+)$/.exec(rest);
        if (qMatch) {
          qualifier = qMatch[1] as ChangeQualifier;
          rest = qMatch[2]!;
        }
        const { kind, src, text } = parseKindAndSrc(rest);
        if (!text) throw new Error(`change spec needs a description: ${raw}`);
        return { form: "span", from: at, to: at, text, ...(kind ? { kind } : {}), ...(src ? { src } : {}), ...(qualifier ? { qualifier } : {}) };
      }
    }
  }

  const { kind, src, text } = parseKindAndSrc(line);
  if (!text) throw new Error(`change spec needs a description: ${raw}`);
  return { form: "whole", text, ...(kind ? { kind } : {}), ...(src ? { src } : {}) };
}

function cutsOf(v: VersionSnapshot): CutChange[] {
  return v.changes.filter((c): c is CutChange => c.form === "cut");
}

/** Map a timestamp `t` in version `v` back to the equivalent timestamp in the immediately preceding version. */
export function stepTimeBackward(v: VersionSnapshot, t: number): number {
  const addedBack = cutsOf(v)
    .filter((c) => c.at <= t + EPS)
    .reduce((sum, c) => sum + c.removed, 0);
  return round3(t + addedBack);
}

/** Map a timestamp `t` in the version before `v` forward into `v`, or `null` if `v` cut that moment out. */
export function stepTimeForward(v: VersionSnapshot, t: number): number | null {
  let offset = 0;
  const sorted = cutsOf(v).toSorted((a, b) => a.at - b.at);
  for (const c of sorted) {
    const startInPrev = c.at + offset;
    if (t < startInPrev - EPS) break;
    if (t < startInPrev + c.removed - EPS) return null;
    offset += c.removed;
  }
  return round3(Math.max(0, t - offset));
}

function indexOfVersion(versions: readonly VersionSnapshot[], id: string): number {
  const idx = versions.findIndex((v) => v.id === id);
  if (idx === -1) throw new Error(`unknown version: ${id}`);
  return idx;
}

/** Map timestamp `t` in `fromId` backward to `toId` across every cut in between (`fromId` >= `toId`). */
export function mapTimeBackward(
  versions: readonly VersionSnapshot[],
  fromId: string,
  toId: string,
  t: number,
): number {
  const fromIdx = indexOfVersion(versions, fromId);
  const toIdx = indexOfVersion(versions, toId);
  if (fromIdx < toIdx) throw new Error(`mapTimeBackward requires ${fromId} >= ${toId}`);
  let cur = t;
  for (let i = fromIdx; i > toIdx; i--) {
    cur = stepTimeBackward(versions[i]!, cur);
  }
  return round3(cur);
}

/** Map timestamp `t` in `fromId` forward to `toId`, returning `null` if any intermediate cut removed that moment. */
export function mapTimeForward(
  versions: readonly VersionSnapshot[],
  fromId: string,
  toId: string,
  t: number,
): number | null {
  const fromIdx = indexOfVersion(versions, fromId);
  const toIdx = indexOfVersion(versions, toId);
  if (fromIdx > toIdx) throw new Error(`mapTimeForward requires ${fromId} <= ${toId}`);
  let cur: number | null = t;
  for (let i = fromIdx + 1; i <= toIdx; i++) {
    cur = stepTimeForward(versions[i]!, cur);
    if (cur === null) return null;
  }
  return round3(cur);
}

/**
 * Collect every change introduced strictly after `baseId` up to and including `headId`,
 * projected onto `headId`'s timeline. Changes removed by a later cut are marked `gone: true`.
 */
export function projectChanges(
  versions: readonly VersionSnapshot[],
  baseId: string,
  headId: string,
): ProjectedChange[] {
  const baseIdx = indexOfVersion(versions, baseId);
  const headIdx = indexOfVersion(versions, headId);
  if (headIdx < baseIdx) throw new Error(`projectChanges requires ${headId} >= ${baseId}`);

  const out: ProjectedChange[] = [];
  for (let i = baseIdx + 1; i <= headIdx; i++) {
    const v = versions[i]!;
    for (const c of v.changes) {
      if (c.form === "whole") {
        out.push({
          versionId: v.id,
          form: "whole",
          text: c.text,
          from: 0,
          to: 0,
          ...(c.kind ? { kind: c.kind } : {}),
          ...(c.src ? { src: c.src } : {}),
          gone: false,
        });
      } else if (c.form === "cut") {
        const mapped = mapTimeForward(versions, v.id, headId, c.at);
        out.push({
          versionId: v.id,
          form: "cut",
          text: c.text,
          from: mapped ?? 0,
          to: mapped ?? 0,
          removed: c.removed,
          gone: mapped === null,
        });
      } else {
        const mappedFrom = mapTimeForward(versions, v.id, headId, c.from);
        const mappedTo = c.to === c.from ? mappedFrom : mapTimeForward(versions, v.id, headId, c.to);
        const gone = mappedFrom === null && mappedTo === null;
        const from = mappedFrom ?? mappedTo ?? 0;
        const to = mappedTo ?? mappedFrom ?? 0;
        out.push({
          versionId: v.id,
          form: "span",
          text: c.text,
          from,
          to: Math.max(from, to),
          ...(c.kind ? { kind: c.kind } : {}),
          ...(c.src ? { src: c.src } : {}),
          ...(c.qualifier ? { qualifier: c.qualifier } : {}),
          gone,
        });
      }
    }
  }
  return out;
}

const SECRET_RULES: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "OpenAI/Anthropic key", re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: "Private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: "Inline api_key assignment", re: /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9_.-]{16,}/i },
];

/** Return names of any credential patterns detected in text (never returns the matched secret). */
export function findSecretPatterns(text: string): string[] {
  const hits: string[] = [];
  for (const rule of SECRET_RULES) {
    if (rule.re.test(text)) hits.push(rule.name);
  }
  return hits;
}

/** Throw if any prompt, title, or change text looks like it contains a secret or credential. */
export function assertNoSecrets(fields: readonly string[]): void {
  const found = new Set<string>();
  for (const field of fields) {
    for (const hit of findSecretPatterns(field)) found.add(hit);
  }
  if (found.size > 0) {
    throw new Error(`refused to save version metadata containing potential credentials (${[...found].join(", ")}); replace with [REDACTED]`);
  }
}
