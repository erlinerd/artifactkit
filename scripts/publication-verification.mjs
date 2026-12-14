import assert from 'node:assert/strict';
import { REGISTRY } from './release-policy.mjs';

// npm can accept a publish before its version, provenance and tags become readable.
// Only reads are retried; an accepted publication must never be replayed.
export async function verifyPublication(release, before, {
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  timeoutMs = 10 * 60_000,
  intervalMs = 10_000,
  onRetry = () => {},
} = {}) {
  const deadline = now() + timeoutMs;
  const packageUrl = `${REGISTRY}/${release.name.replace('/', '%2f')}`;
  const read = async (url) => {
    let response;
    try {
      response = await fetch(url, {
        cache: 'no-store',
        headers: { 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(Math.max(1, Math.min(15_000, deadline - now()))),
      });
    } catch (error) {
      if (error instanceof TypeError || ['TimeoutError', 'AbortError'].includes(error.name)) return;
      throw error;
    }
    if ([404, 429, 500, 502, 503, 504].includes(response.status)) return;
    assert(response.ok, `Unexpected registry status: ${response.status}`);
    return response.json();
  };
  while (now() < deadline) {
    const metadata = await read(`${packageUrl}/${release.version}`);
    if (metadata) {
      assert.equal(metadata.version, release.version, 'Unexpected registry version');
      assert.equal(metadata.dist?.integrity, release.integrity, 'Registry integrity differs from the approved tarball');
      if (metadata.dist?.attestations?.url) {
        const attestations = new URL(metadata.dist.attestations.url);
        assert.equal(attestations.origin, REGISTRY, 'Unexpected attestation host');
        const document = await read(packageUrl);
        if (document) {
          const tags = document['dist-tags'] ?? {};
          if (release.channel === 'next') {
            // npm assigns latest on first publication even with --tag=next and
            // rejects deleting it. Preserve that baseline until stable graduation.
            assert.equal(tags.latest ?? null, before.latest ?? null, 'A next release must leave latest unchanged');
          }
          if (tags[release.channel] === release.version) {
            // Tags can settle before the attestation document behind the URL is
            // readable -- that is what `npm audit signatures` fetches, and a 404
            // there failed a publish whose package was fine. Read the document
            // itself before reporting success; only reads are retried.
            if (await read(attestations.href)) return { attestations: attestations.href, tags };
          }
        }
      }
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    onRetry('Waiting for npm version, provenance and channel visibility; retrying reads only.');
    await sleep(Math.min(intervalMs, remaining));
  }
  throw new Error('npm verification timed out waiting for version, provenance or channel visibility. Publication may already have succeeded; inspect the registry and recover without republishing.');
}
