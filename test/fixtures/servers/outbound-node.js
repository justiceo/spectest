// Answers HEAD at once, and GET with what the upstream says. "/http" asks it
// through the node:http client instead of fetch.
import http from 'node:http';

http.createServer(async (req, res) => {
  if (req.method === 'HEAD') return res.end();
  if (req.url === '/http') {
    http
      .get(process.env.OUTBOUND_UPSTREAM, (upstream) => upstream.pipe(res))
      .on('error', (error) => res.writeHead(502).end(String(error)));
    return;
  }
  try {
    const upstream = await fetch(process.env.OUTBOUND_UPSTREAM, { headers: { authorization: process.env.OUTBOUND_KEY } });
    res.end(await upstream.text());
  } catch (error) {
    res.statusCode = 502;
    res.end(String(error.cause ?? error));
  }
}).listen(Number(process.env.OUTBOUND_PORT), '127.0.0.1');
