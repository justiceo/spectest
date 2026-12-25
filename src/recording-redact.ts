/** What to keep out of cassettes. Names are compared case-insensitively. */
export interface RecordingRedact {
  /** Header names, added to `DEFAULT_REDACTED_HEADERS`. */
  headers?: string[];
  /** Query parameter names, also inside URLs found in headers and bodies. */
  query?: string[];
  /** JSON (any depth), form and multipart field names. */
  fields?: string[];
  /**
   * Literal secrets, replaced wherever they occur. With a name→value map the
   * replacement is `REDACTED_<name>`. Unset and empty values are ignored, so
   * `process.env.X` can be passed as it is.
   */
  values?: Array<string | undefined> | Record<string, string | undefined>;
}

export const DEFAULT_REDACTED_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'api-key',
  'apikey',
  'x-api-key',
  'x-api-token',
  'x-api-secret',
  'x-auth-key',
  'x-auth-token',
  'x-access-token',
  'x-secret-key',
  'x-amz-security-token',
  'x-goog-api-key',
];

const REDACTED = 'REDACTED';
// Shorter values would match ordinary text all over a request.
const MIN_VALUE_LENGTH = 4;
const MIN_BASE64_FRAGMENT = 8;

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** Describes what is wrong with a `recordingRedact` value, if anything. */
export function findRedactProblem(redact: unknown): string | undefined {
  if (!redact || typeof redact !== 'object' || Array.isArray(redact)) {
    return 'recordingRedact must be an object';
  }
  const unknownKey = Object.keys(redact).find((key) => !['headers', 'query', 'fields', 'values'].includes(key));
  if (unknownKey) {
    return `recordingRedact has an unknown key "${unknownKey}"; use headers, query, fields, or values`;
  }
  const { headers, query, fields, values } = redact as Record<string, unknown>;
  for (const [key, names] of Object.entries({ headers, query, fields })) {
    if (names !== undefined && !isStringArray(names)) return `recordingRedact.${key} must be an array of strings`;
  }
  if (values === undefined) return undefined;
  if (!values || typeof values !== 'object') {
    return 'recordingRedact.values must be an array of strings or a name-to-string map';
  }
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string') return `recordingRedact.values "${name}" must be a string`;
    if (value.length < MIN_VALUE_LENGTH) {
      return `recordingRedact.values "${name}" must be at least ${MIN_VALUE_LENGTH} characters long`;
    }
  }
  return undefined;
}

function lowerCaseSet(names: string[]): Set<string> {
  return new Set(names.map((name) => name.toLowerCase()));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
}

/** The ways a value is spelled in URLs, JSON, form bodies and binary bodies. */
function spellings(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  return [
    value,
    json,
    json.replaceAll('/', '\\/'),
    encodeURIComponent(value),
    encodeURI(value),
    new URLSearchParams([['', value]]).toString().slice(1),
    Buffer.from(value, 'utf8').toString('latin1'),
  ];
}

/**
 * The base64 characters that depend on the value alone, for each of the three
 * positions it can take inside a longer encoded text (`user:secret`, say).
 */
function base64Fragments(value: string): string[] {
  const fragments = [0, 1, 2].map((offset) => {
    const bytes = Buffer.concat([Buffer.alloc(offset), Buffer.from(value, 'utf8')]);
    return bytes.toString('base64').slice(Math.ceil((offset * 8) / 6), Math.floor((bytes.length * 8) / 6));
  });
  return fragments
    .filter((fragment) => fragment.length >= MIN_BASE64_FRAGMENT)
    .flatMap((fragment) => [
      fragment,
      fragment.replaceAll('+', '-').replaceAll('/', '_'),
      encodeURIComponent(fragment),
    ]);
}

/** Index just past the JSON string that starts at `start`, or -1 when it is not closed. */
function endOfString(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '"') return i + 1;
  }
  return -1;
}

