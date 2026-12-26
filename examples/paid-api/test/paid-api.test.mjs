import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AttoTransaction } from '@attocash/commons-core';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { PaidOrders } from '../orders.mjs';
import { createPaidServer } from '../server.mjs';

const seller = 'atto://aajzr5rmnunek7crxjvewxz5xuxwt7fjgilcddoitf7ec26rpwj4vtokkyhs2';
const sellerKey = '1398F62C6D1A457C51BA6A4B5F3DBD2F69FCA93216218DC8997E416BD17D93CA';
const buyer = 'atto://adveu3dd4kofecv66vihwezoyx4zkr3wv27l464siipou2iui3jczlf7ibo2o';
const buyerKey = 'EA4A6C63E29C520ABEF5507B132EC5F9954776AEBEBE7B92421EEA691446D22C';

// The server trusts its node for confirmation, so these blocks need real hashes but not real signatures.
function send(order, { signedAt = Date.now(), ...changes } = {}) {
  const block = { type: 'SEND', network: order.network, version: 0, algorithm: 'V1', publicKey: buyerKey, height: 2, balance: 5,
    timestamp: signedAt, previous: '11'.repeat(32), receiverAlgorithm: 'V1', receiverPublicKey: sellerKey, amount: order.amountRaw, ...changes };
  return signed(JSON.stringify(block).replace(/"amount":"(\d+)"/, '"amount":$1'));
}

function signed(block) {
  const body = `{"block":${block},"signature":"${'28'.repeat(64)}","work":"914C000000000000"}`;
  return { hash: AttoTransaction.fromJson(body).hash.toString(), body };
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function shop(t, { payments = new Map(), ...settings } = {}) {
  const node = { payments, status: undefined, holdUnknown: false };
  node.url = await listen(t, createServer((request, response) => {
    const body = payments.get(request.url.split('/').at(-1));
    if (node.status) response.writeHead(node.status).end();
    else if (body) response.end(body);
    // The public LIVE node keeps the request open instead of answering 404.
    else if (!node.holdUnknown) response.writeHead(404).end();
  }));
  const runs = [];
  const clock = { offset: 0 };
  const orders = new PaidOrders({ nodeUrl: node.url, network: 'LOCAL', destination: seller, price: '0.001',
    now: () => Date.now() + clock.offset, run: async input => { runs.push(input); return { roll: runs.length }; }, ...settings });
  t.after(() => orders.close());
  const url = await listen(t, createPaidServer(orders));
  const get = async (path = '/roll', headers = {}) => {
    const response = await fetch(url + path, { headers });
    return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json() };
  };
  const redeem = (order, hash) => get('/roll', { 'atto-order': order.id, 'atto-payment': hash });
  const pay = (order, changes) => { const payment = send(order, changes); payments.set(payment.hash, payment.body); return payment.hash; };
  return { url, node, runs, clock, orders, get, redeem, pay, open: async path => (await get(path)).body.order };
}

test('an unpaid request gets an order, and a confirmed payment gets the result and a receipt', async t => {
  const { get, pay, redeem, runs } = await shop(t);
  const unpaid = await get('/roll?sides=20');
  assert.equal(unpaid.status, 402);
  const { order, pay: how } = unpaid.body;
  assert.match(order.amount, /^0\.00100\d{1,4}$/);
  assert.equal(how.cli, `atto send ${seller} ${order.amount} --unit ATTO --request-id ${order.id}`);
  assert.deepEqual(how.mcp.arguments, { destination: seller, amount: order.amount, unit: 'ATTO', requestId: order.id });
  assert.equal(runs.length, 0);

  const hash = pay(order);
  const paid = await redeem(order, hash.toLowerCase());
  assert.equal(paid.status, 200);
  assert.deepEqual(paid.body.result, { roll: 1 });
  const { paidAt, ...receipt } = paid.body.receipt;
  assert.deepEqual(receipt, { orderId: order.id, network: 'LOCAL', hash, sender: buyer, destination: seller,
    amount: order.amount, unit: 'ATTO', amountRaw: order.amountRaw });
  assert.ok(Date.parse(paidAt));

  // A buyer who lost the response asks again and gets the same result without paying or running again.
  assert.deepEqual(await redeem(order, hash), paid);
  assert.deepEqual(runs, [{ sides: 20 }]);
});

test('a payment cannot be moved to another order', async t => {
  const { open, pay, redeem, runs } = await shop(t);
  const [first, second] = [await open(), await open()];
  assert.notEqual(first.amountRaw, second.amountRaw);
  const hash = pay(first);
  assert.equal((await redeem(second, hash)).body.error, 'amount_mismatch');
  assert.equal((await redeem(first, hash)).status, 200);
  assert.equal((await redeem(first, pay(first, { height: 3 }))).body.error, 'order_already_paid');
  assert.equal(runs.length, 1);
});

