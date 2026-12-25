import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  HttpRecordingCassette,
  type RecordingContext,
  type RecordingOptions,
  type SerializedHttpRequest,
} from '../src/recording-cassette.js';

const base64 = (body: string | Buffer) => Buffer.from(body as string).toString('base64');
const text = (body?: string | null) => Buffer.from(body || '', 'base64').toString('utf8');

async function tempFile(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'spectest-cassette-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'nested', 'cassette.json');
}

function request(overrides: Partial<SerializedHttpRequest> = {}): SerializedHttpRequest {
  return { method: 'GET', url: 'https://api.test/x', headers: [], ...overrides };
}

function response(body: string | Buffer, headers: Array<[string, string]> = [], status = 200) {
  return { status, statusText: 'OK', headers, body: base64(body) };
}

async function open(file: string, mode: 'record' | 'replay', options: Partial<RecordingOptions> = {}) {
  const cassette = new HttpRecordingCassette({ file, mode, ...options });
  await cassette.load();
  return cassette;
}

async function record(
  file: string,
  exchanges: Array<[SerializedHttpRequest, ReturnType<typeof response>]>,
  options: Partial<RecordingOptions> = {}
) {
  const cassette = await open(file, 'record', options);
  for (const [req, res] of exchanges) {
    assert.equal(cassette.decide(req).action, 'record');
    cassette.record(req, res);
  }
  await cassette.save();
  return JSON.parse(await readFile(file, 'utf8'));
}

test('no secret reaches the file, and replay works with another key', async (t) => {
  const file = await tempFile(t);
  const keyed = (key: string) => ({
    options: { recordingRedact: { query: ['sig'], fields: ['secret'], values: { API_KEY: key } } },
    request: request({
      method: 'POST',
      url: `https://api.test/${key}/x?sig=${key}-1&a=1`,
      headers: [
        ['authorization', `Bearer ${key}`],
        ['x-custom', `k ${key}`],
        ['content-type', 'application/json'],
      ] as Array<[string, string]>,
      body: base64(JSON.stringify({ key, deep: [{ secret: `${key}-2` }] })),
    }),
  });
  const first = keyed('first-key-111');
  await record(file, [
    [first.request, response(`{"echo":"first-key-111","secret":"zzz"}`, [['set-cookie', 'a=first-key-111; Path=/']])],
  ], first.options);
  assert.doesNotMatch(await readFile(file, 'utf8'), /first-key|zzz|Zmlyc3Q/);

  const second = keyed('second-key-2222');
  const decision = (await open(file, 'replay', second.options)).decide(second.request);
  assert.equal(decision.action, 'replay');
  assert.equal(text(decision.response!.body), '{"echo":"REDACTED_API_KEY","secret":"REDACTED"}');
});

test('compressed bodies are decoded, so that secrets inside them are found', async (t) => {
  const file = await tempFile(t);
  const options = { recordingRedact: { values: ['hidden-value'] } };
  for (const [encoding, encode] of [['gzip', zlib.gzipSync], ['br', zlib.brotliCompressSync], ['deflate', zlib.deflateSync]] as const) {
    const saved = await record(
      file,
      [[request(), response(encode(Buffer.from('{"a":"hidden-value"}')), [['content-encoding', encoding]])]],
      options
    );
    assert.deepEqual(saved.entries[0].response.body, { json: { a: 'REDACTED' } }, encoding);
  }
});

test('secrets in binary bodies are replaced and the other bytes are kept', async (t) => {
  const file = await tempFile(t);
  const bytes = (secret: string) => Buffer.concat([Buffer.from([0, 255, 254]), Buffer.from(secret), Buffer.from([0, 200])]);
  const saved = await record(file, [[request(), response(bytes('hidden-value'))]], {
    recordingRedact: { values: ['hidden-value'] },
  });
  assert.deepEqual(Buffer.from(saved.entries[0].response.body.base64, 'base64'), bytes('REDACTED'));
});

