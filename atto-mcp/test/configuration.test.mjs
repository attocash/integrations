import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { fixture, gate, until } from '../../atto-cli/test/support/payments.mjs';

const serverUrl = process.env.ATTO_TEST_MCP_PACKAGE_DIR
  ? pathToFileURL(join(process.env.ATTO_TEST_MCP_PACKAGE_DIR, 'dist/server.js'))
  : new URL('../dist/server.js', import.meta.url);
const { createMcpServer } = await import(serverUrl.href);

async function wallet(t, onReceiveProgress) {
  let phrase;
  const credential = { available: true, reads: 0, hold: undefined, waiting: false };
  t.after(() => credential.hold?.release());
  const f = await fixture(t, ['100', '10'], { indexes: [0], consolidate: false }, '100', undefined, {
    secrets: {
      async get() {
        credential.reads++;
        if (credential.hold) {
          credential.waiting = true;
          await credential.hold.promise;
          credential.waiting = false;
        }
        return credential.available ? phrase ?? null : null;
      },
      async set(value) { phrase = value; },
    },
    onReceiveProgress: event => onReceiveProgress?.(event, credential),
  });
  await f.app.call('address_activate', { index: 1 });
  const app = f.open('mcp');
  const server = createMcpServer(app);
  const client = new Client({ name: 'atto-configuration-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); phrase = undefined; });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(response.isError, undefined, JSON.stringify({ response: response.structuredContent,
      pending: [...f.state.receivables.keys()], requests: f.state.requests.map(request => request.path) }));
    return response.structuredContent.result;
  };
  const send = () => ({ destination: f.addresses[1].address, amount: '0.000000001', requestId: randomUUID() });
  return { ...f, app, client, call, send, credential };
}

for (const receiver of ['idle', 'busy', 'reading credential']) {
  test(`same-network configuration preserves sending with receiver ${receiver}`, { timeout: 20_000 }, async t => {
    // Given an approved MCP wallet and a published payment to its second active account.
    const f = await wallet(t, (event, credential) => {
      if (receiver === 'reading credential' && event.event === 'receiving') {
        credential.hold = gate();
      }
    });
    let release;
    // Release account contention before the fixture closes its sessions.
    try {
      if (receiver === 'busy') release = f.app.store.tryAccountLocks([1]);
      if (receiver === 'busy') assert.equal(typeof release, 'function');
      await f.call('wallet_configure', { autoReceive: true });
      if (receiver !== 'idle') await f.app.start();
      const first = await f.call('send', f.send());
      if (receiver === 'busy') await until(async () => (await f.call('wallet_status')).autoReceive.lastError?.code === 'WALLET_BUSY');
      if (receiver === 'reading credential') await until(() => f.credential.waiting);
      const before = await f.call('wallet_status');
      const reads = f.credential.reads;

      // When every current setting is supplied again, changing only automatic receiving.
      await f.call('wallet_configure', { ...before.settings, autoReceive: false });
      const after = await f.call('wallet_status');

      // Then public identity and credential access survive, including omitted source and unit.
      assert.equal(after.initialized, true);
      assert.deepEqual(after.identity, before.identity);
      assert.deepEqual(after.addresses, before.addresses);
      assert.deepEqual(after.settings, { ...before.settings, autoReceive: false });
      assert.equal(after.mcpAccess, 'spend');
      assert.deepEqual(after.pendingSends, []);
      assert.equal(f.credential.reads, reads, 'Configuration and status must not read credentials.');
      f.credential.hold?.release();
      const sent = await f.call('send', f.send());
      release?.();
      release = undefined;
      if (receiver !== 'idle') await until(async () => !(await f.call('wallet_status')).autoReceive.running);
      assert.notEqual(sent.hash, first.hash);
      assert.equal(sent.status, 'published');
      assert.equal(f.state.publications.length, 2, 'Disabling automatic receiving leaves both payments pending.');
      await f.call('receive', { index: 1, hash: first.hash });
      assert.equal(f.state.receivables.has(sent.hash), true);
      await f.call('receive', { index: 1, hash: sent.hash });
      assert.equal((await f.call('balances_get')).total.raw, '110');
      assert.equal(f.state.receivables.size, 0);
    } finally { release?.(); f.credential.hold?.release(); }
  });
}

test('an initialized wallet reports missing credentials without claiming it needs onboarding', { timeout: 20_000 }, async t => {
  // Given a working initialized wallet whose external credential lookup later returns empty.
  const f = await wallet(t);
  await f.call('send', f.send());
  const before = await f.call('wallet_status');
  await f.call('wallet_configure', { ...before.settings, autoReceive: false });
  f.credential.available = false;

  // When a new payment reaches signing with the default source selection and ATTO unit.
  const failed = await f.client.callTool({ name: 'send', arguments: f.send() });
  const status = await f.call('wallet_status');

  // Then it explains credential access, preserves wallet identity, and publishes nothing further.
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.error.code, 'WALLET_CREDENTIAL_MISSING');
  assert.match(failed.structuredContent.error.message, /doctor/i);
  assert.doesNotMatch(failed.structuredContent.error.message, /create or import/i);
  assert.equal(status.initialized, true);
  assert.deepEqual(status.identity, before.identity);
  assert.equal(f.state.publications.length, 1);

  // When credential access returns, a fresh request succeeds in the same MCP session.
  f.credential.available = true;
  assert.equal((await f.call('send', f.send())).status, 'published');
  assert.equal(f.state.publications.length, 2);
});

