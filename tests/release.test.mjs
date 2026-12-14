import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateRelease, validatePlan, validatePublishEnvironment, REGISTRY, REPOSITORY, PACKAGE } from '../scripts/release-policy.mjs';
import { validateEnvironment } from '../scripts/check-release-environment.mjs';
import { verifyPublication } from '../scripts/publication-verification.mjs';

const published = { name: PACKAGE, version: '0.2.3-next.1', channel: 'next', integrity: 'sha512-approved' };
const beforeTags = { latest: '0.2.3-next.0', next: '0.2.3-next.0' };
const registryMetadata = () => ({ version: published.version, dist: {
  integrity: published.integrity, attestations: { url: `${REGISTRY}/-/attestations/test` },
} });
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status });
const registryFixture = (read, options = {}) => {
  let time = 0;
  const calls = [];
  return { calls, options: {
    now: () => time,
    sleep: async (ms) => { time += ms; },
    fetch: async (url, request) => {
      calls.push({ url, request });
      return read(url, time, calls.length);
    },
    ...options,
  } };
};

test('registry verification waits minutes for version, provenance and tag visibility without writes', async () => {
  const fixture = registryFixture((url, time) => {
    if (url.endsWith(published.version)) {
      if (time < 60_000) return jsonResponse({}, 404);
      const metadata = registryMetadata();
      if (time < 90_000) delete metadata.dist.attestations;
      return jsonResponse(metadata);
    }
    return jsonResponse({ 'dist-tags': time < 120_000 ? beforeTags : { ...beforeTags, next: published.version } });
  });
  const result = await verifyPublication(published, beforeTags, fixture.options);
  assert.equal(result.tags.next, published.version);
  assert.equal(result.tags.latest, beforeTags.latest);
  assert(fixture.calls.length > 6);
  assert(fixture.calls.every(({ request }) => !request.method && !request.body && request.cache === 'no-store'));
});

test('registry verification retries transient reads but fails closed on forbidden responses', async () => {
  const fixture = registryFixture((url, time, call) => {
    if (call === 1) throw new TypeError('fetch failed');
    if (call === 2) throw new DOMException('timeout', 'TimeoutError');
    if (call === 3) return jsonResponse({}, 429);
    if (call === 4) return jsonResponse({}, 503);
    return jsonResponse(url.endsWith(published.version) ? registryMetadata() : {
      'dist-tags': { ...beforeTags, next: published.version },
    });
  });
  await verifyPublication(published, beforeTags, fixture.options);
  const forbidden = registryFixture(() => jsonResponse({}, 403));
  await assert.rejects(verifyPublication(published, beforeTags, forbidden.options), /Unexpected registry status: 403/);
  assert.equal(forbidden.calls.length, 1);
});

test('a publish is not verified until the attestation document itself is readable', async () => {
  // Reproduces the 0.9.0 publish: the packument advertised the attestation URL
  // at once, but `npm audit signatures` got 404 from that URL eight seconds
  // later. Verification must wait for the document, not the pointer to it.
  const fixture = registryFixture((url, time) => {
    if (url.endsWith('/-/attestations/test')) return time < 120_000 ? jsonResponse({}, 404) : jsonResponse({ attestations: [] });
    return jsonResponse(url.endsWith(published.version) ? registryMetadata() : {
      'dist-tags': { ...beforeTags, next: published.version },
    });
  });
  const result = await verifyPublication(published, beforeTags, fixture.options);
  assert.equal(result.tags.next, published.version);
  const attestationReads = fixture.calls.filter(({ url }) => url.endsWith('/-/attestations/test'));
  assert(attestationReads.length >= 12, 'verification must keep reading until the document resolves');
  assert(attestationReads.every(({ request }) => !request.method && request.cache === 'no-store'));
});

test('registry verification rejects integrity, version and provenance host mismatches immediately', async () => {
  for (const [metadata, message] of [
    [{ ...registryMetadata(), version: 'other' }, /Unexpected registry version/],
    [{ ...registryMetadata(), dist: { ...registryMetadata().dist, integrity: 'sha512-tampered' } }, /integrity differs/],
    [{ ...registryMetadata(), dist: { ...registryMetadata().dist, attestations: { url: 'https://evil.example/proof' } } }, /Unexpected attestation host/],
  ]) {
    const fixture = registryFixture(() => jsonResponse(metadata));
    await assert.rejects(verifyPublication(published, beforeTags, fixture.options), message);
    assert.equal(fixture.calls.length, 1);
  }
});