test('two payments sent for one order at once: the first is kept and the other is refused', async t => {
  const { orders, open, pay, runs } = await shop(t);
  const order = await open();
  const hashes = [pay(order), pay(order, { height: 3 })];
  // Both lookups start before either payment is recorded.
  const replies = await Promise.allSettled(hashes.map(hash => orders.redeem(order.id, hash)));
  const refused = replies.findIndex(reply => reply.status === 'rejected');
  assert.equal(replies[refused]?.reason.code, 'order_already_paid');
  assert.equal(replies[1 - refused].value.receipt.hash, hashes[1 - refused]);
  assert.equal(runs.length, 1);
});

test('an amount is reused only when no payment could fit both orders', async t => {
  const { orders, clock, open, pay, redeem } = await shop(t, { suffix: () => 1, lifetimeMs: 60_000 });
  const first = await open();
  const hash = pay(first);
  clock.offset = 60_000 + 2 * 60_000 - 1_000;
  assert.throws(() => orders.quote({}), { code: 'too_many_open_orders' });
  clock.offset += 2_000;
  const second = await open();
  assert.equal(second.amountRaw, first.amountRaw);
  const late = await redeem(second, hash);
  assert.deepEqual([late.status, late.body.error], [402, 'outside_order_window']);
  // The first buyer paid in time and can still collect.
  assert.equal((await redeem(first, hash)).status, 200);
});

test('the database refuses one hash for two orders', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'atto-paid-api-'));
  const database = join(directory, 'orders.sqlite');
  const { open, pay, redeem } = await shop(t, { database });
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [first, second] = [await open(), await open()];
  const editor = new DatabaseSync(database);
  editor.prepare('UPDATE orders SET amount_raw = ? WHERE id = ?').run(first.amountRaw, second.id);
  editor.close();
  const hash = pay(first);
  const replies = await Promise.all([redeem(first, hash), redeem(second, hash)]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
  assert.equal(replies.find(reply => reply.status === 409).body.error, 'payment_already_used');
});

test('payments that do not match the order are refused', async t => {
  const { open, pay, redeem, node, runs } = await shop(t);
  const order = await open();
  const change = signed(JSON.stringify({ type: 'CHANGE', network: 'LOCAL', version: 0, algorithm: 'V1', publicKey: buyerKey, height: 2,
    balance: 5, timestamp: Date.now(), previous: '11'.repeat(32), representativeAlgorithm: 'V1', representativePublicKey: sellerKey }));
  node.payments.set(change.hash, change.body);
  const expected = [
    [pay(order, { receiverPublicKey: buyerKey }), 'recipient_mismatch'],
    [pay(order, { amount: String(BigInt(order.amountRaw) - 1n) }), 'amount_mismatch'],
    [pay(order, { amount: String(BigInt(order.amountRaw) + 1n) }), 'amount_mismatch'],
    [pay(order, { network: 'LIVE' }), 'network_mismatch'],
    [pay(order, { signedAt: Date.now() - 120_000 }), 'outside_order_window'],
    [pay(order, { signedAt: Date.parse(order.expiresAt) + 120_000 }), 'outside_order_window'],
    [change.hash, 'not_a_send'],
  ];
  for (const [hash, error] of expected) {
    const reply = await redeem(order, hash);
    assert.deepEqual([reply.status, reply.body.error], [402, error]);
  }
  assert.equal((await redeem(order, 'nonsense')).status, 400);
  assert.equal((await redeem({ id: 'nonsense' }, change.hash)).status, 404);
  assert.equal(runs.length, 0);
  assert.equal((await redeem(order, pay(order))).status, 200);
});

test('an unconfirmed payment or a failing node asks the buyer to repeat, not to pay again', async t => {
  const { open, pay, redeem, node } = await shop(t);
  const order = await open();
  const { hash, body } = send(order);
  const pending = reply => assert.deepEqual([reply.status, reply.retryAfter, reply.body.error], [202, '5', 'payment_pending']);
  pending(await redeem(order, hash));
  // Only this shop has a short deadline, because its node never answers. Elsewhere a slow machine must not look like an unpaid order.
  const stalled = await shop(t, { lookupMs: 300 });
  stalled.node.holdUnknown = true;
  const held = await stalled.open();
  pending(await stalled.redeem(held, send(held).hash));
  node.status = 502;
  const down = await redeem(order, hash);
  assert.deepEqual([down.status, down.retryAfter, down.body.error], [503, '30', 'node_unavailable']);
  node.status = undefined;
  // A node that answers with a different transaction is not evidence of payment.
  node.payments.set(hash, send(order, { height: 9 }).body);
  assert.equal((await redeem(order, hash)).body.error, 'node_unavailable');
  node.payments.set(hash, body);
  assert.equal((await redeem(order, hash)).status, 200);
});

