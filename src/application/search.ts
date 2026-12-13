/**
 * Search across every version of an owner's artifacts — the versions people thought they had lost.
 *
 * Metadata listings are small; bodies are not. So this walks the store lazily, newest version first,
 * reduces each page to the text a reader actually sees, and stops the moment a bound is reached. It
 * never ranks: a version matches when every term appears in it, and that is the whole contract. Text
 * matching is linear and exact; a host that wants fancier matching can plug in its own SearchIndex.
 *
 * No embeddings: vector search needs an API key, and a stranger must be able to clone this kernel and
 * run a real example with no account and no secrets.
 */

import { asArtifactId, bodyKey, type ArtifactId, type ArtifactMeta } from '../domain/artifact/artifact.ts';
import { forbidden, invalid, notFound } from '../domain/errors.ts';
import type { SearchIndexCandidate } from '../ports/index.ts';
import type { Deps } from './artifacts.ts';

/** Every bound a search may not cross; `truncated` says when one stopped the walk. */
export const SEARCH_BOUNDS = {
  /** Characters of query. */
  maxQueryChars: 200,
  maxArtifacts: 50,
  maxVersions: 200,
  /** UTF-8 bytes of HTML reduced, not bytes returned. */
  maxBytes: 4 * 1024 * 1024,
  maxMatches: 50,
  /** Maximum length of the excerpt around the match; a longer match is cut with an ellipsis. */
  snippetChars: 160,
} as const;

/**
 * Regex mode is deliberately not part of the kernel. A user-supplied pattern cannot be bounded in
 * V8: catastrophic backtracking is a property of the pattern, not the input, so neither a pattern
 * heuristic nor a window makes it safe. Hosts that want fancier matching bring their own adapter.
 */
export const REGEX_UNSUPPORTED =
  'Regex search is not available: a user-supplied pattern cannot be bounded in this runtime. ' +
  'Search for the text itself, or bring your own search adapter.';

export interface SearchInput {
  readonly owner: string;
  readonly query: string;
  /** Narrow the walk to one artifact. Another owner's id is refused, an unknown one is not found. */
  readonly artifactId?: string;
  /** Matches to return, 1..50 (default 50). A smaller value stops the walk and reports `truncated`. */
  readonly limit?: number;
}

export interface VersionMatch {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly createdAt: string;
  /** Plain text around the first match. Never HTML, never script or style content. */
  readonly snippet: string;
}

export interface SearchResult {
  readonly matches: readonly VersionMatch[];
  readonly scanned: {
    readonly artifacts: number;
    readonly versions: number;
    readonly truncated: boolean;
  };
  /**
   * Present only when the caller named one artifact and it matched: which of its versions said this.
   * Answers "which version said X" in one field instead of making the caller diff 64 rows. Absent for
   * a cross-artifact search, and absent when nothing matched.
   */
  readonly history?: SearchHistory;
}

/** The version spread of one artifact's matches, ascending. */
export interface SearchHistory {
  /** Oldest version that matched. */
  readonly firstVersion: number;
  /** Newest version that matched. Equal to `firstVersion` when only one did. */
  readonly lastVersion: number;
  /** Every matching version, ascending, no duplicates. */
  readonly versions: number[];
  /** Whether the artifact's current version is one of them. */
  readonly presentInLatest: boolean;
}

interface Hit {
  readonly index: number;
}

interface Matcher {
  find(text: string): Hit | null;
}

/**
 * The terms of a query: split on whitespace, ignore case. Every term must appear. Shared with the
 * `SearchIndex` port, which is handed the same terms so an adapter and the default matcher disagree
 * only about *where* the text is, never about what counts as a match.
 */
function termsOf(query: string): string[] {
  return query.split(/\s+/).filter((term) => term.length > 0).map((term) => term.toLowerCase());
}

/**
 * The default matcher. Require every term, ignore case. `index` is where the earliest term starts, so
 * the snippet always shows the part of the page that matched first.
 */
function textMatcher(terms: readonly string[]): Matcher {
  return {
    find(text) {
      const haystack = text.toLowerCase();
      let first = -1;
      for (const term of terms) {
        const at = haystack.indexOf(term);
        if (at === -1) return null;
        if (first === -1 || at < first) first = at;
      }
      return first === -1 ? null : { index: first };
    },
  };
}

