import assert from 'node:assert/strict';
import { once } from 'node:events';
import { linkSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { AttoAccount, AttoBlock, AttoPrivateKey, AttoReceivable, AttoSignature, AttoTransaction, AttoWork } from '@attocash/commons-core';
import { addressFromPublicKey, NanoStateBlock, publicKey, upperHex, ZERO_HASH } from '@attocash/atto-marketplace-nano-adapter';
import { StateStore } from '../../atto-cli/dist/storage/state.js';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { inspectEarningReceipt } from '../dist/earning-receipt.js';

function temporaryWallet(t) {
  const directory = mkdtempSync(join(tmpdir(), 'earning-receipt-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('ATTO uses confirmed OPEN and RECEIVE history without wallet credentials or a local receipt journal', async t => {
  const directory = temporaryWallet(t);
  const sender = await new AttoPrivateKey(new Int8Array(32).fill(7)).toSigner();
  const receiver = await new AttoPrivateKey(new Int8Array(32).fill(8)).toSigner();
  const address = receiver.address.value;
  const key = receiver.publicKey.toString();
  const timestamp = 1704616009211;
  // Fixed synthetic keys and precomputed LOCAL work.
  async function signed(signer, fields, work) {
    const block = AttoBlock.fromJson(JSON.stringify({ network: 'LOCAL', version: 0, algorithm: 'V1',
      publicKey: signer.publicKey.toString(), timestamp, ...fields }));
    const tx = new AttoTransaction(block, await signer.signBlock(block), AttoWork.Companion.parse(work));
    assert.equal(await tx.isValid(), true);
    return tx;
  }
  const send = await signed(sender, { type: 'SEND', height: 2, balance: 90, previous: '11'.repeat(32),
    receiverAlgorithm: 'V1', receiverPublicKey: key, amount: 10 }, '914C000000000000');
  const sendHash = send.hash.toString();
  const opening = { type: 'OPEN', balance: 10, sendHashAlgorithm: 'V1', sendHash,
    representativeAlgorithm: 'V1', representativePublicKey: sender.publicKey.toString() };
  const open = await signed(receiver, opening, '250B000000000000');
  const other = await signed(receiver, { ...opening, sendHash: '33'.repeat(32) }, '250B000000000000');
  const later = await signed(receiver, { type: 'SEND', height: 2, previous: open.hash.toString(), balance: 3,
    timestamp: timestamp + 1, receiverAlgorithm: 'V1', receiverPublicKey: sender.publicKey.toString(), amount: 7 }, '6069000000000000');
  const receive = await signed(receiver, { type: 'RECEIVE', height: 2, balance: 20, timestamp: timestamp + 1,
    previous: other.hash.toString(), sendHashAlgorithm: 'V1', sendHash }, '4D56000000000000');
  const pending = new AttoReceivable(send.block.network, send.hash, send.block.version, send.block.algorithm,
    send.block.publicKey, send.block.timestamp, send.block.receiverAlgorithm, send.block.receiverPublicKey, send.block.amount);
  let history = [open];
  let receivables = [];
  let previous = other;
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.method);
    const path = new URL(request.url, 'http://localhost').pathname;
    const head = history.at(-1);
    if (path === '/transactions/' + sendHash) return response.end(send.toJson());
    if (path === '/transactions/' + other.hash) return response.end(previous.toJson());
    if (path === '/accounts/' + key && head) {
      return response.end(AttoAccount.fromJson(JSON.stringify({ network: 'LOCAL', version: 0, algorithm: 'V1',
        publicKey: key, height: history.length, balance: head.block.balance.toString(), lastTransactionHash: head.hash.toString(),
        lastTransactionTimestamp: timestamp + 1, representativeAlgorithm: 'V1', representativePublicKey: sender.publicKey.toString(),
      })).toJson());
    }
    response.setHeader('content-type', 'application/x-ndjson');
    const stream = items => response.end(items.map(item => item.toJson() + '\n').join(''));
    if (path === '/accounts/' + key + '/transactions/stream') return stream(history);
    if (path === '/accounts/' + key + '/receivables/stream') return stream(receivables);
    response.writeHead(404).end();
  });
  // Release both resources before temporaryWallet's removal hook, even on assertion failure.
  using cleanup = new DisposableStack();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.defer(() => { server.closeAllConnections(); server.close(); });
  const state = new StateStore(directory);
  cleanup.defer(() => state.close());
  state.set('identity', { address, fingerprint: 'a'.repeat(64) });
  state.set('addresses', [{ address, publicKey: key, index: 0, active: true }]);
  state.set('settings', { network: 'LOCAL', nodeUrl: 'http://127.0.0.1:' + server.address().port });
  const input = { asset: 'ATTO', network: 'atto:local', directory, index: 0, address, sendHash, amountAtomic: '10' };
  const inspect = overrides => inspectEarningReceipt({ ...input, ...overrides });
  assert.deepEqual(await inspect({ network: 'atto:live' }), { state: 'UNKNOWN' });
  assert.deepEqual(await inspect({ index: 1 }), { state: 'UNKNOWN' });
  assert.deepEqual(requests, []);
  assert.deepEqual(await inspect(), { state: 'CREDITED', receiveHash: open.hash.toString(), balanceAtomic: '10' });
  history = [open, later];
  assert.deepEqual(await inspect(), { state: 'CREDITED', receiveHash: open.hash.toString(), balanceAtomic: '3' });
  history = [new AttoTransaction(open.block, new AttoSignature(new Int8Array(64)), open.work)];
  assert.equal((await inspect()).state, 'UNKNOWN');
  history = [other, receive];
  assert.deepEqual(await inspect(), { state: 'CREDITED', receiveHash: receive.hash.toString(), balanceAtomic: '20' });
  assert.equal((await inspect({ amountAtomic: '11' })).state, 'UNKNOWN');
  previous = open;
  assert.equal((await inspect()).state, 'UNKNOWN');
  history = [other];
  assert.deepEqual(await inspect(), { state: 'UNKNOWN', balanceAtomic: '10' });
  history = [];
  receivables = [pending];
  assert.deepEqual(await inspect(), { state: 'PENDING_RECEIPT', balanceAtomic: '0' });
  assert.deepEqual(state.entries('receive.'), []);
  assert.deepEqual([...new Set(requests)], ['GET']);
});

