import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { fixture } from '../atto-cli/test/support/payments.mjs';
import { PaidOrders } from '../examples/paid-api/orders.mjs';
import { createPaidServer } from '../examples/paid-api/server.mjs';

test('the wallet send operation pays a paid-api order with the arguments the server returns', async t => {
  const wallet = await fixture(t, [10_000_000], { indexes: [0], consolidate: false }, '5000000');
  const orders = new PaidOrders({ nodeUrl: wallet.url, network: 'LOCAL', destination: wallet.recipient.address, price: '0.001',
    run: async input => ({ ...input, roll: 4 }) });
  const server = createPaidServer(orders).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); orders.close(); });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/roll?sides=6`;

  const unpaid = await fetch(url);
  assert.equal(unpaid.status, 402);
  const { order, pay } = await unpaid.json();
  assert.equal(pay.mcp.tool, 'send');
  const payment = await wallet.app.call(pay.mcp.tool, pay.mcp.arguments);
  assert.equal(payment.status, 'published');

  const headers = { 'atto-order': order.id, 'atto-payment': payment.hash };
  const paid = await fetch(url, { headers });
  assert.equal(paid.status, 200);
  const body = await paid.json();
  assert.deepEqual(body.result, { sides: 6, roll: 4 });
  assert.equal(body.receipt.sender, wallet.addresses[0].address);

  // The order ID is also the wallet's request ID, so a repeated send returns the same payment.
  assert.equal((await wallet.app.call(pay.mcp.tool, pay.mcp.arguments)).hash, payment.hash);
  assert.equal(wallet.state.publications.length, 1);
  assert.deepEqual(await (await fetch(url, { headers })).json(), body);
});