/**
 * The default `SearchIndex`: it has no index, and says so.
 *
 * Returning `null` means "I cannot answer this one", so `searchVersions` walks the store's bodies —
 * the behaviour every deployment had before the port existed. Composing this is how a host states
 * the intent explicitly (and how a host that switches index back to "none" does it), but composing
 * nothing is the same thing: `Deps.search` is optional and absent means the scan.
 *
 * It is deliberately not a wrapper around `searchVersions`: a search adapter that called back into
 * the use case would recurse, and one that answered with matches would be a second implementation of
 * matching and snippet rendering. An adapter that can really narrow the corpus belongs next to the
 * store that can answer it — see `docs/` for what a Postgres full-text one looks like.
 */
import type { SearchIndex } from '../../ports/index.ts';

export function createScanSearchIndex(): SearchIndex {
  return {
    search: async () => null,
  };
}
