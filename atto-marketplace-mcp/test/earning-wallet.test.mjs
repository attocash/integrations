import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { provisionNanoWallet } from '@attocash/atto-marketplace-nano-adapter';
import { fixture } from '../../atto-cli/test/support/payments.mjs';
import { tmpdir } from '../../test/support/temporary-directory.mjs';

const directory = process.env.ATTO_TEST_MARKETPLACE_MCP_PACKAGE_DIR ?? join(import.meta.dirname, '..');
const source = name => import(pathToFileURL(join(directory, 'dist', name + '.js')));
const { earningWalletEnvironment, readEarningWallet, saveEarningWallet: commit } = await source('earning-wallet');
const { readWalletSelection, saveWalletSelection } = await source('wallet-preferences');
const { localReview } = await source('earnings-review');
async function saveEarningWallet(home,profile,wallet,enabled,confirmed) {
  const review = await localReview({home,profile,asset:wallet.asset,env:{}},wallet);
  return commit({home,profile},review,{enabled,terminalConfirmed:confirmed});
}
const { callWallet } = await source('wallet-process');
const { executeWalletRequest } = await source('wallet-host');
const profile = { id:'main', accountId:randomUUID(), origin:'http://localhost:8080', audience:'marketplace' };
const identity = asset => ({asset,operation:'identity.list',input:{}});
const receiveOnly = {externalTransfers:false,receive:true};

function terminal(t) {
  for (const stream of [process.stdin, process.stderr]) {
    const descriptor = Object.getOwnPropertyDescriptor(stream,'isTTY');
    Object.defineProperty(stream,'isTTY',{configurable:true,value:true});
    t.after(() => descriptor ? Object.defineProperty(stream,'isTTY',descriptor) : delete stream.isTTY);
  }
}