/**
 * HTML to the words a reader sees, in one left-to-right pass:
 * comments, then the elements whose contents are code or metadata (`script`, `style`, `template`,
 * `noscript`, `svg`, `title` — a title is metadata), then any surviving tag and its attributes, then
 * the entities the kernel's own pages use. `head` is special: its `</head>` is optional in HTML5, so
 * it stops at the next `<body` rather than swallowing the page.
 *
 * The pass is index-based rather than a chain of regexes so it is linear in the input: a tag ends at
 * the first `>` that is not inside a quoted attribute value, and a `<` with no `>` after it costs the
 * remaining scan once. Contents of a raw element run to their matching close tag, or to end-of-input
 * when the element is never closed.
 */
export function reduceHtml(html: string): string {
  const length = html.length;
  // A length-preserving ASCII lower case, so close-tag lookups are case-insensitive and keep indices.
  const lower = html.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  const out: string[] = [];
  let cursor = 0;
  let textStart = 0;

  while (cursor < length) {
    const open = html.indexOf('<', cursor);
    if (open === -1) break;
    if (open > textStart) out.push(html.slice(textStart, open));

    if (html.startsWith('<!--', open)) {
      // `<!-->` and `<!--->` are abrupt (empty) comments, not the start of a comment that runs on.
      if (html.startsWith('<!-->', open)) {
        out.push(' ');
        cursor = open + 5;
        textStart = cursor;
        continue;
      }
      if (html.startsWith('<!--->', open)) {
        out.push(' ');
        cursor = open + 6;
        textStart = cursor;
        continue;
      }
      const close = html.indexOf('-->', open + 4);
      if (close === -1) {
        // An unterminated comment is not prose; it swallows the rest of the document.
        textStart = length;
        cursor = length;
        break;
      }
      out.push(' ');
      cursor = close + 3;
      textStart = cursor;
      continue;
    }

    const tag = scanTag(html, open);
    if (tag === null) {
      // No '>' anywhere after this '<' (honouring quotes), so nothing after it can be a tag. Keep the
      // remainder as text and stop: charging this scan to the rest of the input only once is what
      // keeps '<'.repeat(n) linear instead of quadratic.
      textStart = open;
      break;
    }

    out.push(' ');
    if (!tag.closing && RAW_TEXT.has(tag.name)) {
      // HTML5 ignores the self-closing flag on a raw-text element: `<script/>` still starts a script.
      const close = findCloseTag(lower, tag.end, tag.name);
      if (close === -1) {
        // An unclosed script/style/svg/noscript runs to the end of the document.
        textStart = length;
        cursor = length;
        break;
      }
      cursor = close;
      textStart = close;
      continue;
    }
    if (!tag.closing && tag.name === 'head') {
      const close = findCloseTag(lower, tag.end, 'head');
      if (close !== -1) {
        cursor = close;
        textStart = close;
        continue;
      }
      // `</head>` is optional in HTML5. Stop at <body (whose contents are prose) or at EOF, so an
      // unclosed head cannot make the whole page unreachable without even a truncated signal.
      const body = lower.indexOf('<body', tag.end);
      if (body !== -1) {
        cursor = body;
        textStart = body;
        continue;
      }
      textStart = length;
      cursor = length;
      break;
    }
    cursor = tag.end;
    textStart = tag.end;
    out.push(' ');
  }

  if (textStart < length) out.push(html.slice(textStart));

  const decoded = out
    .join('')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (whole, name: string) => decodeEntity(whole, name));
  // Decoding happens once, after tag removal, so an escaped `&amp;lt;` stays `&lt;` and is never
  // re-read as a tag. Angle brackets that survived (or were decoded from `&lt;`) are re-escaped so
  // the snippet can never carry markup characters: it is prose, not HTML.
  return decoded
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Elements whose contents are not prose: the reader never sees them as text. */
const RAW_TEXT = new Set(['script', 'style', 'template', 'noscript', 'svg', 'title']);

interface TagScan {
  /** Index just past the tag's closing `>`. */
  readonly end: number;
  readonly name: string;
  readonly closing: boolean;
  readonly selfClosing: boolean;
}

/**
 * Scan one tag from its `<`. The end is the first `>` that is not inside a quoted attribute value,
 * so `<div title="a > b">` ends at the real closing bracket, not at the one in the title.
 * Returns null when the input ends before the tag closes.
 */
