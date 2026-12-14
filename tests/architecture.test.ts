/**
 * The dependency rule, enforced. A hexagonal architecture that is only documented rots in a week;
 * this test is the thing that keeps `domain/` free of I/O and `application/` free of adapters.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

const SRC = new URL('../src/', import.meta.url).pathname;

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function importsOf(source: string): { specifier: string; line: number }[] {
  const out: { specifier: string; line: number }[] = [];
  source.split('\n').forEach((line, i) => {
    const match = /^\s*(?:import|export)\b[^'"]*from\s*['"]([^'"]+)['"]/.exec(line);
    if (match?.[1]) out.push({ specifier: match[1], line: i + 1 });
  });
  return out;
}

const inside = (child: string, parent: string) => !relative(parent, child).startsWith('..');

test('domain/ imports nothing outside domain/', async () => {
  const domainRoot = join(SRC, 'domain');
  const violations: string[] = [];
  for (const file of await filesUnder(domainRoot)) {
    for (const { specifier, line } of importsOf(await readFile(file, 'utf8'))) {
      if (!specifier.startsWith('.')) {
        violations.push(`${relative(SRC, file)}:${line} imports the outside world (${specifier})`);
        continue;
      }
      const target = resolve(dirname(file), specifier);
      if (!inside(target, domainRoot)) {
        violations.push(`${relative(SRC, file)}:${line} reaches out of domain/ (${specifier})`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('application/ does not import adapters or the http layer', async () => {
  const appRoot = join(SRC, 'application');
  const violations: string[] = [];
  for (const file of await filesUnder(appRoot)) {
    for (const { specifier, line } of importsOf(await readFile(file, 'utf8'))) {
      if (/^\.\.?\/(adapters|http)\//.test(specifier) || specifier.startsWith('.' + './adapters')) {
        violations.push(`${relative(SRC, file)}:${line} imports ${specifier}`);
      }
      if (!specifier.startsWith('.')) {
        violations.push(`${relative(SRC, file)}:${line} imports the outside world (${specifier})`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('the domain never reaches for node:crypto, fetch, process or Date.now directly', async () => {
  const domainRoot = join(SRC, 'domain');
  // Usage, not mention: the page contract legitimately *names* fetch() in the message it returns.
  const forbidden =
    /\bfetch\s*\(|new\s+(XMLHttpRequest|WebSocket|EventSource)\b|process\.env|Date\.now\(|from\s+['"]node:|localStorage/;
  const violations: string[] = [];
  for (const file of await filesUnder(domainRoot)) {
    const source = await readFile(file, 'utf8');
    // strip block comments so the rule is about code, not prose
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '');
    const hit = forbidden.exec(code);
    if (hit) violations.push(`${relative(SRC, file)} uses ${hit[1]}`);
  }
  assert.deepEqual(violations, []);
});

test('each runtime port lives in its own file under ports/ and is re-exported from the index', async () => {
  // So parallel work on assets, files, room and the rest merges without touching a shared file.
  const index = await readFile(join(SRC, 'ports', 'index.ts'), 'utf8');
  for (const port of ['grant-store', 'principal-directory', 'doc-store', 'embed-grant-store', 'upload-ticket', 'asset-store', 'file-source', 'room-hub', 'sampler', 'tool-gateway', 'message-sender', 'verification-store', 'access-request-store']) {
    assert.match(index, new RegExp(`export \\* from '\\./${port}\\.ts'`), `${port} must be re-exported`);
    assert.ok((await readFile(join(SRC, 'ports', `${port}.ts`), 'utf8')).includes('export interface'), `${port} declares its own interface`);
  }
});

test('capability modules never import adapters or the http layer', async () => {
  const violations: string[] = [];
  for (const file of await filesUnder(join(SRC, 'application', 'capabilities'))) {
    for (const { specifier, line } of importsOf(await readFile(file, 'utf8'))) {
      if (/\/(adapters|http|browser|mcp)\//.test(specifier)) violations.push(`${relative(SRC, file)}:${line} imports ${specifier}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('the browser side imports the domain but never the application or adapters', async () => {
  const violations: string[] = [];
  for (const file of await filesUnder(join(SRC, 'browser'))) {
    for (const { specifier, line } of importsOf(await readFile(file, 'utf8'))) {
      // Types only for the comment viewer's existing use of application view types.
      if (/\/(adapters|http|mcp)\//.test(specifier) || (/\/application\//.test(specifier) && !file.includes('comment-'))) {
        violations.push(`${relative(SRC, file)}:${line} imports ${specifier}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
