/**
 * A host's own way of finding candidate versions, for when the store is too big to scan.
 *
 * The default search walks every body the owner has and reduces each one to text. That is honest and
 * bounded, but it is O(versions read) per query. A deployment with a real index (Postgres full-text,
 * an inverted table, a search service) can hand the kernel an adapter over it and keep the scan as
 * the fallback for when the index is cold or absent.
 *
 * What this port does NOT own:
 *
 * - **The corpus stays the store's.** An adapter answers from whatever index it keeps, but the
 *   artifacts and bodies remain the store's. There is never a second copy of the pages here: the use
 *   case re-reads each candidate body and does the matching itself.
 * - **Findings stay bounded by the use case.** The adapter's answer is a *candidate list*, not a
 *   result. The application decides how many artifacts, versions, bytes and matches it will consider,
 *   and it ignores candidates that are stale, foreign or absent. An adapter that over-returns cannot
 *   widen an answer.
 * - **A snippet is never markup.** Snippets are cut from the store's bodies, in `search.ts`, so the
 *   one place that turns HTML into text stays the one place. An adapter that returned snippets would
 *   be a second implementation of the safety rule.
 *
 * Who supplies it: whoever supplies storage. `Deps.search` is composed next to `store` and `bodies`
 * (`createMemoryAdapter()`-shaped bundles return it), so a host that swaps its store for a searchable
 * one brings the index from the same place, and a host that wires none gets the scan.
 */
export interface SearchIndexCandidate {
  readonly artifactId: string;
  readonly version: number;
}

export interface SearchIndex {
  /**
   * Candidate versions for `terms`, all of which must appear (case-insensitively) — the same
   * conjunction the default matcher uses. `limit` is the most candidates worth returning; a lower
   * number is a hint, not a promise the application relies on.
   *
   * Return `null` to say "I cannot answer this one" (index cold, unsupported query, no rows) and the
   * use case falls back to walking the store. Returning an empty array means "I answered, and there
   * is nothing" — the two are different, and only `null` triggers the scan.
   *
   * The adapter is not trusted: the use case re-reads every candidate body, enforces ownership, and
   * re-matches the text. Over-returning is safe; under-returning is a real (empty) answer, so an
   * adapter that is unsure should return `null` rather than a guess.
   */
  search(request: {
    readonly owner: string;
    readonly terms: readonly string[];
    readonly limit: number;
  }): Promise<readonly SearchIndexCandidate[] | null>;
}
