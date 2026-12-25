import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSuites } from '../src/find-suites.js';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const cfg = { projectRoot, testDir: './test', filePattern: '\\.spectest\\.' } as any;
const names = async (suiteFile?: string) =>
  (await findSuites({ ...cfg, suiteFile })).map((file) => path.relative(projectRoot, file));

test('a named suite file runs alone, by its name or its path', async () => {
  assert.ok((await names()).length > 1);
  assert.deepEqual(await names('posts.spectest.yaml'), ['test/posts.spectest.yaml']);
  assert.deepEqual(await names('test/posts.spectest.yaml'), ['test/posts.spectest.yaml']);
});

test('a suite file that does not exist is an error, not a run of nothing or of everything', async () => {
  await assert.rejects(names('missing.spectest.js'), /No suite file "missing.spectest.js"/);
});