test('requests that arrive together run the product once', async t => {
  let runs = 0;
  const { open, pay, redeem } = await shop(t, { run: async () => { runs++; await delay(100); return { roll: runs }; } });
  const order = await open();
  const hash = pay(order);
  const replies = await Promise.all(Array.from({ length: 10 }, () => redeem(order, hash)));
  assert.equal(new Set(replies.map(reply => JSON.stringify(reply))).size, 1);
  assert.equal(replies[0].status, 200);
  assert.equal(runs, 1);
});

test('a failed run keeps the payment and can be repeated, also after a restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'atto-paid-api-'));
  const database = join(directory, 'orders.sqlite');
  const attempts = [];
  const before = await shop(t, { database, run: async (_input, { orderId }) => { attempts.push(orderId); throw new Error('secret detail'); } });
  const order = await before.open();
  const hash = before.pay(order);
  const failed = await before.redeem(order, hash);
  assert.deepEqual([failed.status, failed.body.error], [500, 'result_failed']);
  assert.doesNotMatch(JSON.stringify(failed.body), /secret detail/);
  assert.deepEqual(attempts, [order.id]);

  const after = await shop(t, { database });
  t.after(() => rm(directory, { recursive: true, force: true }));
  // The new process has no record of the hash on its node and does not need one.
  const paid = await after.redeem(order, hash);
  assert.deepEqual([paid.status, paid.body.result], [200, { roll: 1 }]);
  assert.deepEqual(await after.redeem(order, hash), paid);
  assert.equal(after.runs.length, 1);
});

test('amounts above 2^53 raw units stay exact', async t => {
  const { open, pay, redeem } = await shop(t, { price: '9007199.254740992', suffix: () => 1 });
  const order = await open();
  assert.deepEqual([order.amount, order.amountRaw], ['9007199.254740993', '9007199254740993']);
  assert.equal((await redeem(order, pay(order, { amount: '9007199254740992' }))).body.error, 'amount_mismatch');
  assert.equal((await redeem(order, pay(order))).status, 200);
});

test('bad input is refused before a price is quoted', async t => {
  const { get } = await shop(t);
  for (const sides of ['1', '1001', '2.5', 'six']) assert.equal((await get(`/roll?sides=${sides}`)).status, 400);
  assert.equal((await get('/other')).status, 404);
});

test('an agent can buy the same product through the MCP tool', async t => {
  const { url, pay, redeem, runs } = await shop(t);
  const client = new Client({ name: 'buyer', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', url)));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['roll_dice']);
  const roll = async args => client.callTool({ name: 'roll_dice', arguments: args });

  const { structuredContent: { order, pay: how } } = await roll({ sides: 20 });
  assert.equal(how.mcp.arguments.requestId, order.id);
  const unpaid = await roll({ orderId: order.id, paymentHash: send(order).hash });
  assert.deepEqual([unpaid.isError, unpaid.structuredContent.error], [true, 'payment_pending']);

  const bought = { orderId: order.id, paymentHash: pay(order) };
  const { structuredContent: paid } = await roll(bought);
  assert.deepEqual(paid.result, { roll: 1 });
  assert.equal(paid.receipt.hash, bought.paymentHash);
  assert.deepEqual((await roll(bought)).structuredContent, paid);
  // The plain route and the tool share the same orders.
  assert.deepEqual((await redeem(order, bought.paymentHash)).body, paid);
  assert.deepEqual(runs, [{ sides: 20 }]);
});

test('the MCP endpoint limits request size and leaves sessions to the SDK', async t => {
  const { url } = await shop(t);
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  assert.equal((await fetch(`${url}/mcp`, { method: 'POST', headers, body: 'x'.repeat(70_000) })).status, 413);
  assert.equal((await fetch(`${url}/mcp`, { headers })).status, 405);

  // A client that is still sending can read the refusal: the server answers once the body has ended.
  const socket = connect(new URL(url).port, '127.0.0.1');
  t.after(() => socket.destroy());
  let answer = '';
  socket.on('data', chunk => { answer += chunk; });
  socket.write(`POST /mcp HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-length: 70000\r\n\r\n${'x'.repeat(66_000)}`);
  await delay(100);
  assert.equal(answer, '');
  socket.write('x'.repeat(4_000));
  await once(socket, 'close');
  assert.match(answer, /^HTTP\/1\.1 413 /);
});
