import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpRecordingCassette, type RecordingMode } from '../src/recording-cassette.js';
import Server from '../src/server.js';

const local = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const nodeFixture = local('./fixtures/servers/outbound-node.js');
const bunFixture = local('./fixtures/servers/outbound-bun.js');
const hasBun = spawnSync('bun', ['--version']).status === 0;
const bunOnly = { skip: !hasBun && 'bun is not installed' };

// Node needs the TypeScript hook to load the preload's source; Bun does not.
process.env.NODE_OPTIONS = `--import ${local('./support/resolve-ts.mjs')}`;

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function setUp(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'spectest-server-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let count = 0;
  const upstream = http.createServer((_req, res) => res.end(`reply ${(count += 1)}`));
  process.env.OUTBOUND_UPSTREAM = await listen(upstream);
  t.after(() => close(upstream));

  const probe = http.createServer();
  const serverUrl = await listen(probe);
  await close(probe);
  process.env.OUTBOUND_PORT = new URL(serverUrl).port;

  /** Starts the command, makes the requests one after the other, and saves. */
  let unrecorded: string[] = [];
  const run = async (startCommand: string, mode: RecordingMode, requests: Array<Record<string, string>>, route = '/') => {
    const cassette = new HttpRecordingCassette({ file: path.join(dir, 'cassette.json'), mode });
    await cassette.load();
    const server = new Server();
    server.setConfig({
      startCommand,
      serverUrl,
      runningServer: 'fail',
      serverStartupTimeout: 10000,
      serverHealthCheckInterval: 50,
      recording: { enabled: true, preloadPath: local('../src/recording-preload.ts'), cassette },
    });
    const replies: string[] = [];
    try {
      await server.start();
      for (const headers of requests) {
        replies.push(await (await fetch(`${serverUrl}${route}`, { headers })).text());
      }
    } finally {
      await server.stop();
      unrecorded = server.getUnrecordedRequests();
    }
    await cassette.save();
    return replies;
  };
  return {
    run,
    unrecorded: () => unrecorded,
    stopUpstream: () => close(upstream),
    cassette: () => readFile(path.join(dir, 'cassette.json'), 'utf8'),
  };
}

async function recordsAndReplays(t: TestContext, startCommand: string, route = '/') {
  const { run, stopUpstream, cassette } = await setUp(t);
  const as = (caseId: string) => ({ 'x-spectest-case-id': caseId });

  process.env.OUTBOUND_KEY = 'key-while-recording';
  assert.deepEqual(await run(startCommand, 'record', [as('a'), as('a')], route), ['reply 1', 'reply 2']);
  const saved = await cassette();
  assert.doesNotMatch(saved, /key-while-recording/);
  assert.deepEqual(JSON.parse(saved).entries.map((entry: any) => entry.test?.caseId), ['a', 'a']);
  await stopUpstream();

  process.env.OUTBOUND_KEY = 'key-while-replaying';
  const off = { ...as('a'), 'x-spectest-recording-mode': 'off' };
  const [first, second, bypassed] = await run(startCommand, 'replay', [as('a'), as('a'), off], route);
  assert.deepEqual([first, second], ['reply 1', 'reply 2']);
  assert.doesNotMatch(bypassed, /reply/, 'a test with recording off goes to the (stopped) upstream');
}

test('a node:http server is recorded and replayed under Node', (t) => recordsAndReplays(t, `node ${nodeFixture}`));

test('calls through the node:http client are recorded and replayed under Node', async (t) => {
  const { run, stopUpstream, unrecorded } = await setUp(t);
  assert.deepEqual(await run(`node ${nodeFixture}`, 'record', [{}], '/http'), ['reply 1']);
  await stopUpstream();
  assert.deepEqual(await run(`node ${nodeFixture}`, 'replay', [{}], '/http'), ['reply 1']);
  assert.deepEqual(unrecorded(), []);
});

test('calls through the node:http client are reported under Bun, where they cannot be recorded', bunOnly, async (t) => {
  const { run, unrecorded } = await setUp(t);
  const off = { 'x-spectest-recording-mode': 'off' };
  await run(`bun ${nodeFixture}`, 'record', [off], '/http');
  assert.deepEqual(unrecorded(), []);
  await run(`bun ${nodeFixture}`, 'record', [{}], '/http');
  assert.deepEqual(unrecorded(), [`GET ${process.env.OUTBOUND_UPSTREAM}`]);
});

test('a node:http server is recorded and replayed under Bun', bunOnly, (t) => recordsAndReplays(t, `bun ${nodeFixture}`));

test('the fetch handler of a Bun.serve server is recorded and replayed', bunOnly, (t) => recordsAndReplays(t, `bun ${bunFixture}`));

test('the routes of a Bun.serve server are recorded and replayed', bunOnly, (t) =>
  recordsAndReplays(t, `bun run ${bunFixture}`, '/route'));

test('a server that never loads the preload fails the start', async (t) => {
  const { run } = await setUp(t);
  // `env -u` stands for any wrapper that hides the server from Spectest.
  const command = `env -u NODE_OPTIONS node ${nodeFixture}`;
  await assert.rejects(() => run(command, 'record', []), /never loaded Spectest's recording preload/);
});

test('a throttle preload is loaded under Bun', bunOnly, async (t) => {
  await setUp(t);
  const server = new Server();
  const serverUrl = `http://127.0.0.1:${process.env.OUTBOUND_PORT}`;
  server.setConfig({
    startCommand: `bun ${bunFixture}`,
    serverUrl,
    runningServer: 'fail',
    serverStartupTimeout: 10000,
    serverHealthCheckInterval: 50,
    throttle: { enabled: true, preloadPath: local('../src/throttle-preload.ts'), rules: [{ match: '127.0.0.1', rps: 5 }] },
  });
  try {
    await server.start();
    const startedAt = Date.now();
    await Promise.all(Array.from({ length: 12 }, async () => (await fetch(serverUrl)).text()));
    assert.ok(Date.now() - startedAt >= 900, `expected 12 requests at 5rps to be delayed, took ${Date.now() - startedAt}ms`);
  } finally {
    await server.stop();
  }
});
