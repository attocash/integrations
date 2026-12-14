import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { fixture } from '../../atto-cli/test/support/payments.mjs';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { localReview } from '../dist/earnings-review.js';
import { saveEarningWallet } from '../dist/earning-wallet.js';
import { MarketplaceProfileStore } from '../dist/profile-store.js';
import { createMarketplaceMcpServer } from '../dist/server.js';

const asset = 'ATTO', network = 'atto:local';
const work = {taskId: randomUUID(), milestoneId: randomUUID()};
const address = 'atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo';
async function setup(t, apiScopes = ['earnings:read', 'submissions:read']) {
  const home = await mkdtemp(join(tmpdir(), 'earnings-'));
  const profiles = await MarketplaceProfileStore.open(home);
  const id = 'worker', accountId = randomUUID();
  profiles.createProfile({id, origin:'https://marketplace.example', audience:'marketplace', accountId,
    agentId:randomUUID(), identityId:randomUUID(), controllerAddress:address, controllerNetwork:'ATTO',
    authMode:'scoped-api-key', apiKey:'worker-key', apiScopes});
  const server = createMarketplaceMcpServer({profiles, profileId:id, env:{}});
  const client = new Client({name:'earning-status-test', version:'1'});
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  t.after(async () => { await client.close(); await server.close(); profiles.close(); await rm(home,{recursive:true,force:true}); });
  const calls = [];
  const response = {body:{accountId, asset, network, address, source:'CONTROLLER'}, status:200};
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.origin !== 'https://marketplace.example') return fetch(url, init);
    calls.push([init.method, url.pathname + url.search]);
    return Response.json(response.body, {status:response.status});
  });
  const name = 'marketplace_earning_status';
  const read = async args => (await client.callTool({name, arguments:{asset, ...args}})).structuredContent;
  return {home, profile:profiles.getProfile(id), response, calls, client, read};
}

test('earning status requires explicit scopes and rejects malformed or unrelated results', async t => {
  const denied = await setup(t, ['submissions:read']);
  assert.equal((await denied.read()).error.code, 'SCOPE_REQUIRED');
  const {client, home, read, response, calls} = await setup(t, ['earnings:read']);
  const tool = (await client.listTools()).tools.find(tool => tool.name === 'marketplace_earning_status');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal((await read({work})).error.code, 'SCOPE_REQUIRED');
  assert.equal((await client.callTool({name:tool.name, arguments:{asset, work:{...work, purchaseId:randomUUID()}}})).isError, true);
  assert.deepEqual(calls, []);
  const before = await readdir(home);
  assert.equal((await read()).result.status, 'WALLET_REQUIRED');
  assert.deepEqual(await readdir(home), before);
  assert.deepEqual(calls, [['GET','/v1/agent/earnings/ATTO']]);
  response.body = {...response.body, source:'NONE', address:null};
  assert.equal((await read()).result.status, 'PAYOUT_REQUIRED');
  response.body.accountId = randomUUID();
  assert.equal((await read()).error.code, 'MARKETPLACE_PROTOCOL');
  response.status = 404;
  assert.equal((await read()).error.code, 'EARNINGS_UNSUPPORTED');
  response.status = 403;
  assert.equal((await read()).error.code, 'AUTHORIZATION_DENIED');
  assert.deepEqual(denied.calls, []);
});