test('earnings keep the original payer and previous recipients scoped to the reviewed Marketplace profile', async t => {
  terminal(t);
  const home = await mkdtemp(join(tmpdir(),'marketplace-earning-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  assert.equal(readEarningWallet(home,profile,'XNO'),undefined);
  assert.deepEqual(await readdir(home),[]);
  const seedFile = join(home,'seed.hex');
  await writeFile(seedFile,'51'.repeat(32),{mode:0o600});
  async function wallet(index) {
    const directory = join(home,String(index)), network = 'nano:dev';
    const {address} = await provisionNanoWallet({dataDir:directory,seedFile,derivationIndex:index,network,
      rpcUrl:'http://localhost:1',origin:profile.origin,audience:profile.audience,terminalConfirmed:true,
      grants:{externalTransfers:index === 0}});
    return {asset:'XNO',directory,network,address,index};
  }
  const payer = await wallet(0), first = await wallet(1), next = await wallet(2);
  const env = {MARKETPLACE_MCP_HOME:home,MARKETPLACE_MCP_NANO_WALLET_DATA_DIR:payer.directory};
  const earning = address => earningWalletEnvironment(env,profile,'XNO',address);
  const saved = await saveWalletSelection(home,{nanoDirectory:payer.directory});
  const ordinary = await executeWalletRequest(identity('XNO'),earning());
  assert.equal(ordinary.address,payer.address);
  assert.deepEqual(ordinary.permissions,{externalTransfers:true,receive:true});
  await assert.rejects(saveEarningWallet(home,profile,first,true,false),{code:'TERMINAL_REQUIRED'});
  await assert.rejects(saveEarningWallet(home,profile,{...first,index:2},true,true),{code:'WALLET_CONFIGURATION_CHANGED'});
  assert.equal(readEarningWallet(home,profile,'XNO'),undefined);
  const stale = await localReview({home,profile,asset:'XNO',env:{}},next);
  await saveEarningWallet(home,profile,first,true,true);
  await assert.rejects(commit({home,profile},stale,{enabled:true,terminalConfirmed:true}),{code:'WALLET_CONFIGURATION_CHANGED'});
  assert.equal(readEarningWallet(home,profile,'XNO').address,first.address);
  await saveEarningWallet(home,profile,next,true,true);
  assert.deepEqual(readEarningWallet(home,profile,'XNO'),next);
  assert.deepEqual(readEarningWallet(home,profile,'XNO',first.address),first);
  assert.equal(readEarningWallet(home,profile,'ATTO'),undefined);
  for (const change of [{origin:'https://example.com'},{id:'other'},{accountId:randomUUID()}]) {
    assert.equal(readEarningWallet(home,{...profile,...change},'XNO'),undefined);
    assert.equal(readEarningWallet(home,{...profile,...change},'XNO',first.address),undefined);
  }
  const historical = earning(first.address);
  await assert.rejects(callWallet({...historical,MARKETPLACE_MCP_WALLET_HOST_COMMAND:join(home,'custom')},identity('XNO')),
    {code:'WALLET_SETUP_REQUIRED'});
  const database = join(home,'profiles.sqlite'), before = await readFile(database);
  const files = await readdir(first.directory);
  const {directory:ignored, ...publicFirst} = first;
  assert.deepEqual(await executeWalletRequest(identity('XNO'),historical),{...publicFirst,permissions:receiveOnly});
  assert.deepEqual(await readFile(database),before);
  assert.deepEqual(await readdir(first.directory),files);
  const receive = {asset:'XNO',operation:'receive',input:{hash:'AA'.repeat(32),network:first.network}};
  await assert.rejects(executeWalletRequest(receive,{...historical,MARKETPLACE_MCP_NANO_WALLET_DATA_DIR:payer.directory}),
    {code:'WALLET_SETUP_REQUIRED'});
  const unknown = await wallet(3);
  await assert.rejects(executeWalletRequest(receive,earning(unknown.address)),{code:'WALLET_SETUP_REQUIRED'});
  const foreign = earningWalletEnvironment(env,{...profile,origin:'https://example.com'},'XNO',payer.address);
  await assert.rejects(executeWalletRequest(receive,foreign),{code:'WALLET_SETUP_REQUIRED'});
  assert.equal((await executeWalletRequest(identity('XNO'),earning(payer.address))).address,payer.address);
  for (const operation of ['transfer.send','payment.prepare','payment.relay.check','payment.reauthorization.check','controller.sign']) {
    const request = {asset:'XNO',operation,input:{}};
    await assert.rejects(executeWalletRequest(request,earning(payer.address)),{code:'PERMISSION_DENIED'});
    await assert.rejects(callWallet(historical,request),{code:'PERMISSION_DENIED'});
  }
  if (process.platform !== 'win32') await chmod(next.directory,0o755);
  await saveEarningWallet(home,profile,first,false,true);
  if (process.platform !== 'win32') await chmod(next.directory,0o700);
  assert.deepEqual(readEarningWallet(home,profile,'XNO'),next);
  await assert.rejects(executeWalletRequest(receive,historical),{code:'PERMISSION_DENIED'});
  assert.deepEqual((await executeWalletRequest(identity('XNO'),earning())).permissions,receiveOnly);
  assert.deepEqual(await executeWalletRequest(identity('XNO'),env),ordinary);
  assert.deepEqual(readWalletSelection(home),saved);
  await saveWalletSelection(home,saved);
  assert.deepEqual(readEarningWallet(home,profile,'XNO'),next);
  assert.equal((await executeWalletRequest(identity('XNO'),historical)).permissions.receive,false);
  await rm(next.directory,{recursive:true});
  assert.deepEqual(readEarningWallet(home,profile,'XNO'),next);
  assert.throws(()=>earning(),{code:'WALLET_SETUP_REQUIRED'});
  await saveEarningWallet(home,profile,first,true,true);
  assert.deepEqual(readEarningWallet(home,profile,'XNO'),first);
});

test('the private ATTO host receives only at the separately approved index and leaves the payer unchanged',
  {timeout:30000,skip:process.platform !== 'linux' && 'Uses a disposable secret-tool fixture.'}, async t => {
    // Given a receive-only wallet at an index outside the payer pool.
    terminal(t);
    const f = await fixture(t,[10,0]);
    const incoming = await f.app.call('send',{index:0,destination:f.addresses[1].address,amount:'1',unit:'RAW',requestId:'earnings'});
    await f.approve({indexes:[0],consolidate:false},'read-only');
    const home = join(f.directory,'marketplace'), bin = join(f.directory,'bin');
    await mkdir(home,{mode:0o700});
    await mkdir(bin,{mode:0o700});
    const secret = join(bin,'credential');
    await writeFile(secret,f.mnemonic(),{mode:0o600});
    await writeFile(join(bin,'secret-tool'),'#!/bin/sh\n[ "$1" = lookup ] || exit 2\ncat "$ATTO_TEST_PHRASE_FILE"\n',{mode:0o700});
    const env = {PATH:bin+':'+process.env.PATH,ATTO_TEST_PHRASE_FILE:secret,
      MARKETPLACE_MCP_HOME:home,MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR:f.directory};
    const network = 'atto:local', asset = 'ATTO';
    const status = await f.app.call('wallet_status',{});
    const payer = await saveWalletSelection(home,{attoDirectory:f.directory,attoAccess:{
      address:f.addresses[0].address,index:0,network,fingerprint:status.identity.fingerprint,externalTransfers:true}});
    const wallet = {asset,directory:f.directory,network,index:1,address:f.addresses[1].address};
    await saveEarningWallet(home,profile,wallet,true,true);
    const earnings = earningWalletEnvironment(env,profile,asset);
    const selected = await callWallet(earnings,identity(asset));
    assert.deepEqual(selected.permissions,receiveOnly);
    assert.equal(selected.index,1);
    assert.equal((await executeWalletRequest(identity(asset),env)).index,0);
    const receive = {asset,operation:'receive',input:{network,hash:incoming.hash}};
    await assert.rejects(callWallet(env,receive),{code:'PERMISSION_DENIED'});
    await assert.rejects(executeWalletRequest({...receive,input:{...receive.input,representative:f.recipient.address}},earnings),
      {code:'INVALID_REQUEST'});
    // When the node accepts the receive but loses the acknowledgement, then the operator revokes the grant.
    f.state.failPublication = 2;
    f.state.hideHashLookup = true;
    const pending = await callWallet(earnings,receive);
    assert.equal(pending.state,'PENDING');
    await saveEarningWallet(home,profile,wallet,false,true);
    await rm(secret);
    assert.deepEqual(await callWallet(earnings,receive),pending);
    f.state.hideHashLookup = false;
    const received = await callWallet(earnings,receive);
    // Then the host recovers only the original signed candidate without a key or another publication.
    assert.equal(received.state,'SETTLED');
    assert.equal(received.hash,pending.hash);
    assert.equal(received.sendHash,incoming.hash);
    assert.equal(received.address,wallet.address);
    assert.equal(received.amountAtomic,'1');
    assert.equal(f.state.publicationAttempts.length,2);
    assert.deepEqual(readWalletSelection(home),payer);
    assert.deepEqual(await callWallet(earnings,receive),received);
    const fresh = {...receive,input:{network,hash:'AB'.repeat(32)}};
    await assert.rejects(callWallet(earnings,fresh),{code:'PERMISSION_DENIED'});
    await f.approve({indexes:[0],consolidate:false},'spend');
    assert.equal((await executeWalletRequest(identity(asset),env)).permissions.receive,true);
    assert.equal((await executeWalletRequest(identity(asset),earnings)).permissions.receive,false);
    await assert.rejects(executeWalletRequest(fresh,earnings),{code:'PERMISSION_DENIED'});
    assert.equal(f.state.publicationAttempts.length,2);
  });

test('uninitialized ATTO recipient reads never create wallet state',async t=>{
  const home=await mkdtemp(join(tmpdir(),'uninitialized-earning-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const env=earningWalletEnvironment({MARKETPLACE_MCP_HOME:home,MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR:home},profile,'ATTO');
  for(const operation of ['identity.list','balance.get','receivable.list']){
    await assert.rejects(executeWalletRequest({asset:'ATTO',operation,input:{network:'atto:live'}},env),{code:'WALLET_SETUP_REQUIRED'});
  }
  assert.deepEqual(await readdir(home),[]);
});