function scanTag(html: string, start: number): TagScan | null {
  let i = start + 1;
  const closing = html[i] === '/';
  if (closing) i += 1;
  const nameStart = i;
  while (i < html.length && isNameChar(html[i]!)) i += 1;
  const name = html.slice(nameStart, i).toLowerCase();

  let quote: string | null = null;
  let lastSignificant = '';
  while (i < html.length) {
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return { end: i + 1, name, closing, selfClosing: !closing && lastSignificant === '/' };
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      lastSignificant = ch;
    }
    i += 1;
  }
  return null;
}

function isNameChar(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === ':' || ch === '-' || ch === '_';
}

/** Index just past the matching `</name …>`, or -1 when the element is never closed. */
function findCloseTag(lower: string, from: number, name: string): number {
  const needle = `</${name}`;
  let at = lower.indexOf(needle, from);
  while (at !== -1) {
    const after = lower[at + needle.length];
    if (after === '>' || after === '/' || after === ' ' || after === '\t' || after === '\n' || after === '\r') {
      const close = lower.indexOf('>', at + needle.length);
      return close === -1 ? -1 : close + 1;
    }
    at = lower.indexOf(needle, at + 1);
  }
  return -1;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntity(whole: string, name: string): string {
  const named = NAMED_ENTITIES[name.toLowerCase()];
  if (named !== undefined) return named;
  if (name.startsWith('#')) {
    const code = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
  }
  // Unknown entity: keep it verbatim rather than swallowing text.
  return whole;
}

function utf8Bytes(text: string): number {
  // Same measure the publish policy uses; no per-body TextEncoder allocation.
  return Buffer.byteLength(text, 'utf8');
}

/** Up to `snippetChars` characters around the hit, with an ellipsis only when text was cut. */
function snippetOf(text: string, hit: Hit): string {
  const max = SEARCH_BOUNDS.snippetChars;
  const lead = Math.min(60, Math.floor(max / 2));
  let start = Math.max(0, hit.index - lead);
  let end = Math.min(text.length, start + max);
  start = Math.max(0, end - max);

  const left = start > 0;
  let right = end < text.length;
  // Ellipses count against the bound, so a snippet is never wider than snippetChars — even when the
  // match itself is longer than the whole excerpt.
  let budget = max - (left ? 1 : 0) - (right ? 1 : 0);
  let body = text.slice(start, end);
  if (body.length > budget) {
    if (left && end === text.length) {
      // The window reaches the end of the text and the leading ellipsis spent one character. Shift
      // the window right instead of dropping the matched tail and then pretending text was cut.
      start += body.length - budget;
      body = text.slice(start, end);
    } else {
      body = body.slice(0, budget);
      if (!right) {
        right = true;
        budget = max - (left ? 1 : 0) - 1;
        body = body.slice(0, Math.max(0, budget));
      }
    }
  }
  body = body.trim();
  return `${left ? '…' : ''}${body}${right ? '…' : ''}`;
}

/**
 * Walk the owner's artifacts and versions, newest first, within every bound. One match per version:
 * the question is "which versions have this", and repeating a term ten times in one page answers it
 * ten times. A missing body is skipped — a search is a read across many pages, not a fetch of one.
 *
 * The walk is the default and the fallback. A host that supplies `Deps.search` gets to name the
 * candidate versions instead; that adapter only narrows the set of bodies to read. Everything that
 * decides what an answer *is* — matching, the bounds, ownership, and the snippet that must never be
 * markup — happens here, so those rules have exactly one implementation.
 */
export async function searchVersions(deps: SearchDeps, input: SearchInput): Promise<SearchResult> {
  const query = validateQuery(input.query);
  // One artifact is a bounded corpus (DEFAULT_LIMITS caps an artifact at 64 edits), so its ceiling is
  // the version bound rather than the cross-artifact match bound. 64 versions is the whole answer,
  // and refusing to return the 51st of them served nobody.
  const ceiling = input.artifactId === undefined ? SEARCH_BOUNDS.maxMatches : SEARCH_BOUNDS.maxVersions;
  const limit = input.limit === undefined ? ceiling : validateLimit(input.limit, ceiling);
  const terms = termsOf(query);
  const matcher = textMatcher(terms);
  const plan = await planWalk(deps, input, terms);
  let truncated = plan.truncated;

  const matches: VersionMatch[] = [];
  let artifacts = 0;
  let versions = 0;
  let bytes = 0;

  walk: for (const group of plan.groups) {
    artifacts += 1;
    // Newest first: a search for text is usually "where did I last write this".
    for (const entry of group.entries) {
      if (versions >= SEARCH_BOUNDS.maxVersions) {
        truncated = true;
        break walk;
      }
      const html = await deps.bodies.get(bodyKey(group.meta.id, entry.version));
      if (html === null) {
        // A version with a missing body was still attempted, so it counts against the bound and is
        // reported: `scanned.versions` must never under-report the walk.
        versions += 1;
        continue;
      }
      const size = utf8Bytes(html);
      // It was read and measured, so it counts even when it crosses the byte bound: scanned must
      // never under-report the walk.
      versions += 1;
      if (bytes + size > SEARCH_BOUNDS.maxBytes) {
        truncated = true;
        break walk;
      }
      bytes += size;
      const text = reduceHtml(html);
      const hit = matcher.find(text);
      if (hit === null) continue;
      if (matches.length >= limit) {
        // There is another match; a bound, not the store, stopped the answer.
        truncated = true;
        break walk;
      }
      matches.push({
        artifactId: group.meta.id,
        title: group.meta.title,
        version: entry.version,
        createdAt: entry.createdAt,
        snippet: snippetOf(text, hit),
      });
    }
  }

  const scanned = { artifacts, versions, truncated };
  const history = historyOf(matches, plan.latest);
  return { matches, scanned, ...(history === undefined ? {} : { history }) };
}

/**
 * Which versions of the one named artifact said this, from the matches already found — no extra
 * reads, no second walk. Absent for a cross-artifact search (there is no single "latest" to compare
 * against) and absent when nothing matched (there is no version to name).
 */
function historyOf(matches: readonly VersionMatch[], latest: number | undefined): SearchHistory | undefined {
  if (latest === undefined || matches.length === 0) return undefined;
  const versions = [...new Set(matches.map((match) => match.version))].sort((a, b) => a - b);
  return {
    firstVersion: versions[0]!,
    lastVersion: versions[versions.length - 1]!,
    versions,
    presentInLatest: versions.includes(latest),
  };
}

/** Shared by every surface, so REST and MCP refuse the same input with the same words. */
export function validateQuery(query: unknown): string {
  if (typeof query !== 'string') throw invalid('query must be a string');
  const trimmed = query.trim();
  if (trimmed.length === 0) throw invalid('query is required; pass the text to look for');
  if (trimmed.length > SEARCH_BOUNDS.maxQueryChars) {
    throw invalid(`query is too long (max ${SEARCH_BOUNDS.maxQueryChars} characters)`, {
      maxQueryChars: SEARCH_BOUNDS.maxQueryChars,
    });
  }
  return trimmed;
}

/**
 * A limit above the bound is clamped, not refused; 51 and 1e9 return at most `ceiling`. The ceiling
 * is the cross-artifact match bound by default and the version bound when the caller named one
 * artifact — 64 versions is the whole corpus for an artifact, so 50 was a bound nobody needed.
 */
export function validateLimit(limit: unknown, ceiling: number = SEARCH_BOUNDS.maxMatches): number {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) throw invalid('limit must be a positive integer');
  return Math.min(limit, ceiling);
}

