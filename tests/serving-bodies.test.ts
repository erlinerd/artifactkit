/**
 * Serving is a projection, not an aggregate: a page costs the metadata plus the body it renders.
 *
 * These tests count `BodyStore.get` calls, because that is the cost an adopter sees. A twenty-version
 * artifact used to cost twenty body reads per view — a downstream host patched our `dist/` to stop
 * that. The count here is the contract: one read for the version served, none for a version that does
 * not exist.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BodyStore } from '../src/ports/index.ts';
import { mintViewToken, publishArtifact, serveArtifact, shareArtifact, updateArtifact, type Deps } from '../src/application/artifacts.ts';
import { PAGE, memoryHarness } from './helpers.ts';

const options = { frameAncestors: [], nowSeconds: 0, viewTokenTtl: 0 };
const VERSIONS = 20;

/** A BodyStore that records every `get` key, so the test can count what a serve actually reads. */
function countingBodies(inner: BodyStore): { bodies: BodyStore; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    bodies: {
      put: (key, html) => inner.put(key, html),
      removeArtifact: (id) => inner.removeArtifact(id),
      get: async (key) => {
        reads.push(key);
        return inner.get(key);
      },
    },
  };
}

/** Publish, then version up to `versions`, so the history is as deep as a real page's. */
async function deepArtifact(deps: Deps): Promise<{ id: string; pages: string[] }> {
  const pages = [PAGE];
  const { meta } = await publishArtifact(deps, { title: 'Roadmap', html: PAGE, owner: 'sean' });
  let version = meta.version;
  for (let next = 2; next <= VERSIONS; next += 1) {
    const html = PAGE.replace('<h1>Hello</h1>', `<h1>Version ${next}</h1>`);
    const updated = await updateArtifact(deps, { id: meta.id, by: 'sean', expectedVersion: version, html });
    version = updated.version;
    pages.push(html);
  }
  assert.equal(version, VERSIONS);
  return { id: meta.id, pages };
}

test('serving a 20-version artifact reads exactly one body: the version it renders', async () => {
  const base = await memoryHarness();
  const { bodies, reads } = countingBodies(base.deps.bodies);
  const deps = { ...base.deps, bodies };
  const { id, pages } = await deepArtifact(deps);
  const { token } = await shareArtifact(deps, { id, by: 'sean' });
  const view = await mintViewToken(deps, { id, exp: 9999999999 });

  reads.length = 0;
  const served = await serveArtifact(deps, { kind: 'view', id, token: view }, options);
  assert.equal(served.html, pages.at(-1), 'the current version is what a plain serve renders');
  assert.deepEqual(reads, [`${id}/${VERSIONS}`], 'one read, for the served version only');

  // The share route is the same projection: it, too, must not rebuild the version history.
  reads.length = 0;
  const shared = await serveArtifact(deps, { kind: 'share', token }, { ...options });
  assert.equal(shared.html, pages.at(-1));
  assert.deepEqual(reads, [`${id}/${VERSIONS}`]);
});

test('a named ?v= reads only that version', async () => {
  const base = await memoryHarness();
  const { bodies, reads } = countingBodies(base.deps.bodies);
  const deps = { ...base.deps, bodies };
  const { id, pages } = await deepArtifact(deps);
  const view = await mintViewToken(deps, { id, exp: 9999999999 });

  reads.length = 0;
  const served = await serveArtifact(deps, { kind: 'view', id, token: view, version: 7 }, options);
  assert.equal(served.html, pages[6]);
  assert.deepEqual(reads, [`${id}/7`], 'only version 7 is read, not 20 bodies for one page');
});

test('an unknown ?v= is a 404 and reads no body at all', async () => {
  const base = await memoryHarness();
  const { bodies, reads } = countingBodies(base.deps.bodies);
  const deps = { ...base.deps, bodies };
  const { id } = await deepArtifact(deps);
  const view = await mintViewToken(deps, { id, exp: 9999999999 });

  reads.length = 0;
  await assert.rejects(
    () => serveArtifact(deps, { kind: 'view', id, token: view, version: 999 }, options),
    (error: { code?: string }) => error.code === 'not_found',
  );
  assert.deepEqual(reads, [], 'the version list refuses it before any body is fetched');
});

test('a missing body is still a 404 with the same reason, after exactly one read', async () => {
  const base = await memoryHarness();
  const { bodies, reads } = countingBodies(base.deps.bodies);
  const deps = { ...base.deps, bodies };
  const { id } = await deepArtifact(deps);
  const view = await mintViewToken(deps, { id, exp: 9999999999 });

  const lossy: BodyStore = {
    put: (key, html) => bodies.put(key, html),
    removeArtifact: (artifactId) => bodies.removeArtifact(artifactId),
    // Record the read the serve makes, then report the body as gone.
    get: async (key) => (key === `${id}/3` ? (reads.push(key), null) : bodies.get(key)),
  };
  reads.length = 0;
  await assert.rejects(
    () => serveArtifact({ ...deps, bodies: lossy }, { kind: 'view', id, token: view, version: 3 }, options),
    (error: { code?: string; message?: string }) =>
      error.code === 'not_found' && error.message === 'Artifact body is missing',
  );
  assert.deepEqual(reads, [`${id}/3`]);
});