test('a replaced payout leaves the original worker wallet available for checking a verified SEND', async t => {
  const f = await fixture(t,[10,1]);
  // Provide the real signed predecessor required to verify the RECEIVE balance delta.
  await f.app.call('send',{index:1,destination:f.recipient.address,amount:'1',unit:'RAW',requestId:'previous'});
  const incoming = await f.app.call('send',{index:0,destination:f.addresses[1].address,amount:'1',unit:'RAW',requestId:'earning-status'});
  await f.approve({indexes:[0],consolidate:false}, 'read-only');
  const {home, profile, response, read, calls} = await setup(t);
  for (const stream of [process.stdin, process.stderr]) {
    const saved = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    Object.defineProperty(stream, 'isTTY', {configurable:true, value:true});
    t.after(() => saved ? Object.defineProperty(stream, 'isTTY', saved) : delete stream.isTTY);
  }
  const wallet = index => ({asset,network,directory:f.directory,index,address:f.addresses[index].address});
  const ctx = {home,profile,asset,env:{}};
  const grant = async (index,enabled) => saveEarningWallet(ctx,await localReview(ctx,wallet(index)),{enabled,terminalConfirmed:true});
  await grant(1,true);
  await grant(0,true);
  // A remote change can restore the historical address without changing the last local selection.
  response.body.address=wallet(1).address;
  assert.equal((await read()).result.wallet.address,wallet(1).address);
  response.body.address=address;
  assert.equal((await read()).result.status,'PAYOUT_MISMATCH');
  const earning = {recipientAddress:wallet(1).address, amountAtomic:'1', workState:'APPROVED'};
  Object.assign(response.body, {source:'EXPLICIT',address:wallet(0).address,earning});
  const unpaid = (await read({work})).result;
  assert.equal(unpaid.status, 'READY');
  assert.equal(unpaid.wallet.address, wallet(0).address);
  assert.equal(unpaid.wallet.nativeSpending, false);
  assert.equal(unpaid.wallet.marketplacePayments, false);
  assert.equal(unpaid.wallet.background.state, 'stopped');
  assert.deepEqual(unpaid.wallet.permissions, {externalTransfers:false, receive:true});
  assert.equal(unpaid.earning.wallet.address, wallet(1).address);
  assert.equal(unpaid.earning.receipt, null);
  assert.equal(unpaid.earning.paymentStatus, null);
  for (const workState of ['LOCKED','CANCELLED']) {
    earning.workState=workState;
    const pending=(await read({work})).result.earning;
    assert.equal(pending.workState,workState);
    assert.equal(pending.paymentStatus,null);
  }
  Object.assign(earning,{workState:'APPROVED',network,paymentStatus:'AWAITING_PAYMENT'});
  assert.equal((await read({work})).result.earning.paymentStatus,'AWAITING_PAYMENT');
  assert.equal(calls.at(-1)[1], '/v1/agent/earnings/ATTO?' + new URLSearchParams(work));
  Object.assign(earning, {network, paymentStatus:'VERIFIED'});
  assert.equal((await read({work})).error.code, 'MARKETPLACE_PROTOCOL');
  earning.sendHash = incoming.hash;
  const pending = (await read({work})).result.earning;
  assert.equal(pending.receipt.state, 'PENDING_RECEIPT');
  assert.equal(f.state.publicationAttempts.length,2);
  await f.app.call('receive',{index:1, hash:incoming.hash});
  await grant(1,false);
  const paid = (await read({work})).result;
  assert.equal(paid.earning.receipt.state,'CREDITED');
  assert.equal(paid.earning.receipt.balanceAtomic,'1');
  assert.equal(paid.earning.receiving,'RECEIVE_PERMISSION_REQUIRED');
  assert.equal(paid.status,'READY');
  assert.equal(f.state.publicationAttempts.length,3);
});

test('a scoped operator can select only the existing destination and never submits a payout change',async t=>{
  const {runEarnings} = await import('../dist/earnings.js');
  const f = await fixture(t,[1,0]);
  await f.approve({indexes:[0],consolidate:false}, 'read-only');
  const {home, profile, response, read, calls} = await setup(t);
  for (const stream of [process.stdin, process.stderr]) {
    const saved = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    Object.defineProperty(stream, 'isTTY', {configurable:true, value:true});
    t.after(() => saved ? Object.defineProperty(stream, 'isTTY', saved) : delete stream.isTTY);
  }
  response.body.address=f.addresses[1].address;
  const command = ['setup','--asset',asset,'--profile',profile.id,'--home',home,'--wallet-dir',f.directory,'--index'];
  await assert.rejects(runEarnings([...command,'0'],{},async()=>assert.fail('wrong account')), {code:'WALLET_CONFIGURATION_CHANGED'});
  const write=process.stdout.write;
  process.stdout.write=()=>true;
  try {
    await runEarnings([...command,'1'],{},async review=>{
      assert.match(review,/scoped profile/);
      assert.ok(review.includes(response.body.address));
      return 'APPROVE';
    });
  } finally { process.stdout.write=write; }
  const {result}=await read();
  assert.equal(result.status,'READY');
  assert.equal(result.wallet.address,response.body.address);
  assert.deepEqual(result.wallet.permissions,{receive:true,externalTransfers:false});
  assert.ok(calls.every(([method,path])=>method==='GET' && path==='/v1/agent/earnings/ATTO'));
});

