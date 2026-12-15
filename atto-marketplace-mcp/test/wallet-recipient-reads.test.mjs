import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { fixture } from '../../atto-cli/test/support/payments.mjs';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { saveEarningWallet } from '../dist/earning-wallet.js';
import { localReview } from '../dist/earnings-review.js';
import { MarketplaceProfileStore } from '../dist/profile-store.js';
import { createMarketplaceMcpServer } from '../dist/server.js';
import { saveWalletSelection } from '../dist/wallet-preferences.js';

test('wallet status and balance can select a separate recipient without changing the payer', async t => {
  const f = await fixture(t, [10, 4], {indexes:[0], consolidate:false});
  const home = await mkdtemp(join(tmpdir(), 'wallet-recipient-'));
  const profiles = await MarketplaceProfileStore.open(home);
  const asset = 'ATTO', network = 'atto:local', profileId = 'worker';
  const payer = f.addresses[0].address, earningAddress = f.addresses[1].address;
  profiles.createProfile({id:profileId, origin:'https://marketplace.example', audience:'marketplace',
    accountId:randomUUID(), agentId:randomUUID(), identityId:randomUUID(), controllerNetwork:'ATTO',
    controllerAddress:payer, authMode:'scoped-api-key', apiKey:'worker-key', apiScopes:['earnings:read']});
  const profile = profiles.getProfile(profileId);
  const {identity} = await f.app.call('wallet_status');
  await saveWalletSelection(home, {attoDirectory:f.directory, attoAccess:{
    address:payer, index:0, network, fingerprint:identity.fingerprint, externalTransfers:true}});
  for (const stream of [process.stdin, process.stderr]) {
    const saved = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    Object.defineProperty(stream, 'isTTY', {configurable:true, value:true});
    t.after(() => saved ? Object.defineProperty(stream, 'isTTY', saved) : delete stream.isTTY);
  }
  const wallet = {asset, network, directory:f.directory, index:1, address:earningAddress};
  const ctx = {home, profile, asset, env:{}};
  await saveEarningWallet(ctx, await localReview(ctx, wallet), {enabled:true, terminalConfirmed:true});
  const server = createMarketplaceMcpServer({profiles, profileId, env:{}});
  const client = new Client({name:'wallet-recipient-test', version:'1'});
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); profiles.close(); await rm(home,{recursive:true,force:true}); });
  const call = (name, args) => client.callTool({name, arguments:{asset, ...args}});

  const {tools} = await client.listTools();
  for (const name of ['wallet_transfer', 'wallet_transfer_status', 'marketplace_payment_pay']) {
    const schema = tools.find(tool => tool.name === name).inputSchema;
    assert.equal(schema.additionalProperties, false);
    assert.equal(Object.hasOwn(schema.properties, 'earningAddress'), false);
  }
  const status = await call('wallet_status', {earningAddress});
  assert.deepEqual(status.structuredContent.result, {asset, network, index:1, address:earningAddress,
    permissions:{externalTransfers:false, receive:true}});
  const balance = await call('wallet_balance', {earningAddress, network});
  assert.deepEqual(balance.structuredContent.result, {asset, network, index:1, address:earningAddress, balanceAtomic:'4'});
  assert.equal((await call('wallet_status', {})).structuredContent.result.address, payer);
  assert.equal((await call('wallet_balance', {network})).structuredContent.result.balanceAtomic, '10');
  const wrongAsset = await call('wallet_status', {asset:'XNO', earningAddress});
  assert.equal(wrongAsset.structuredContent.error.code, 'INVALID_REQUEST');
  const transfer = await call('wallet_transfer', {earningAddress, network, destination:f.recipient.address,
    amountAtomic:'1', requestId:randomUUID()});
  assert.equal(transfer.isError, true);
  assert.equal(f.state.publicationAttempts.length, 0);
});