/**
 * REST carries query parameters as strings and MCP may carry a number. Quote the same textual value
 * on both surfaces so the refusal message is identical.
 */
export function validateArtifactId(value: unknown): ArtifactId {
  if (typeof value !== 'string') {
    throw invalid(`Not an artifact id: ${JSON.stringify(String(value))}`, { value: String(value) });
  }
  return asArtifactId(value);
}

type VersionEntry = ArtifactMeta['versions'][number];

/** What the search depends on: the store and the bodies it reads, plus the optional index. */
type SearchDeps = Pick<Deps, 'store' | 'bodies' | 'search'>;

/** One artifact and the versions of it that are worth reading, newest first. */
interface WalkGroup {
  readonly meta: ArtifactMeta;
  readonly entries: readonly VersionEntry[];
}

interface WalkPlan {
  readonly groups: readonly WalkGroup[];
  readonly truncated: boolean;
  /** The named artifact's current version, when the caller named one. */
  readonly latest?: number;
}

/** Newest first: a search for text is usually "where did I last write this". */
function newestFirst(meta: ArtifactMeta): VersionEntry[] {
  return [...meta.versions].sort((a, b) => b.version - a.version);
}

/**
 * Either one named artifact or the owner's listing. The listing asks for one more than the bound so
 * "there were more artifacts" is a fact, not a guess.
 */