/** Index just past the JSON value that starts at `start`. */
function endOfValue(text: string, start: number): number {
  if (text[start] === '"') {
    const end = endOfString(text, start);
    return end === -1 ? text.length : end;
  }
  if (text[start] !== '{' && text[start] !== '[') {
    let end = start;
    while (end < text.length && !/[\s,\]}]/.test(text[end])) end += 1;
    return end;
  }
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '"') {
      const end = endOfString(text, i);
      if (end === -1) break;
      i = end - 1;
    } else if (text[i] === '{' || text[i] === '[') {
      depth += 1;
    } else if (text[i] === '}' || text[i] === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/**
 * Works on the text and not on a parsed value: numbers beyond double precision
 * survive, and JSON lines and event streams are covered too.
 */
function redactJsonFields(text: string, names: Set<string>): string {
  let out = '';
  let copied = 0;
  let i = text.indexOf('"');
  while (i !== -1) {
    const end = endOfString(text, i);
    if (end === -1) break;
    let next = end;
    while (/\s/.test(text[next] ?? '')) next += 1;
    if (text[next] === ':' && names.has(decodeKey(text.slice(i, end)))) {
      next += 1;
      while (/\s/.test(text[next] ?? '')) next += 1;
      const valueEnd = endOfValue(text, next);
      if (text.slice(next, valueEnd) !== 'null') {
        out += `${text.slice(copied, next)}"${REDACTED}"`;
        copied = valueEnd;
      }
      i = text.indexOf('"', valueEnd);
    } else {
      i = text.indexOf('"', end);
    }
  }
  return out + text.slice(copied);
}

function decodeKey(literal: string): string {
  try {
    return String(JSON.parse(literal)).toLowerCase();
  } catch {
    return literal.slice(1, -1).toLowerCase();
  }
}

function redactFormFields(text: string, names: Set<string>): string {
  return text
    .split('&')
    .map((pair) => {
      const [rawKey] = pair.split('=', 1);
      if (rawKey.length === pair.length) return pair;
      const [[key]] = new URLSearchParams(`${rawKey}=`);
      const lastSegment = /\[([^[\]]+)\](?:\[\])?$/.exec(key)?.[1] ?? key;
      const secret = names.has(key.toLowerCase()) || names.has(lastSegment.toLowerCase());
      return secret ? `${rawKey}=${REDACTED}` : pair;
    })
    .join('&');
}

export class Redactor {
  private headers: Set<string>;
  private query: Set<string>;
  private fields: Set<string>;
  private replacements = new Map<string, string>();
  private literalPattern?: RegExp;
  private fragments: Array<[fragment: string, replacement: string]> = [];
  private queryPattern?: RegExp;
  private multipartPattern?: RegExp;

  constructor(redact: RecordingRedact = {}) {
    const problem = findRedactProblem(redact);
    if (problem) throw new Error(problem);

    this.headers = lowerCaseSet([...DEFAULT_REDACTED_HEADERS, ...(redact.headers || [])]);
    this.query = lowerCaseSet(redact.query || []);
    this.fields = lowerCaseSet(redact.fields || []);

    const named = !Array.isArray(redact.values);
    for (const [name, value] of Object.entries(redact.values || {})) {
      if (!value) continue;
      const replacement = named ? `${REDACTED}_${name.replace(/\W/g, '_')}` : REDACTED;
      for (const spelling of spellings(value)) {
        if (!this.replacements.has(spelling)) this.replacements.set(spelling, replacement);
      }
      this.fragments.push(...base64Fragments(value).map((fragment) => [fragment, replacement] as [string, string]));
    }
    if (this.replacements.size > 0) {
      // Longest first, so that a secret containing another one is replaced whole.
      const literals = [...this.replacements.keys()].sort((a, b) => b.length - a.length);
      this.literalPattern = new RegExp(literals.map(escapeRegExp).join('|'), 'g');
    }
    if (this.query.size > 0) {
      const names = [...this.query].map(escapeRegExp).join('|');
      this.queryPattern = new RegExp(`((?:[?&]|&amp;|\\\\u0026)(?:${names})=)[^&#\\s"'<>\\\\]+`, 'gi');
    }
    if (this.fields.size > 0) {
      const names = [...this.fields].map(escapeRegExp).join('|');
      this.multipartPattern = new RegExp(
        `(;\\s*name="(?:${names})"[^\\r\\n]*\\r\\n(?:[^\\r\\n]+\\r\\n)*\\r\\n)[\\s\\S]*?(?=\\r\\n--)`,
        'gi'
      );
    }
  }

  isRedactedHeader(name: string): boolean {
    return this.headers.has(name.toLowerCase());
  }

  /** Replaces the configured values, and the named query parameters of any URL in the text. */
  text(input: string): string {
    const text = this.encoded(this.literals(input));
    return this.queryPattern ? text.replace(this.queryPattern, `$1${REDACTED}`) : text;
  }

  url(rawUrl: string): string {
    const url = new URL(rawUrl);
    if (url.username || url.password) {
      url.username = REDACTED;
      url.password = '';
    }
    url.hostname = this.literals(url.hostname);
    url.pathname = this.literals(url.pathname).split('/').map((segment) => this.encoded(segment)).join('/');
    const params = Array.from(url.searchParams);
    if (params.length > 0) {
      url.search = new URLSearchParams(
        params.map(([name, value]) => [
          this.text(name),
          this.query.has(name.toLowerCase()) ? REDACTED : this.text(value),
        ])
      ).toString();
    }
    return url.toString();
  }

  headerList(headers: Array<[string, string]>): Array<[string, string]> {
    return headers.map(([name, value]) => {
      if (!this.isRedactedHeader(name)) return [name, this.text(value)];
      if (name.toLowerCase() !== 'set-cookie') return [name, REDACTED];
      // The cookie's name and attributes are kept, for programs that parse them.
      const cookie = /^([^=;]+=)[^;]*(.*)$/s.exec(value);
      return [name, cookie ? this.text(`${cookie[1]}${REDACTED}${cookie[2]}`) : REDACTED];
    });
  }

  body(input: string, contentType = ''): string {
    let text = this.text(input);
    if (this.fields.size === 0) return text;
    if (/multipart\//i.test(contentType)) return text.replace(this.multipartPattern!, `$1${REDACTED}`);
    if (/x-www-form-urlencoded/i.test(contentType) || /^[^\s=&{"]+=[^\s&]*(&[^\s=&]+=[^\s&]*)*$/.test(text)) {
      text = redactFormFields(text, this.fields);
    }
    return redactJsonFields(text, this.fields);
  }

  private literals(text: string): string {
    return this.literalPattern
      ? text.replace(this.literalPattern, (match) => this.replacements.get(match) ?? REDACTED)
      : text;
  }

  /** Replaces every base64 run that has one of the values inside it. */
  private encoded(input: string): string {
    let text = input;
    for (const [fragment, replacement] of this.fragments) {
      let at = text.indexOf(fragment);
      while (at !== -1) {
        let start = at;
        let end = at + fragment.length;
        while (start > 0 && /[\w+/=%-]/.test(text[start - 1])) start -= 1;
        while (end < text.length && /[\w+/=%-]/.test(text[end])) end += 1;
        text = text.slice(0, start) + replacement + text.slice(end);
        at = text.indexOf(fragment, start + replacement.length);
      }
    }
    return text;
  }
}
