// The same as outbound-node.js, on Bun.serve with a routes table.
async function relay() {
  try {
    const upstream = await fetch(process.env.OUTBOUND_UPSTREAM, { headers: { authorization: process.env.OUTBOUND_KEY } });
    return new Response(await upstream.text());
  } catch (error) {
    return new Response(String(error), { status: 502 });
  }
}

Bun.serve({
  port: Number(process.env.OUTBOUND_PORT),
  hostname: '127.0.0.1',
  routes: { '/route': { GET: relay } },
  fetch: (req) => (req.method === 'HEAD' ? new Response() : relay()),
});
