import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const local = (file: string) => fileURLToPath(new URL(file, import.meta.url));

async function exitCodeOf(t: TestContext, steps: object[]): Promise<number> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'spectest-exit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'steps.spectest.json'), JSON.stringify({ name: 'steps', tests: steps }));
  const server = http.createServer((_req, res) => res.end('{}'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const args = ['--import', local('./support/resolve-ts.mjs'), local('../src/cli.ts')];
  const run = spawn(process.execPath, [...args, `--dir=${dir}`, '--test-dir=.', `--base-url=${baseUrl}`]);
  let output = '';
  run.stdout.on('data', (chunk) => (output += chunk));
  run.stderr.on('data', (chunk) => (output += chunk));
  const [code] = await once(run, 'close');
  assert.match(output, /Tests completed/, output);
  return code;
}

const step = (operationId: string, rest = {}) => ({ name: operationId, operationId, endpoint: '/', ...rest });

test('a run passes when every step passed or was skipped on purpose, and what depends on it', async (t) => {
  const skipped = [step('c', { skip: true }), step('d', { dependsOn: ['c'] }), step('e', { dependsOn: ['d'] })];
  assert.equal(await exitCodeOf(t, [step('a'), step('b', { dependsOn: ['a'] }), ...skipped]), 0);
});

test('a run fails when a step could not run, though none failed', async (t) => {
  assert.equal(await exitCodeOf(t, [step('a'), step('b', { dependsOn: ['missing'] })]), 1);
});
