import { randomUUID } from 'crypto';
import { readFile } from 'fs/promises';
import {
  HttpRecordingCassette,
  type MissingRecordingBehavior,
  type RecordingBehaviorOptions,
  type RecordingExhaustedBehavior,
  type RecordingMatch,
  type RecordingMatchRequest,
  type RecordingMode,
  type RecordingUrlExclusion,
  type SerializedHttpRequest,
} from './recording-cassette.js';
import { requestToSerialized, responseFromSerialized, responseToSerialized } from './recording-http.js';
import { DEFAULT_REDACTED_HEADERS, type RecordingRedact } from './recording-redact.js';

export interface UseHttpRecordingsOptions extends RecordingBehaviorOptions {
  file: string;
  mode: RecordingMode;
}

/** The part of `fetch` a program with its own HTTP boundary has to provide. */
export type FetchFunction = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RecordedFetchOptions<Meta extends object = Record<string, unknown>> extends RecordingBehaviorOptions {
  file: string;
  mode: RecordingMode;
  /** Sends the real requests. Default: the global `fetch`. */
  fetch?: FetchFunction;
  /** Data to store in the cassette when recording, such as a start time or a random seed. */
  meta?: Meta;
}

export interface RecordedFetch<Meta extends object = Record<string, unknown>> {
  fetch: FetchFunction;
  /** What the cassette holds when replaying, else the `meta` option. Changes are saved. */
  meta: Meta;
  /** Writes the cassette. Does nothing when nothing was recorded. */
  save(): Promise<void>;
}

async function getSpectestVersion(): Promise<string> {
  try {
    const packageJsonUrl = new URL('../package.json', import.meta.url);
    const raw = await readFile(packageJsonUrl, 'utf8');
    return JSON.parse(raw).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Records and replays the requests made through the returned `fetch`, and only
 * those: no global is patched.
 */
export async function recordedFetch<Meta extends object = Record<string, unknown>>(
  options: RecordedFetchOptions<Meta>
): Promise<RecordedFetch<Meta>> {
  const { fetch: send = (input, init) => fetch(input, init), meta, ...cassetteOptions } = options;
  if (options.mode === 'off') {
    return { fetch: send, meta: { ...meta } as Meta, async save() {} };
  }

  const cassette = new HttpRecordingCassette({ ...cassetteOptions, spectestVersion: await getSpectestVersion() });
  await cassette.load();
  cassette.meta = options.mode === 'record' ? { ...cassette.meta, ...meta } : { ...meta, ...cassette.meta };

  return {
    meta: cassette.meta as Meta,
    save: () => cassette.save(),
    async fetch(input, init) {
      const request = new Request(input instanceof Request ? input.clone() : input, init);
      request.signal.throwIfAborted();
      const serialized = await requestToSerialized(request, randomUUID());
      const decision = cassette.decide(serialized);

      if (decision.action === 'fail') {
        throw new Error(decision.error);
      }
      if (decision.action === 'replay') {
        const response = responseFromSerialized(decision.response!);
        Object.defineProperty(response, 'url', { value: request.url });
        return response;
      }

      // Reading the request above used up a streamed body.
      const streamed = init?.body instanceof ReadableStream;
      const response = await send(
        input,
        streamed ? { ...init, body: Buffer.from(serialized.body || '', 'base64') } : init
      );
      if (decision.action === 'record') {
        cassette.record(serialized, await responseToSerialized(response));
      }
      return response;
    },
  };
}

export async function useHttpRecordings(options: UseHttpRecordingsOptions): Promise<{ dispose(): Promise<void> }> {
  const cassette = new HttpRecordingCassette({ ...options, spectestVersion: await getSpectestVersion() });
  await cassette.load();

  // Loaded here so that `recordedFetch` alone does not pull in the interceptors.
  const [{ BatchInterceptor }, { ClientRequestInterceptor }, { XMLHttpRequestInterceptor }, { FetchInterceptor }] =
    await Promise.all([
      import('@mswjs/interceptors'),
      import('@mswjs/interceptors/ClientRequest'),
      import('@mswjs/interceptors/XMLHttpRequest'),
      import('@mswjs/interceptors/fetch'),
    ]);
  const interceptor = new BatchInterceptor({
    name: `spectest-recordings-helper-${randomUUID()}`,
    interceptors: [
      new ClientRequestInterceptor(),
      new XMLHttpRequestInterceptor(),
      new FetchInterceptor(),
    ],
  });
  const pending = new Map<string, SerializedHttpRequest>();

  interceptor.on('request', async ({ request, requestId, controller }) => {
    const serializedRequest = await requestToSerialized(request, requestId);
    const decision = cassette.decide(serializedRequest);
    if (decision.action === 'replay' && decision.response) {
      controller.respondWith(responseFromSerialized(decision.response));
      return;
    }
    if (decision.action === 'fail') {
      controller.errorWith(new Error(decision.error || 'No matching HTTP recording'));
      return;
    }
    if (decision.action === 'record') {
      pending.set(requestId, serializedRequest);
    }
  });

  interceptor.on('response', async ({ requestId, response }) => {
    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);
    cassette.record(request, await responseToSerialized(response));
  });

  interceptor.apply();

  return {
    async dispose() {
      interceptor.dispose();
      await cassette.save();
    },
  };
}

export { DEFAULT_REDACTED_HEADERS };
export type {
  MissingRecordingBehavior,
  RecordingBehaviorOptions,
  RecordingExhaustedBehavior,
  RecordingMatch,
  RecordingMatchRequest,
  RecordingMode,
  RecordingRedact,
  RecordingUrlExclusion,
};