async function candidatesFor(
  deps: SearchDeps,
  input: SearchInput,
): Promise<{ metas: readonly ArtifactMeta[]; truncated: boolean }> {
  if (input.artifactId !== undefined) {
    const id = validateArtifactId(input.artifactId);
    const meta = await deps.store.get(id);
    if (meta === null) throw notFound('No such artifact', { id });
    if (meta.owner !== input.owner) throw forbidden('That artifact belongs to someone else');
    return { metas: [meta], truncated: false };
  }
  const listed = await deps.store.list(input.owner, { limit: SEARCH_BOUNDS.maxArtifacts + 1 });
  return {
    metas: listed.slice(0, SEARCH_BOUNDS.maxArtifacts),
    truncated: listed.length > SEARCH_BOUNDS.maxArtifacts,
  };
}

/**
 * Decide which bodies the walk will read.
 *
 * A named artifact is served by the direct read: it is one store lookup, the identifier has already
 * narrowed the corpus, and the port's request shape carries no artifact field. Everything else may
 * ask the host's index; `null` from it means the index cannot answer, so the scan runs — the same
 * walk a deployment with no index gets.
 */
async function planWalk(deps: SearchDeps, input: SearchInput, terms: readonly string[]): Promise<WalkPlan> {
  if (input.artifactId !== undefined) {
    const candidates = await candidatesFor(deps, input);
    const [meta] = candidates.metas;
    return {
      groups: candidates.metas.map((each) => ({ meta: each, entries: newestFirst(each) })),
      truncated: candidates.truncated,
      ...(meta === undefined ? {} : { latest: meta.version }),
    };
  }

  if (deps.search !== undefined) {
    const indexed = await deps.search.search({ owner: input.owner, terms, limit: SEARCH_BOUNDS.maxVersions });
    if (indexed !== null) return groupsFromIndex(deps, input.owner, indexed);
  }

  const candidates = await candidatesFor(deps, input);
  return {
    groups: candidates.metas.map((each) => ({ meta: each, entries: newestFirst(each) })),
    truncated: candidates.truncated,
  };
}

/**
 * Turn an index's candidate list into the groups to read, inside the same bounds the scan obeys.
 *
 * The adapter is not trusted. Each candidate is resolved through the store, which is the only place
 * that knows what exists and who owns it: an id that is unknown, or that belongs to someone else, is
 * dropped rather than read. Candidates beyond the artifact and version bounds are dropped and
 * reported as `truncated`, so an index that over-returns cannot widen the answer — it can only name
 * which bodies are worth reading, and the walk still decides what matched.
 */
async function groupsFromIndex(
  deps: SearchDeps,
  owner: string,
  candidates: readonly SearchIndexCandidate[],
): Promise<WalkPlan> {
  const wanted = new Map<string, Set<number>>();
  let truncated = false;
  let versions = 0;

  for (const candidate of candidates) {
    let forArtifact = wanted.get(candidate.artifactId);
    if (forArtifact === undefined) {
      if (wanted.size >= SEARCH_BOUNDS.maxArtifacts) {
        truncated = true;
        break;
      }
      forArtifact = new Set<number>();
      wanted.set(candidate.artifactId, forArtifact);
    }
    if (forArtifact.has(candidate.version)) continue;
    if (versions >= SEARCH_BOUNDS.maxVersions) {
      truncated = true;
      break;
    }
    forArtifact.add(candidate.version);
    versions += 1;
  }

  const groups: WalkGroup[] = [];
  for (const [artifactId, wantedVersions] of wanted) {
    const meta = await deps.store.get(asArtifactId(artifactId));
    if (meta === null || meta.owner !== owner) continue;
    const entries = newestFirst(meta).filter((entry) => wantedVersions.has(entry.version));
    if (entries.length === 0) continue;
    groups.push({ meta, entries });
  }

  return { groups, truncated };
}
