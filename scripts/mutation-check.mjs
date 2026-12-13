#!/usr/bin/env node
/**
 * Mutation gate for version search.
 *
 * Two review rounds found tests that asserted nothing: they re-derived the implementation, or checked
 * a shape that could not change. A covering test is one that fails when the behaviour is deleted, and
 * the only way to know is to delete it. So this script holds a small, explicit table of deliberate
 * breaks, applies each to a temp copy of the tree, runs the search suite, and calls it KILLED when a
 * test fails and SURVIVED when nothing notices.
 *
 * It is not in `npm test`: it stages and runs the suite once per break, which is seconds, not
 * milliseconds. Run it when touching `src/application/search.ts`, or in a CI lane that has the time.
 *
 * A SURVIVED row is a missing test. A UNMATCHED row is a stale table: the source moved and the break
 * no longer applies, so the gate would otherwise pass by never breaking anything. Both fail the run.
 */
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const TEST_FILE = 'tests/search.test.ts';
const SOURCE = 'src/application/search.ts';

/**
 * `find` is matched literally against the file; every occurrence is replaced, so a break that must
 * hold in two branches of the same function can name one string. `what` is why the break matters.
 */
const MUTATIONS = [
  {
    name: 'version walk reads oldest first',
    find: 'sort((a, b) => b.version - a.version)',
    replace: 'sort((a, b) => a.version - b.version)',
    what: 'search promises newest version first within an artifact',
  },
  {
    name: 'walk reads only the newest version',
    find: 'newestFirst(each)',
    replace: 'newestFirst(each).slice(0, 1)',
    what: 'old versions are the whole point of searching them',
  },
  {
    name: 'match ceiling is off by one',
    find: 'if (matches.length >= limit) {',
    replace: 'if (matches.length > limit) {',
    what: 'a limit of 1 must return 1 match, not 2',
  },
  {
    name: 'the match ceiling does not report truncation',
    find: `      if (matches.length >= limit) {
        // There is another match; a bound, not the store, stopped the answer.
        truncated = true;
        break walk;`,
    replace: `      if (matches.length >= limit) {
        break walk;`,
    what: '`truncated` is the only signal that a bound ended the answer',
  },
  {
    name: 'the version bound does not report truncation',
    find: `      if (versions >= SEARCH_BOUNDS.maxVersions) {
        truncated = true;`,
    replace: `      if (versions >= SEARCH_BOUNDS.maxVersions) {`,
    what: '200 versions is a bound, and silently stopping is a lie',
  },
  {
    name: 'one artifact loses its ownership check',
    find: `    if (meta.owner !== input.owner) throw forbidden('That artifact belongs to someone else');`,
    replace: '',
    what: "another owner's id must be forbidden, not searched",
  },
  {
    name: 'the index answer is ignored',
    find: 'if (indexed !== null) return groupsFromIndex(deps, input.owner, indexed);',
    replace: 'if (false) return groupsFromIndex(deps, input.owner, indexed);',
    what: 'Deps.search must actually be used, not merely accepted',
  },
  {
    name: 'index candidates are read without ownership',
    find: 'if (meta === null || meta.owner !== owner) continue;',
    replace: 'if (meta === null) continue;',
    what: "an index cannot widen an answer to another owner's text",
  },
  {
    name: 'the limit is not clamped',
    find: 'return Math.min(limit, ceiling);',
    replace: 'return limit;',
    what: '51 across artifacts must clamp to 50, not return 51',
  },
  {
    name: 'the single-artifact ceiling is not raised',
    find: 'const ceiling = input.artifactId === undefined ? SEARCH_BOUNDS.maxMatches : SEARCH_BOUNDS.maxVersions;',
    replace: 'const ceiling = SEARCH_BOUNDS.maxMatches;',
    what: 'one artifact may return its whole corpus, up to 200 matches',
  },
  {
    name: 'snippets are not clamped',
    find: 'const max = SEARCH_BOUNDS.snippetChars;',
    replace: 'const max = SEARCH_BOUNDS.snippetChars * 10;',
    what: 'a snippet is bounded at 160 characters',
  },
  {
    name: 'the head special case is gone',
    find: "if (!tag.closing && tag.name === 'head') {",
    replace: "if (false && !tag.closing && tag.name === 'head') {",
    what: 'head contents are metadata; an unclosed head must not leak or swallow the page',
  },
  {
    name: 'history claims the latest version always matched',
    find: 'presentInLatest: versions.includes(latest),',
    replace: 'presentInLatest: true,',
    what: 'presentInLatest is the field the caller acts on',
  },
  {
    name: 'history summarises only the newest match',
    find: 'const versions = [...new Set(matches.map((match) => match.version))].sort((a, b) => a - b);',
    replace: 'const versions = [matches[0]!.version];',
    what: 'every matching version belongs in the summary, ascending',
  },
];