test('Nano verifies the exact native SEND and receive_hash, independently of the current balance', async t => {
  const directory = temporaryWallet(t);
  const payer = new Uint8Array(32).fill(7);
  const recipient = new Uint8Array(32).fill(8);
  const address = addressFromPublicKey(publicKey(recipient));
  const signed = (key, previous, balance, link) => NanoStateBlock.signed(key, previous, address, balance, link, '0'.repeat(16));
  const funding = signed(payer, ZERO_HASH, 100n, '3'.repeat(64));
  const send = signed(payer, funding.hash, 90n, upperHex(publicKey(recipient)));
  const prior = signed(recipient, ZERO_HASH, 2n, '4'.repeat(64));
  const receive = signed(recipient, prior.hash, 12n, send.hash);
  const head = signed(recipient, receive.hash, 1n, upperHex(publicKey(payer)));
  const wallet = join(directory, 'wallet.json');
  writeFileSync(wallet, JSON.stringify({
    version: 1, derivationIndex: 2, network: 'nano:dev', sourceAddress: address, rpcUrl: 'http://localhost:7076',
    origin: 'https://marketplace.example', audience: 'marketplace',
    keySource: { type: 'native-seed', seedFile: join(directory, 'missing-seed'), derivationVersion: 'nano-seed-blake2b-v1' },
    grants: { externalTransfers: false, controllerPurposes: [] }, limits: { maxPaymentAtomic: '0', rolling24hAtomic: '0' },
  }), { mode: 0o600 });
  const entry = (block, subtype, confirmed = true) => ({ block_account: block.account, contents: block.toWire(), confirmed, subtype });
  let candidate = receive;
  let confirmed = true;
  let pending = '0', missingHash = ZERO_HASH;
  let network = 'dev';
  const actions = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    actions.push(request.action);
    switch (request.action) {
      case 'version': return Response.json({ network, network_identifier: '04270D7F11C4B2B472F2854C5A59F2A7E84226CE9ED799DE75744BD7D85FC9D9' });
      case 'account_info': return Response.json({ account_version: '2', balance: '1', confirmed_balance: '1',
        frontier: head.hash, confirmed_frontier: head.hash, representative: address, confirmed_representative: address });
      case 'blocks_info': return Response.json({ blocks: { [send.hash]: { ...entry(send, 'send'), pending,
        receive_hash: request.receive_hash === 'true' ? candidate?.hash ?? missingHash : undefined } } });
      case 'block_info': {
        const block = [funding, prior, candidate].find(item => item?.hash === request.hash);
        return Response.json(entry(block, 'receive', block !== candidate || confirmed));
      }
      default: throw new Error('Unexpected Nano operation');
    }
  });
  const input = { asset: 'XNO', network: 'nano:dev', directory, index: 2, address, sendHash: send.hash, amountAtomic: '10' };
  const inspect = overrides => inspectEarningReceipt({ ...input, ...overrides });
  assert.deepEqual(await inspect({ address: send.account }), { state: 'UNKNOWN' });
  assert.deepEqual(actions, []);
  assert.deepEqual(await inspect(), { state: 'CREDITED', receiveHash: receive.hash, balanceAtomic: '1' });
  assert.equal((await inspect({ amountAtomic: '11' })).state, 'UNKNOWN');
  confirmed = false;
  assert.equal((await inspect()).state, 'UNKNOWN');
  confirmed = true;
  candidate = signed(recipient, prior.hash, 12n, '6'.repeat(64));
  assert.equal((await inspect()).state, 'UNKNOWN');
  candidate = signed(recipient, prior.hash, 13n, send.hash);
  assert.equal((await inspect()).state, 'UNKNOWN');
  candidate = undefined;
  assert.deepEqual(await inspect(), { state: 'UNKNOWN', balanceAtomic: '1' });
  pending = '1';
  for (missingHash of [ZERO_HASH, null, '', undefined]) {
    assert.deepEqual(await inspect(), { state: 'PENDING_RECEIPT', balanceAtomic: '1' });
  }
  network = 'live';
  assert.deepEqual(await inspect(), { state: 'UNKNOWN' });
  assert.deepEqual([...new Set(actions)].sort(), ['account_info', 'block_info', 'blocks_info', 'version']);
  assert.deepEqual(readdirSync(directory), ['wallet.json']);
  const temporary = '.nano-' + 'a'.repeat(32) + '.tmp';
  linkSync(wallet, join(directory, temporary));
  assert.deepEqual(await inspect(), { state: 'UNKNOWN' });
  assert.deepEqual(readdirSync(directory).sort(), [temporary, 'wallet.json']);
});
