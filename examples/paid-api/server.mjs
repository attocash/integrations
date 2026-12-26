import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { paidMcpHandler } from './mcp.mjs';
import { ordersFromEnvironment, paymentRequired, PaymentError } from './orders.mjs';
import { parseInput, run } from './product.mjs';

const MAX_BODY_BYTES = 64 * 1024;

export function createPaidServer(orders) {
  const mcp = paidMcpHandler(orders);
  return createServer(async (request, response) => {
    const reply = (status, body, headers = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
      response.end(`${JSON.stringify(body, null, 2)}\n`);
    };
    try {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname === '/mcp') return await serveMcp(mcp, request, response, reply);
      if (request.method !== 'GET' || url.pathname !== '/roll') return reply(404, { error: 'not_found' });

      const { 'atto-order': id, 'atto-payment': hash } = request.headers;
      if (id || hash) return reply(200, await orders.redeem(id, hash));
      let input;
      try { input = parseInput(Object.fromEntries(url.searchParams)); }
      catch (error) { return reply(400, { error: 'invalid_input', message: error.message }); }
      return reply(402, paymentRequired(orders.quote(input)));
    } catch (error) {
      if (error instanceof PaymentError) return reply(error.status, error, error.retryAfter ? { 'retry-after': String(error.retryAfter) } : {});
      console.error(error);
      if (response.headersSent) return response.destroy();
      return reply(500, { error: 'internal_error' });
    }
  });
}

// The MCP SDK handler takes a web Request and returns a web Response.
async function serveMcp(mcp, request, response, reply) {
  const chunks = [];
  let size = 0;
  // Past the limit, keep reading but keep nothing. An answer sent before the body ends resets the connection
  // of a client that is still sending, and the client never sees the 413.
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) return reply(413, { error: 'body_too_large' }, { connection: 'close' });
  const answer = await mcp.fetch(new Request(`http://localhost${request.url}`, {
    method: request.method, headers: request.headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
  }));
  response.writeHead(answer.status, Object.fromEntries(answer.headers));
  if (!answer.body) return response.end();
  await pipeline(Readable.fromWeb(answer.body), response);
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 8787);
  createPaidServer(ordersFromEnvironment(run)).listen(port, '127.0.0.1', () => {
    console.log(`Paid route: http://127.0.0.1:${port}/roll\nPaid MCP tool: http://127.0.0.1:${port}/mcp`);
  });
}
