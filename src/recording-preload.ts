import { AsyncLocalStorage } from 'async_hooks';
import http from 'http';
import https from 'https';
import net from 'net';
import { BatchInterceptor } from '@mswjs/interceptors';
import { ClientRequestInterceptor } from '@mswjs/interceptors/ClientRequest';
import { FetchInterceptor } from '@mswjs/interceptors/fetch';
import { XMLHttpRequestInterceptor } from '@mswjs/interceptors/XMLHttpRequest';
import type { RecordingContext, SerializedHttpRequest } from './recording-cassette.js';
import { requestToSerialized, responseFromSerialized, responseToSerialized } from './recording-http.js';

const storage = new AsyncLocalStorage<RecordingContext>();
const pending = new Map<string, SerializedHttpRequest>();
const decisions = new Map<string, (message: any) => void>();

let announced = false;

/**
 * Tells Spectest that this process is the server under test. Wrappers such as
 * `npm run` load the preload as well, but never listen.
 */
function announce(): void {
  if (announced) return;
  announced = true;
  send({ type: 'spectest:recording:ready' });
}

function contextFromHeaders(header: (name: string) => string | undefined): RecordingContext {
  return {
    caseId: header('x-spectest-case-id'),
    testName: header('x-spectest-test-name'),
    suiteName: header('x-spectest-suite-name'),
    mode: header('x-spectest-recording-mode') as RecordingContext['mode'],
    missingRecordingBehavior: header('x-spectest-missing-recording-behavior') as RecordingContext['missingRecordingBehavior'],
  };
}

function contextFromIncoming(req: http.IncomingMessage): RecordingContext {
  return contextFromHeaders((name) => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  });
}

function patchServerEmit(proto: any): void {
  const originalEmit = proto.emit;
  if (originalEmit.__spectestPatched) return;

  function patchedEmit(this: http.Server, event: string | symbol, ...args: any[]) {
    if (event === 'listening') announce();
    if (event === 'request' && args[0]) {
      return storage.run(contextFromIncoming(args[0]), () => originalEmit.call(this, event, ...args));
    }
    return originalEmit.call(this, event, ...args);
  }
  patchedEmit.__spectestPatched = true;
  proto.emit = patchedEmit;
}

/** Covers servers that are not `http.Server`s, such as http2 ones. */
function patchListen(proto: any): void {
  const originalListen = proto.listen;
  proto.listen = function patchedListen(this: net.Server, ...args: any[]) {
    announce();
    return originalListen.apply(this, args);
  };
}

function patchBunServe(bun: any): void {
  const originalServe = bun.serve;

  const withContext = (handler: any) => {
    if (typeof handler !== 'function') return handler;
    return function patchedHandler(this: any, req: any, ...args: any[]) {
      const context = contextFromHeaders((name) => req.headers.get(name) ?? undefined);
      return storage.run(context, () => handler.call(this, req, ...args));
    };
  };
  const withRouteContext = (route: any) => {
    // Everything else is a static response or an HTML bundle.
    const byMethod = Object.getPrototypeOf(route ?? 0) === Object.prototype;
    if (!byMethod) return withContext(route);
    return Object.fromEntries(Object.entries(route).map(([method, handler]) => [method, withContext(handler)]));
  };

  bun.serve = (options: any) => {
    announce();
    const patched = Object.assign(Object.create(Object.getPrototypeOf(options)), options);
    if (options.fetch) patched.fetch = withContext(options.fetch);
    if (options.routes) {
      patched.routes = Object.fromEntries(
        Object.entries(options.routes).map(([path, route]) => [path, withRouteContext(route)])
      );
    }
    return originalServe.call(bun, patched);
  };
}

/**
 * Bun's `http.request` ignores the agent the interceptor works through, so these
 * calls cannot be recorded or replayed. They are reported instead of going unseen.
 */
function reportBunHttpCalls(module: any, protocol: string): void {
  for (const name of ['request', 'get']) {
    const original = module[name];
    module[name] = function reportedRequest(this: any, ...args: any[]) {
      const [target] = args;
      const isUrl = typeof target === 'string' || target instanceof URL;
      const options = (isUrl ? args[1] : target) || {};
      const host = options.hostname || options.host || 'localhost';
      const url = isUrl
        ? String(target)
        : `${options.protocol || protocol}//${host}${options.port ? `:${options.port}` : ''}${options.path || '/'}`;
      send({
        type: 'spectest:recording:unsupported',
        request: { method: options.method || 'GET', url, headers: [], context: storage.getStore() },
      });
      return original.apply(this, args);
    };
  }
}

function send(message: any): void {
  if (typeof process.send === 'function') {
    process.send(message);
  }
}

patchServerEmit(http.Server.prototype);
patchServerEmit(https.Server.prototype);
patchListen(net.Server.prototype);
if ((globalThis as any).Bun) patchBunServe((globalThis as any).Bun);

process.on('message', (message: any) => {
  if (!message || message.type !== 'spectest:recording:decision') return;
  const resolve = decisions.get(message.requestId);
  if (!resolve) return;
  decisions.delete(message.requestId);
  resolve(message);
});

const interceptor = new BatchInterceptor({
  name: 'spectest-recording-preload',
  interceptors: [
    new ClientRequestInterceptor(),
    new XMLHttpRequestInterceptor(),
    new FetchInterceptor(),
  ],
});

interceptor.on('request', async ({ request, requestId, controller }) => {
  if (typeof process.send !== 'function') {
    controller.errorWith(
      new Error('Spectest cannot record or replay this request: the process making it was not started by Spectest directly')
    );
    return;
  }
  const serializedRequest = {
    ...(await requestToSerialized(request, requestId)),
    context: storage.getStore(),
  };
  send({ type: 'spectest:recording:request', requestId, request: serializedRequest });

  const decision: any = await new Promise((resolve) => {
    decisions.set(requestId, resolve);
  });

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
  send({
    type: 'spectest:recording:response',
    requestId,
    request,
    response: await responseToSerialized(response),
  });
});

interceptor.apply();

if ((globalThis as any).Bun) {
  reportBunHttpCalls(http, 'http:');
  reportBunHttpCalls(https, 'https:');
}