async function receiveOnlyWallet(t) {
  const f = await wallet(t);
  const local = f.open();
  await f.approve(undefined, 'read-only');
  for (const stream of [process.stdin, process.stderr]) {
    const saved = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    Object.defineProperty(stream, 'isTTY', { configurable: true, value: true });
    t.after(() => { if (saved) Object.defineProperty(stream, 'isTTY', saved); else delete stream.isTTY; });
  }
  const { setMarketplaceReceiveGrant } = await import(process.env.ATTO_TEST_CLI_PACKAGE_DIR
    ? pathToFileURL(join(process.env.ATTO_TEST_CLI_PACKAGE_DIR, 'dist/internal-marketplace.js'))
    : '@attocash/cli/internal-marketplace');
  const change = (enabled, account = f.addresses[1]) => setMarketplaceReceiveGrant({
    directory: f.directory, index: account.index, address: account.address, network: 'atto:local', enabled, terminalConfirmed: true,
  });
  await change(true);
  return { ...f, local, change };
}

test('explicit receive access permits one account outside the payment pool and no other wallet writes', async t => {
  const f = await receiveOnlyWallet(t);
  const { hash } = await f.local.call('send', f.send());
  const status = await f.call('wallet_status');
  assert.deepEqual(status.receiveIndexes, [1]);
  assert.equal(status.mcpAccess, 'read-only');
  assert.deepEqual(status.pool.indexes, [0]);
  const representative = f.recipient.address;
  const reads = f.credential.reads, requests = f.state.requests.length;
  for (const [name, args] of [
    ['receive', { hash }], ['receive_all', {}], ['receive', { index: 1, hash, representative }],
    ['receive_all', { index: 1, representative }], ['representative_change', { index: 1, representative }],
    ['send', f.send()], ['wallet_configure', { autoReceive: true }], ['message_sign', { index: 1, message: 'challenge' }],
  ]) {
    const result = await f.client.callTool({ name, arguments: args });
    assert.equal(result.structuredContent.error.code, 'MCP_READ_ONLY', name);
  }
  assert.equal(f.credential.reads, reads);
  assert.equal(f.state.requests.length, requests);
  const batch = await f.call('receive_all', { index: 1, limit: 1 });
  const replay = await f.call('receive', { index: 1, hash });
  assert.equal(batch.results[0].hash, replay.hash);
  const snapshots = [];
  const marketplace = f.open('mcp', { internalMarketplaceReceiveSafety: true, internalMarketplaceAuthorizeWrite: state => snapshots.push(state) });
  assert.equal((await marketplace.call('receive', { index: 1, hash })).hash, replay.hash);
  assert.deepEqual(snapshots.at(-1).receiveIndexes, [1]);
  await f.change(false);
  await assert.rejects(marketplace.call('receive', { index: 1, hash }), { code: 'MCP_READ_ONLY' });
  await f.approve();
  f.local.ledger.setPolicy({ perRequest: { amount: '0', unit: 'RAW' }, rolling: [] });
  assert.equal((await f.call('receive', { index: 1, hash })).hash, replay.hash);
  assert.equal(f.state.publicationAttempts.length, 2);
});

for (const [condition, update] of [
  ['revocation', f => f.change(false)],
  ['activation', f => f.local.call('address_deactivate', { index: 1 })],
]) {
  test(`automatic receiving subscribes only to approved accounts and rechecks ${condition} before signing`, async t => {
    const f = await receiveOnlyWallet(t);
    const { hash } = await f.local.call('send', f.send());
    await f.local.call('wallet_configure', { autoReceive: true });
    f.credential.hold = gate();
    try {
      await f.app.start();
      await until(() => f.credential.waiting);
      const streams = f.state.requests.filter(request => request.path.endsWith('/receivables/stream'));
      assert.ok(streams.length > 0);
      assert.ok(streams.every(request => request.path.toUpperCase().includes(f.addresses[1].publicKey)));
      await update(f);
    } finally { f.credential.hold.release(); }
    await until(async () => !(await f.call('wallet_status')).autoReceive.running);
    assert.equal(f.state.publicationAttempts.length, 1);
    assert.equal(f.local.store.get('receive.LOCAL.' + hash), undefined);
    assert.equal((await f.local.call('receive', { index: 1, hash })).status, 'received');
  });
}

test('receive-only account opening signs with the configured representative', async t => {
  const f = await receiveOnlyWallet(t);
  await f.change(true, f.recipient);
  const { hash } = await f.local.call('send', f.request('open-on-receive'));
  const { settings, receiveIndexes } = await f.call('wallet_status');
  assert.deepEqual(receiveIndexes, [1, f.recipient.index]);
  // The fixture only publishes to existing accounts. Inspect the signed OPEN at the work boundary.
  let candidate;
  t.mock.method(f.app.work, 'worker', () => ({
    async workBlock(block) { candidate = block; throw new Error('stop before publication'); },
  }));
  await assert.rejects(f.app.call('receive', { index: f.recipient.index, hash }), /stop before publication/);
  assert.equal(candidate.representativeAddress.value, settings.representative);
  assert.equal(candidate.sendHash.toString(), hash);
});
