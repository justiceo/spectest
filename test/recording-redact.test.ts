import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Redactor, findRedactProblem } from '../src/recording-redact.js';

const SECRET = 'sk_live/a+b"c=9';

test('default headers are always redacted, and configured ones are added to them', () => {
  const redactor = new Redactor({ headers: ['X-Signature'] });
  assert.deepEqual(
    redactor.headerList([
      ['Authorization', 'Bearer abc'],
      ['x-api-key', 'abc'],
      ['x-signature', 'abc'],
      ['accept', '*/*'],
    ]),
    [
      ['Authorization', 'REDACTED'],
      ['x-api-key', 'REDACTED'],
      ['x-signature', 'REDACTED'],
      ['accept', '*/*'],
    ]
  );
});

test('set-cookie keeps the cookie name and attributes', () => {
  assert.deepEqual(new Redactor().headerList([['set-cookie', 'sid=abc; Path=/; HttpOnly']]), [
    ['set-cookie', 'sid=REDACTED; Path=/; HttpOnly'],
  ]);
});

test('query names are redacted in URLs, headers and bodies, and URL credentials always are', () => {
  const redactor = new Redactor({ query: ['token'] });
  assert.equal(redactor.url('https://me:pw@a.test/p?a=1&Token=abc'), 'https://REDACTED@a.test/p?a=1&Token=REDACTED');
  assert.deepEqual(redactor.headerList([['location', 'https://a.test/?token=abc&b=2']]), [
    ['location', 'https://a.test/?token=REDACTED&b=2'],
  ]);
  assert.equal(
    redactor.body('{"next":"https://a.test/?a=1&token=abc","mytoken":"x"}'),
    '{"next":"https://a.test/?a=1&token=REDACTED","mytoken":"x"}'
  );
});

test('fields are redacted at any depth without disturbing the rest of the text', () => {
  const redactor = new Redactor({ fields: ['password', 'card'] });
  assert.equal(
    redactor.body('{"id": 12345678901234567890, "u": [{"Password" : "a\\"}b"}], "card": {"n": "}", "x": [1]}, "z": 1.0}'),
    '{"id": 12345678901234567890, "u": [{"Password" : "REDACTED"}], "card": "REDACTED", "z": 1.0}'
  );
  assert.equal(redactor.body('{"password":null,"card":42}'), '{"password":null,"card":"REDACTED"}');
  assert.equal(redactor.body('data: {"password":"a"}\n\ndata: {"password":"b"}'), 'data: {"password":"REDACTED"}\n\ndata: {"password":"REDACTED"}');
});

test('form and multipart fields are redacted', () => {
  const redactor = new Redactor({ fields: ['password'] });
  assert.equal(
    redactor.body('a=1&password=x%20y&user%5Bpassword%5D=z', 'application/x-www-form-urlencoded'),
    'a=1&password=REDACTED&user%5Bpassword%5D=REDACTED'
  );
  const multipart = '--b\r\ncontent-disposition: form-data; name="password"\r\n\r\nx\r\ny\r\n--b\r\ncontent-disposition: form-data; name="a"\r\n\r\n1\r\n--b--';
  assert.equal(redactor.body(multipart, 'multipart/form-data; boundary=b'), multipart.replace('x\r\ny', 'REDACTED'));
});

test('values are found however they are spelled', () => {
  const redactor = new Redactor({ values: { API_KEY: SECRET, UNSET: undefined } });
  const spelled = [
    SECRET,
    JSON.stringify({ a: SECRET }),
    JSON.stringify({ a: SECRET }).replaceAll('/', '\\/'),
    encodeURIComponent(SECRET),
    new URLSearchParams({ a: SECRET }).toString(),
    ...['', 'u:', 'us:', 'usr:'].map((user) => `Basic ${Buffer.from(`${user}${SECRET}:x`).toString('base64')}`),
    Buffer.from(`u:${SECRET}`).toString('base64url'),
  ];
  for (const text of spelled) {
    const redacted = redactor.text(text);
    assert.match(redacted, /REDACTED_API_KEY/, text);
    assert.doesNotMatch(redacted, /sk_live|a\+b|c2tfbGl2/, text);
  }
  assert.equal(redactor.url(`https://a.test/k/${encodeURIComponent(SECRET)}/z?k=${encodeURIComponent(SECRET)}`),
    'https://a.test/k/REDACTED_API_KEY/z?k=REDACTED_API_KEY');
});

test('a listed value gets the plain replacement, and a longer secret wins over one it contains', () => {
  assert.equal(new Redactor({ values: ['abcd', 'abcdef'] }).text('abcdef abcd'), 'REDACTED REDACTED');
});

test('redacting twice changes nothing', () => {
  const redactor = new Redactor({ query: ['t'], fields: ['p'], values: { K: 'secret-1' } });
  const url = redactor.url('https://a.test/secret-1?t=1');
  assert.equal(redactor.url(url), url);
  const body = redactor.body('{"p":"x","q":"secret-1"}');
  assert.equal(redactor.body(body), body);
});

test('a large body is redacted without exhausting the stack', () => {
  const redactor = new Redactor({ fields: ['p'], values: { K: 'secret-1' } });
  const filler = 'x'.repeat(8_000_000);
  assert.equal(redactor.body(`{"a":"${filler}","p":"y"}`), `{"a":"${filler}","p":"REDACTED"}`);
});

test('malformed options are described', () => {
  assert.equal(findRedactProblem({ headers: ['a'], values: { A: undefined, B: '' } }), undefined);
  assert.match(findRedactProblem([])!, /must be an object/);
  assert.match(findRedactProblem({ header: ['a'] })!, /unknown key "header"/);
  assert.match(findRedactProblem({ query: 'a' })!, /query must be an array/);
  assert.match(findRedactProblem({ values: { A: 'abc' } })!, /at least 4/);
  assert.throws(() => new Redactor({ values: [1] as any }), /must be a string/);
});