/** @returns {{ status: number, failed: number, output: string }} */
function runSuite(cwd) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', TEST_FILE], {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const failed = Number(/# fail (\d+)/.exec(output)?.[1] ?? Number.NaN);
  return { status: result.status ?? 1, failed, output };
}

async function stage() {
  const dir = await mkdtemp(join(tmpdir(), 'artifactkit-mutation-'));
  for (const entry of ['src', 'tests']) {
    await cp(join(root, entry), join(dir, entry), { recursive: true });
  }
  for (const entry of ['package.json', 'tsconfig.json']) {
    await cp(join(root, entry), join(dir, entry));
  }
  // Dependencies are the repo's; the staged tree is only source.
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'));
  return dir;
}

async function main() {
  const dir = await stage();
  const rows = [];
  let unmatched = 0;
  let survived = 0;

  try {
    const baseline = runSuite(dir);
    if (baseline.status !== 0) {
      console.error('The search suite is already red; a mutation gate would tell you nothing.\n');
      console.error(baseline.output);
      process.exitCode = 1;
      return;
    }

    for (const mutation of MUTATIONS) {
      const path = join(dir, SOURCE);
      const original = await readFile(path, 'utf8');
      if (!original.includes(mutation.find)) {
        unmatched += 1;
        rows.push({ verdict: 'UNMATCHED', name: mutation.name, detail: 'the find text is not in the source', what: mutation.what });
        continue;
      }
      await writeFile(path, original.replaceAll(mutation.find, mutation.replace));
      const result = runSuite(dir);
      await writeFile(path, original);

      if (result.status === 0) {
        survived += 1;
        rows.push({ verdict: 'SURVIVED', name: mutation.name, detail: 'no test noticed', what: mutation.what });
        continue;
      }
      if (!Number.isFinite(result.failed)) {
        // A crash is not a kill: the suite must fail, not fail to start.
        survived += 1;
        rows.push({
          verdict: 'SURVIVED',
          name: mutation.name,
          detail: 'the suite did not report a failing test (compile error or crash)',
          what: mutation.what,
        });
        continue;
      }
      rows.push({ verdict: 'KILLED', name: mutation.name, detail: `${result.failed} test${result.failed === 1 ? '' : 's'} failed`, what: mutation.what });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const width = Math.max(...rows.map((row) => row.name.length));
  console.log(`Mutation gate — ${rows.length} deliberate breaks against ${TEST_FILE}\n`);
  for (const row of rows) {
    console.log(`  ${row.verdict.padEnd(10)}${row.name.padEnd(width + 2)}${row.detail}`);
    if (row.verdict !== 'KILLED') console.log(`  ${' '.repeat(10)}${' '.repeat(width + 2)}why it matters: ${row.what}`);
  }

  const killed = rows.filter((row) => row.verdict === 'KILLED').length;
  console.log(`\n${killed}/${rows.length} killed, ${survived} survived, ${unmatched} unmatched`);
  if (survived > 0 || unmatched > 0) {
    console.error(
      survived > 0
        ? '\nSURVIVED means the suite does not check that behaviour: add the test before landing the change.'
        : '\nUNMATCHED means the table no longer matches the source: update the find text, do not delete the row.',
    );
    process.exitCode = 1;
  }
}

await main();