test('JSON and text are stored as such, and binary as base64', async (t) => {
  const file = await tempFile(t);
  const bodies: Array<[string | Buffer, unknown]> = [
    ['{"a":[1,"é"]}', { json: { a: [1, 'é'] } }],
    ['{ "id": 12345678901234567890 }', { text: '{ "id": 12345678901234567890 }' }],
    ['{"price":1.0}', { text: '{"price":1.0}' }],
    ['plain é', { text: 'plain é' }],
    ['[not json', { text: '[not json' }],
    [Buffer.from([1, 0, 255]), { base64: 'AQD/' }],
    ['', undefined],
  ];
  const requestFor = (i: number) => request({ url: `https://api.test/${i}` });
  const saved = await record(file, bodies.map(([body], i) => [requestFor(i), response(body)]));
  assert.equal(saved.schemaVersion, 2);
  assert.deepEqual(saved.entries.map((entry: any) => entry.response.body), bodies.map(([, stored]) => stored));

  const replay = await open(file, 'replay');
  bodies.forEach(([body], i) => {
    assert.equal(replay.decide(requestFor(i)).response!.body, base64(body));
  });
});

test('a version 1 cassette still replays, and re-recording upgrades it', async (t) => {
  const file = await tempFile(t);
  await record(file, []);
  const body = (content: string) => ({ contentType: 'application/json', byteLength: 1, sha256: 'x', base64: base64(content) });
  await writeFile(file, JSON.stringify({
    schemaVersion: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    entries: ['one', 'two'].map((name) => ({
      id: `rec_${name}`,
      matchKey: 'computed by 3.1.0',
      request: { method: 'POST', url: `https://api.test/${name}`, headers: [['authorization', 'Bearer old-key']], body: body('{"b":1,"a":2}') },
      response: { status: 201, statusText: 'Created', headers: [], body: body(`{"name":"${name}"}`) },
      timings: { recordedAt: '2026-01-01T00:00:00.000Z' },
      test: {},
    })),
  }));
  const live = (name: string) => request({ method: 'POST', url: `https://api.test/${name}`, headers: [['authorization', 'Bearer new-key']], body: base64('{"b":1,"a":2}') });

  const replay = await open(file, 'replay');
  const { response: replayed } = replay.decide(live('two'));
  assert.equal(replayed!.status, 201);
  assert.equal(text(replayed!.body), '{"name":"two"}');

  const saved = await record(file, [[live('one'), response('new')]]);
  assert.equal(saved.createdAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(saved.entries.map((entry: any) => entry.response.body), [{ json: { name: 'two' } }, { text: 'new' }]);
  assert.doesNotMatch(JSON.stringify(saved), /old-key/);
});

test('a cassette from a newer version is refused', async (t) => {
  const file = await tempFile(t);
  await record(file, []);
  await writeFile(file, '{"schemaVersion":3,"entries":[]}');
  await assert.rejects(() => open(file, 'replay'), /schema version 3/);
});

test('other headers take part in matching unless they are ignored', async (t) => {
  const file = await tempFile(t);
  const traced = (id: string) => request({ headers: [['X-Trace', id], ['accept', 'a/b']] });
  await record(file, [[traced('1'), response('ok')]]);

  assert.equal((await open(file, 'replay')).decide(traced('2')).action, 'fail');
  assert.equal((await open(file, 'replay', { recordingIgnoreHeaders: ['x-TRACE'] })).decide(traced('2')).action, 'replay');
  const other = request({ headers: [['accept', 'c/d']] });
  assert.equal((await open(file, 'replay', { recordingIgnoreHeaders: ['x-trace'] })).decide(other).action, 'fail');
  assert.equal((await open(file, 'replay', { recordingIgnoreHeaders: ['*'] })).decide(other).action, 'replay');
});

test('recordingMatch drops volatile parts, by changing the request or by returning another', async (t) => {
  const file = await tempFile(t);
  const pay = (reference: string, amount: number) =>
    request({ method: 'POST', url: `https://api.test/pay?at=${reference}`, body: base64(JSON.stringify({ amount, meta: { reference } })) });
  const saved = await record(file, [[pay('r1', 5), response('ok')]]);
  assert.equal(saved.entries[0].request.body.json.meta.reference, 'r1');

  const inPlace: RecordingOptions['recordingMatch'] = (req) => {
    req.url = req.url.split('?')[0];
    delete req.body.meta.reference;
  };
  const returned: RecordingOptions['recordingMatch'] = (req) => ({ ...req, url: '', body: { amount: req.body.amount } });
  for (const recordingMatch of [inPlace, returned]) {
    const replay = await open(file, 'replay', { recordingMatch });
    assert.equal(replay.decide(pay('r2', 5)).action, 'replay');
    assert.equal(replay.decide(pay('r2', 6)).action, 'fail');
  }
});

test('repeated requests replay in the order they were made, then repeat the last or fail', async (t) => {
  const file = await tempFile(t);
  const recorder = await open(file, 'record');
  const [first, second] = [request({ id: 'a' }), request({ id: 'b' })];
  recorder.decide(first);
  recorder.decide(second);
  recorder.record(second, response('2'));
  recorder.record(first, response('1'));
  await recorder.save();

  const last = await open(file, 'replay');
  assert.deepEqual([1, 2, 3].map(() => text(last.decide(request()).response?.body)), ['1', '2', '2']);

  const strict = await open(file, 'replay', { recordingExhaustedBehavior: 'fail' });
  assert.deepEqual([1, 2].map(() => text(strict.decide(request()).response?.body)), ['1', '2']);
  const exhausted = strict.decide(request());
  assert.equal(exhausted.action, 'fail');
  assert.match(exhausted.error!, /used up: 2 recorded, request 3 made/);
});

test('each test case replays its own sequence, and falls back to what other cases recorded', async (t) => {
  const file = await tempFile(t);
  const from = (caseId: string) => request({ context: { caseId } as RecordingContext });
  await record(file, [[from('a'), response('a1')], [from('b'), response('b1')], [from('a'), response('a2')]]);

  const replay = await open(file, 'replay');
  const next = (caseId: string) => text(replay.decide(from(caseId)).response?.body);
  assert.deepEqual([next('b'), next('a'), next('a'), next('c'), next('c')], ['b1', 'a1', 'a2', 'a1', 'b1']);
});

test('re-recording replaces the entries of the requests made, and keeps the others', async (t) => {
  const file = await tempFile(t);
  const other = request({ url: 'https://api.test/other' });
  await record(file, [[request(), response('1')], [request(), response('2')], [other, response('other')]]);
  const saved = await record(file, [[request(), response('3')]]);
  assert.deepEqual(saved.entries.map((entry: any) => entry.response.body.text), ['other', '3']);
});

test('missingRecordingBehavior "record" records every repetition of a missing request', async (t) => {
  const file = await tempFile(t);
  const cassette = await open(file, 'replay', { missingRecordingBehavior: 'record' });
  for (const body of ['1', '2']) {
    assert.equal(cassette.decide(request()).action, 'record');
    cassette.record(request(), response(body));
  }
  await cassette.save();
  const replay = await open(file, 'replay');
  assert.deepEqual([1, 2].map(() => text(replay.decide(request()).response?.body)), ['1', '2']);
});

test('a replay does not write the file', async (t) => {
  const file = await tempFile(t);
  await record(file, [[request(), response('1')]]);
  const before = await readFile(file, 'utf8');
  const replay = await open(file, 'replay');
  replay.decide(request());
  await replay.save();
  assert.equal(await readFile(file, 'utf8'), before);
});

test('failure messages do not show redacted parts of the URL', async (t) => {
  const cassette = await open(await tempFile(t), 'replay', { recordingRedact: { query: ['key'] } });
  assert.equal(
    cassette.decide(request({ url: 'https://api.test/x?key=abc' })).error,
    'No HTTP recording matched GET https://api.test/x?key=REDACTED'
  );
});
