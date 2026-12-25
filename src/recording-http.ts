import type { SerializedHttpRequest, SerializedHttpResponse } from './recording-cassette.js';

export async function requestToSerialized(request: Request, id?: string): Promise<SerializedHttpRequest> {
  const body = ['GET', 'HEAD'].includes(request.method.toUpperCase())
    ? null
    : Buffer.from(await request.clone().arrayBuffer()).toString('base64');
  return {
    id,
    method: request.method,
    url: request.url,
    headers: Array.from(request.headers.entries()),
    body,
  };
}

export async function responseToSerialized(response: Response): Promise<SerializedHttpResponse> {
  return {
    status: response.status,
    statusText: response.statusText,
    headers: Array.from(response.headers.entries()),
    body: Buffer.from(await response.clone().arrayBuffer()).toString('base64'),
  };
}

export function responseFromSerialized(response: SerializedHttpResponse): Response {
  const body = [204, 205, 304].includes(response.status)
    ? null
    : Buffer.from(response.body || '', 'base64');
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: replayHeaders(response.headers),
  });
}

function replayHeaders(headers: Array<[string, string]>): Array<[string, string]> {
  return headers.filter(([name]) => {
    const normalized = name.toLowerCase();
    return normalized !== 'content-encoding' && normalized !== 'content-length';
  });
}
