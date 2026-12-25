import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, loadConfigFromCliOpts } from '../src/config.js';

async function exitMessage(run: () => Promise<unknown>): Promise<string> {
  const { exit } = process;
  const { error } = console;
  let message = '';
  (process as any).exit = (code: number) => {
    throw new Error(`exit ${code}`);
  };
  console.error = (text: string) => {
    message = text;
  };
  try {
    await assert.rejects(run, /exit 1/);
  } finally {
    process.exit = exit;
    console.error = error;
  }
  return message;
}

test('recording options have defaults', async () => {
  const cfg = await loadConfigFromCliOpts({});
  assert.equal(cfg.recordingExhaustedBehavior, 'last');
  assert.deepEqual(cfg.recordingRedact, {});
  assert.deepEqual(cfg.recordingIgnoreHeaders, []);
  assert.equal(cfg.recordingMatch, undefined);
});

test('--recording-exhausted-behavior is parsed and checked', async () => {
  const cfg = await loadConfig(['node', 'cli.js', '--recording-exhausted-behavior', 'fail']);
  assert.equal(cfg.recordingExhaustedBehavior, 'fail');
  assert.match(
    await exitMessage(() => loadConfig(['node', 'cli.js', '--recording-exhausted-behavior=first'])),
    /--recording-exhausted-behavior must be "last" or "fail"/
  );
});

test('configured recording options are checked', async () => {
  const invalid: Array<[Record<string, unknown>, RegExp]> = [
    [{ recordingExhaustedBehavior: 'first' }, /recordingExhaustedBehavior must be/],
    [{ recordingRedact: { header: [] } }, /unknown key "header"/],
    [{ recordingRedact: { values: { A: 'abc' } } }, /at least 4 characters/],
    [{ recordingIgnoreHeaders: 'x-a' }, /recordingIgnoreHeaders must be an array of strings/],
    [{ recordingMatch: ['a'] }, /recordingMatch must be a function/],
  ];
  for (const [options, message] of invalid) {
    assert.match(await exitMessage(() => loadConfigFromCliOpts(options as any)), message);
  }
});
