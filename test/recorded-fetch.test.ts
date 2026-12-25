import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordedFetch, useHttpRecordings } from '../src/recordings.js';

/** Counts its requests, and echoes their bodies. */
async function startUpstream(t: TestContext) {
  let count = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    count += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ count, body, key: req.headers.authorization }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  t.after(close);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, close, count: () => count };
}

async function tempFile(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'spectest-fetch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'cassette.json');
}

test('recordedFetch records in order, replays with the upstream off, and keeps meta', async (t) => {
  const upstream = await startUpstream(t);
  const file = await tempFile(t);
  const globalFetch = globalThis.fetch;
  const options = (key: string) => ({ file, recordingRedact: { values: { KEY: key } } });
  const init = (key: string) => ({ method: 'POST', headers: { authorization: key }, body: JSON.stringify({ key }) });

  const recorder = await recordedFetch({ ...options('live-key-1'), mode: 'record', meta: { startedAt: 1000, seed: 7 } });
  const live = await recorder.fetch(upstream.url, init('live-key-1'));
  assert.equal((await live.json()).key, 'live-key-1', 'the caller gets the real response while recording');
  await recorder.fetch(upstream.url, init('live-key-1'));
  await recorder.save();
  assert.equal(globalThis.fetch, globalFetch);
  assert.doesNotMatch(await readFile(file, 'utf8'), /live-key-1/);
  await upstream.close();

  const player = await recordedFetch({ ...options('test-key-2'), mode: 'replay', meta: { startedAt: 2000, seed: 8 } });
  assert.deepEqual(player.meta, { startedAt: 1000, seed: 7 });
  const replies = [await player.fetch(upstream.url, init('test-key-2')), await player.fetch(new Request(upstream.url, init('test-key-2')))];
  assert.equal(replies[0].url, upstream.url);
  assert.deepEqual(await Promise.all(replies.map(async (reply) => (await reply.json()).count)), [1, 2]);
  await assert.rejects(() => player.fetch(`${upstream.url}other`), /No HTTP recording matched GET/);
  await assert.rejects(() => player.fetch(upstream.url, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('recordedFetch passes the caller\'s own arguments to the given fetch, streamed bodies included', async (t) => {
  const upstream = await startUpstream(t);
  const calls: unknown[] = [];
  const recorder = await recordedFetch({
    file: await tempFile(t),
    mode: 'record',
    fetch: (input, init) => {
      calls.push(input);
      return fetch(input, init);
    },
  });
  await recorder.fetch(upstream.url);
  const reply = await recorder.fetch(upstream.url, { method: 'POST', body: new Blob(['streamed']).stream(), duplex: 'half' } as RequestInit);
  assert.deepEqual(calls, [upstream.url, upstream.url]);
  assert.equal((await reply.json()).body, 'streamed');
});

test('recordedFetch in mode "off" only passes requests on', async (t) => {
  const upstream = await startUpstream(t);
  const file = await tempFile(t);
  const plain = await recordedFetch({ file, mode: 'off', meta: { seed: 1 } });
  assert.equal((await plain.fetch(upstream.url)).status, 200);
  await plain.save();
  assert.deepEqual(plain.meta, { seed: 1 });
  assert.equal(existsSync(file), false);
});

test('useHttpRecordings takes the same options', async (t) => {
  const upstream = await startUpstream(t);
  const file = await tempFile(t);
  const get = async (trace: string) =>
    (await (await fetch(upstream.url, { headers: { authorization: `key-${trace}`, 'x-trace': trace } })).json()).count;
  const options = { file, recordingRedact: { fields: ['key'] }, recordingIgnoreHeaders: ['x-trace'], recordingExhaustedBehavior: 'fail' } as const;

  const recorder = await useHttpRecordings({ ...options, mode: 'record' });
  await get('1');
  await get('2');
  await recorder.dispose();
  assert.doesNotMatch(await readFile(file, 'utf8'), /key-1/);

  const player = await useHttpRecordings({ ...options, mode: 'replay' });
  try {
    assert.deepEqual([await get('3'), await get('4')], [1, 2]);
    await assert.rejects(() => get('5'));
    assert.equal(upstream.count(), 2);
  } finally {
    await player.dispose();
  }
});

const hasBun = spawnSync('bun', ['--version']).status === 0;

test('recordedFetch works in Bun', { skip: !hasBun && 'bun is not installed' }, async (t) => {
  const file = await tempFile(t);
  const recordings = fileURLToPath(new URL('../src/recordings.ts', import.meta.url));
  const script = `
    import { recordedFetch } from ${JSON.stringify(recordings)};
    let n = 0;
    const server = Bun.serve({ port: 0, fetch: () => Response.json({ n: ++n }) });
    const url = server.url.href;
    const run = async (mode) => {
      const r = await recordedFetch({ file: ${JSON.stringify(file)}, mode, meta: { mode } });
      const out = [];
      for (let i = 0; i < 2; i += 1) out.push((await (await r.fetch(url, { method: 'POST', body: 'x' })).json()).n);
      await r.save();
      return [out, r.meta.mode];
    };
    const recorded = await run('record');
    server.stop(true);
    console.log(JSON.stringify([recorded, await run('replay')]));
  `;
  const output = execFileSync('bun', ['-e', script], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), [[[1, 2], 'record'], [[1, 2], 'record']]);
});
