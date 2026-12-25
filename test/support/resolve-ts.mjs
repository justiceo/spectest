import { register } from 'node:module';

register('./resolve-ts-hooks.mjs', import.meta.url);

// `node --test` reads each test file's results from its stdout, and non-ASCII logs there can
// corrupt them (nodejs/node#65934). Processes the tests spawn keep their stdout.
if (process.argv[1]?.endsWith('.test.ts')) {
  console.log = console.info = console.error;
}