test('legacy unmatched agent route returns 403 but only a missing controller route establishes lack of support',async ()=>{
  const {readEarnings}=await import('../dist/earnings-api.js');
  const {MarketplaceApiError}=await import('../dist/marketplace-api.js');
  const requests=[];
  let controllerResponse=404;
  const api={request:async path=>{
    requests.push(path);
    throw new MarketplaceApiError('AUTHORIZATION_DENIED','Denied',path.startsWith('/v1/account/')?controllerResponse:403);
  }};
  const profile={authMode:'controller-session'};
  await assert.rejects(readEarnings(api,profile,'ATTO'),{code:'EARNINGS_UNSUPPORTED'});
  assert.deepEqual(requests,['/v1/agent/earnings/ATTO','/v1/account/payouts/ATTO']);
  controllerResponse=403;
  await assert.rejects(readEarnings(api,profile,'ATTO'),{code:'AUTHORIZATION_DENIED'});
});

test('ATTO approval and host use the same receive authority when an override selects another payer',async t=>{
  const f=await fixture(t,[10,0]);
  const {home,profile}=await setup(t);
  for(const stream of [process.stdin,process.stderr]) {
    const saved=Object.getOwnPropertyDescriptor(stream,'isTTY');
    Object.defineProperty(stream,'isTTY',{configurable:true,value:true});
    t.after(()=>saved?Object.defineProperty(stream,'isTTY',saved):delete stream.isTTY);
  }
  const {saveWalletSelection}=await import('../dist/wallet-preferences.js');
  const {executeWalletRequest}=await import('../dist/wallet-host.js');
  const {earningWalletEnvironment}=await import('../dist/earning-wallet.js');
  const {managedWalletEnvironment}=await import('../dist/wallet-home.js');
  const {identity}=await f.app.call('wallet_status');
  const wallet={asset,network,directory:f.directory,address:f.addresses[0].address,index:0};
  const access={address:wallet.address,index:0,network,fingerprint:identity.fingerprint,externalTransfers:true};
  await saveWalletSelection(home,{attoDirectory:f.directory,attoAccess:access});
  const env={MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR:join(home,'override')};
  const review=await localReview({home,env,profile,asset},wallet);
  assert.equal(review.destination.receive,true);
  assert.equal(review.destination.access.marketplacePayments,false);
  await saveEarningWallet({home,profile},review,{enabled:true,terminalConfirmed:true});
  const target=earningWalletEnvironment(managedWalletEnvironment(home,env),profile,asset,wallet.address);
  const read=()=>executeWalletRequest({asset,operation:'identity.list',input:{}},target);
  assert.equal((await read()).permissions.receive,true);
  await saveWalletSelection(home,{attoAccess:{...access,externalTransfers:false}});
  assert.equal((await read()).permissions.receive,false);

  // An explicit directory without --index selects index zero, even when the saved payer uses index one.
  await saveWalletSelection(home,{attoAccess:{...access,index:1,address:f.addresses[1].address}});
  const {walletSource}=await import('../dist/earnings-review.js');
  const chosen=await walletSource({home,env,profile,asset},{network},{directory:f.directory,replace:false},
    async()=>assert.fail('explicit directory should not prompt'));
  assert.deepEqual(chosen.wallet,wallet);
});

test('Marketplace payment access requires both scopes and a selected, spendable wallet',async()=>{
  const {paymentAccess}=await import('../dist/earning-readiness.js');
  for(const apiScopes of [[],['payments:read'],['payments:write'],['payments:read','payments:write']]) {
    const profile={authMode:'scoped-api-key',apiKey:'fixture',apiScopes};
    assert.deepEqual(paymentAccess(profile,true,true),{nativeSpending:true,marketplacePayments:apiScopes.length===2});
  }
  const controller={authMode:'controller-session'};
  assert.equal(paymentAccess(controller,true,true).marketplacePayments,true);
  assert.equal(paymentAccess(controller,false,true).marketplacePayments,false);
  assert.equal(paymentAccess(controller,true,false).marketplacePayments,false);
});