test('a preview preserves any existing latest baseline but cannot introduce or move latest', async () => {
  for (const previous of [undefined, '0.2.2', '0.2.3-next.0']) {
    const before = previous ? { latest: previous } : {};
    const fixture = registryFixture((url) => jsonResponse(url.endsWith(published.version) ? registryMetadata() : {
      'dist-tags': { ...before, next: published.version },
    }));
    await verifyPublication(published, before, fixture.options);
    const changed = registryFixture((url) => jsonResponse(url.endsWith(published.version) ? registryMetadata() : {
      'dist-tags': { latest: published.version, next: published.version },
    }));
    await assert.rejects(verifyPublication(published, before, changed.options), /leave latest unchanged/);
  }
});

test('registry verification has a bounded deadline and never accepts absent provenance or stale tags', async () => {
  for (const pending of ['version', 'provenance', 'tags']) {
    const fixture = registryFixture((url) => {
      if (pending === 'version') return jsonResponse({}, 404);
      const metadata = registryMetadata();
      if (pending === 'provenance') delete metadata.dist.attestations;
      return jsonResponse(url.endsWith(published.version) ? metadata : { 'dist-tags': beforeTags });
    }, { timeoutMs: 25_000 });
    await assert.rejects(verifyPublication(published, beforeTags, fixture.options), /recover without republishing/);
    assert(fixture.calls.length <= 6);
  }
});

const sha = 'a'.repeat(40);
const stable = () => ({
  pkg: { name: PACKAGE, version: '0.2.0', publishConfig: { access: 'public', provenance: true, registry: REGISTRY } },
  config: { baseBranch: 'main' }, pending: [], channel: 'latest', sha, head: sha,
});
const preview = () => ({
  ...stable(), pkg: { ...stable().pkg, version: '0.2.0-next.1' }, config: { baseBranch: 'next' },
  channel: 'next', pre: { mode: 'pre', tag: 'next' },
});
const environment = () => ({
  can_admins_bypass: false,
  protection_rules: [{ type: 'required_reviewers', prevent_self_review: false,
    reviewers: [{ type: 'User', reviewer: { login: 'seanspeaks' } }] }],
  deployment_branch_policy: { custom_branch_policies: true },
});
const policies = () => ({ branch_policies: [{ type: 'branch', name: 'main' }, { type: 'branch', name: 'next' }] });

test('stable and next have distinct semver, prerelease-state and branch requirements', () => {
  assert.equal(validateRelease(stable()).channel, 'latest');
  assert.equal(validateRelease(preview()).channel, 'next');
  assert.throws(() => validateRelease({ ...preview(), channel: 'latest' }));
  assert.throws(() => validateRelease({ ...stable(), channel: 'next' }));
  assert.throws(() => validateRelease({ ...preview(), pre: { mode: 'exit', tag: 'next' } }));
  assert.throws(() => validateRelease({ ...preview(), pre: { mode: 'pre', tag: 'beta' } }));
});

test('refuse pending changes, wrong SHA, accidental package/registry or workspace releases', () => {
  for (const update of [
    { pending: ['feature.md'] }, { head: 'b'.repeat(40) }, { sha: 'main' },
    { pkg: { ...stable().pkg, name: 'artifactkit' } },
    { pkg: { ...stable().pkg, private: true } },
    { pkg: { ...stable().pkg, workspaces: ['packages/*'] } },
    { pkg: { ...stable().pkg, publishConfig: { ...stable().pkg.publishConfig, registry: 'https://example.com' } } },
    { pkg: { ...stable().pkg, publishConfig: { ...stable().pkg.publishConfig, provenance: false } } },
  ]) assert.throws(() => validateRelease({ ...stable(), ...update }));
});

test('reject unexpected packages, tags, versions and already-published plans', () => {
  const release = validateRelease(stable());
  const entry = { kind: 'publish', name: PACKAGE, version: '0.2.0', tag: 'latest', access: 'public' };
  const document = (entry) => ({ version: 1, plan: [[entry]] });
  validatePlan(document(entry), release);
  for (const update of [{ name: 'other' }, { version: '0.3.0' }, { tag: 'next' }, { kind: 'tag-only' }, { access: 'restricted' }]) {
    assert.throws(() => validatePlan(document({ ...entry, ...update }), release));
  }
  assert.throws(() => validatePlan({ version: 1, plan: [[entry, entry]] }, release));
  assert.throws(() => validatePlan({ version: 1, plan: [] }, release));
});

test('publishing requires the correct dispatch/OIDC identity and forbids token fallback', () => {
  const env = {
    GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: REPOSITORY, GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha, RELEASE_SHA: sha, RELEASE_CHANNEL: 'latest',
    GITHUB_WORKFLOW_REF: `${REPOSITORY}/.github/workflows/publish.yml@refs/heads/main`,
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.invalid', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test',
  };
  validatePublishEnvironment(env);
  for (const update of [{ GITHUB_REPOSITORY: 'fork/artifactkit' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_SHA: 'b'.repeat(40) }, { ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' }, { NPM_TOKEN: 'test' },
    { NODE_AUTH_TOKEN: 'test' }, { GITHUB_REF: 'refs/heads/next' }]) {
    assert.throws(() => validatePublishEnvironment({ ...env, ...update }));
  }
});

test('an auto-created unprotected environment, wrong reviewer or wildcard policy cannot release', () => {
  validateEnvironment(environment(), policies());
  assert.throws(() => validateEnvironment({}, policies()));
  assert.throws(() => validateEnvironment({ ...environment(), can_admins_bypass: true }, policies()));
  const wrongReviewer = environment();
  wrongReviewer.protection_rules[0].reviewers[0].reviewer.login = 'someone-else';
  assert.throws(() => validateEnvironment(wrongReviewer, policies()));
  const selfReview = environment();
  selfReview.protection_rules[0].prevent_self_review = true;
  assert.throws(() => validateEnvironment(selfReview, policies()));
  assert.throws(() => validateEnvironment(environment(), { branch_policies: [{ name: '*', type: 'branch' }] }));
  assert.throws(() => validateEnvironment(environment(), { branch_policies: [{ name: 'main', type: 'tag' }, { name: 'next', type: 'branch' }] }));
});

test('real Changesets supports two next releases, a stable fix merged in, and graduation', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'artifactkit-changesets-'));
  const cli = resolve('node_modules/@changesets/cli/bin.js');
  const json = (path) => JSON.parse(readFileSync(join(scratch, path), 'utf8'));
  const write = (path, value) => writeFileSync(join(scratch, path), JSON.stringify(value, null, 2) + '\n');
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: scratch, encoding: 'utf8', timeout: 30_000 });
  const changeset = (name, bump) => writeFileSync(join(scratch, '.changeset', `${name}.md`), `---\n"${PACKAGE}": ${bump}\n---\n\n${name}\n`);
  try {
    mkdirSync(join(scratch, '.changeset'));
    symlinkSync(resolve('node_modules'), join(scratch, 'node_modules'), 'dir');
    write('package.json', { ...stable().pkg, type: 'module' });
    write('.changeset/config.json', { changelog: false, commit: false, access: 'public', baseBranch: 'next' });
    run('pre', 'enter', 'next');
    changeset('new-feature', 'minor');
    run('version');
    assert.equal(json('package.json').version, '0.3.0-next.0');
    assert(existsSync(join(scratch, '.changeset/pre/new-feature.md')), 'Changesets 3 retains prerelease notes');
    changeset('preview-fix', 'patch');
    run('version');
    assert.equal(json('package.json').version, '0.3.0-next.1');
    // A stable 0.2.1 fix is merged into next. Keep the prerelease manifest version;
    // merge its source changes and changeset, then let Changesets do the versioning.
    changeset('stable-security-fix', 'patch');
    run('version');
    assert.equal(json('package.json').version, '0.3.0-next.2');
    run('pre', 'exit');
    write('.changeset/config.json', { ...json('.changeset/config.json'), baseBranch: 'main' });
    run('version');
    assert.equal(json('package.json').version, '0.3.0');
    assert(!existsSync(join(scratch, '.changeset/pre.json')));
    validateRelease({ pkg: json('package.json'), config: json('.changeset/config.json'),
      pending: [], channel: 'latest', sha, head: sha });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('the Changesets v2 job uses our version script and cannot publish or create tags', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^ +version-script: npm run release:version$/m);
  assert.match(workflow, /^ +create-github-releases: false$/m);
  assert.match(workflow, /^ +push-git-tags: false$/m);
  assert.doesNotMatch(workflow, /^ +(?:publish-script|publish|id-token):/m);
});
