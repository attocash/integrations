import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { addressFromPublicKey, addressPublicKey, approveNanoWalletPolicy, derivePrivateKey, loadConfiguration,
  NanoRpcClient, NanoStateBlock, provisionNanoWallet, publicKey, reviewNanoReceiveGrant, setNanoReceiveGrant,
  upperHex, validWork, ZERO_HASH } from '@attocash/atto-marketplace-nano-adapter';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { executeWalletRequest } from '../dist/wallet-host.js';

const network = 'nano:dev', origin = 'http://localhost:8080', audience = 'marketplace';
const limits = {maxPaymentAtomic:'100', rolling24hAtomic:'100'};
const otherKey = Buffer.alloc(32,2), other = addressFromPublicKey(publicKey(otherKey));

async function wallet(t, externalTransfers = false) {
  const dataDir = await mkdtemp(join(tmpdir(), 'nano-wallet-host-'));
  t.after(() => rm(dataDir, {recursive:true,force:true}));
  await mkdir(join(dataDir,'keys'), {mode:0o700});
  const seedFile = join(dataDir,'keys','seed.hex'), seed = Buffer.alloc(32,1);
  await writeFile(seedFile, seed.toString('hex'), {mode:0o600});
  const {address,configurationPath} = await provisionNanoWallet({dataDir, seedFile, network, derivationIndex:1,
    origin, audience, rpcUrl:'http://localhost:1', grants:{externalTransfers}, limits, terminalConfirmed:true});
  const env = {MARKETPLACE_MCP_NANO_WALLET_DATA_DIR:dataDir};
  const earning = {...env,MARKETPLACE_MCP_EARNING_WALLET:JSON.stringify({asset:'XNO',address,index:1,network,origin,audience})};
  const call = (operation,input = {},selected = env) => executeWalletRequest({asset:'XNO',operation,input},selected);
  const grant = enabled => setNanoReceiveGrant({directory:dataDir,address,index:1,network,enabled,terminalConfirmed:true});
  return {dataDir,address,configurationPath,seedFile,key:derivePrivateKey(seed,1),earning,call,grant};
}

test('ordinary Nano preflight repairs only interrupted publication and earnings inspection leaves both links intact', async t => {
  // Given a recognized temporary hardlink left after wallet.json was published.
  const f = await wallet(t,true);
  const temporary = join(f.dataDir,'.nano-' + 'a'.repeat(32) + '.tmp');
  await link(f.configurationPath,temporary);
  // When earnings inspection encounters the unfinished publication, it leaves repair to ordinary preflight.
  await assert.rejects(f.call('identity.list',{},f.earning),{code:'WALLET_SETUP_REQUIRED'});
  await assert.rejects(f.call('balance.get',{network},f.earning),{code:'WALLET_SETUP_REQUIRED'});
  assert.equal((await stat(temporary)).nlink,2);
  const identity = await f.call('identity.list');
  // Then only the recognized pair is repaired. An unrelated hardlink is still rejected.
  assert.equal(identity.address,f.address);
  assert.equal((await stat(f.configurationPath)).nlink,1);
  const unrelated = join(f.dataDir,'unrelated');
  await link(f.configurationPath,unrelated);
  await assert.rejects(f.call('identity.list'),{code:'WALLET_SETUP_REQUIRED'});
  assert.equal((await stat(unrelated)).nlink,2);
});

function chain(t, snapshot) {
  const blocks = new Map();
  const confirm = (block,subtype) => blocks.set(block.hash,{block,blockAccount:block.account,subtype,confirmed:true});
  const rpc = NanoRpcClient.prototype;
  t.mock.method(rpc,'requirePinnedNetwork',async () => {});
  t.mock.method(rpc,'accountSnapshotOrNotFound',async () => snapshot);
  t.mock.method(rpc,'blockInfo',async hash => blocks.get(hash) ?? null);
  const work = t.mock.method(rpc,'generateWork',async (root,epoch,receive = false) => {
    for (let nonce = 0; ; nonce++) {
      const value = nonce.toString(16).padStart(16,'0');
      if (validWork(network,epoch,receive,root,value)) return value;
    }
  });
  const publish = t.mock.method(rpc,'process',async () => { throw Error('lost acknowledgement'); });
  return {confirm,work,publish};
}

test('a hot receive journal leaves Nano preflight, balance and signed transfer recovery available', async t => {
  // Given an unacknowledged SEND and a receive-only wallet after payment access is removed.
  const f = await wallet(t,true);
  const head = NanoStateBlock.signed(f.key,'A'.repeat(64),f.address,100n,ZERO_HASH,'0'.repeat(16));
  const {confirm,publish} = chain(t,{frontier:head.hash,confirmedFrontier:head.hash,balance:100n,confirmedBalance:100n,
    representative:f.address,confirmedRepresentative:f.address,epoch:2});
  confirm(head,'change');
  const requestId = randomUUID();
  const pending = await f.call('transfer.send',{network,requestId,destination:other,amountAtomic:'10'});
  assert.equal(pending.state,'PENDING');
  confirm(publish.mock.calls[0].arguments[0],'send');
  await approveNanoWalletPolicy({dataDir:f.dataDir,grants:{externalTransfers:false,controllerPurposes:[]},limits,terminalConfirmed:true});
  f.grant(true);
  assert.equal((await f.call('identity.list')).permissions.receive,true);
  // When a writer exits after dirty pages spill but before committing the grant update.
  const database = join(f.dataDir,'receive.sqlite3'), journal = database + '-journal';
  execFileSync(process.execPath,['--input-type=module','-e',`
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA cache_size=1; BEGIN IMMEDIATE; UPDATE receive_grant SET binding=zeroblob(131072)');
    process.exit(0);
  `,database]);
  const before = await readFile(journal);
  // Then reads and recovery still work. No fresh signature or journal repair is allowed from the host.
  assert.deepEqual((await f.call('identity.list')).permissions,{externalTransfers:false,receive:false});
  assert.equal((await f.call('balance.get',{network})).balanceAtomic,'100');
  assert.deepEqual(await f.call('transfer.status',{requestId}),{...pending,state:'SETTLED'});
  await assert.rejects(f.call('receive',{network,hash:'AB'.repeat(32)},f.earning),{code:'PERMISSION_DENIED'});
  assert.equal(publish.mock.callCount(),1);
  assert.deepEqual(await readFile(journal),before);
  // Terminal review lets SQLite recover the previously committed grant before revocation.
  assert.equal(reviewNanoReceiveGrant(f.dataDir,loadConfiguration(f.dataDir)),true);
  assert.equal((await f.call('identity.list')).permissions.receive,true);
  f.grant(false);
  assert.equal((await f.call('identity.list')).permissions.receive,false);
});

test('the Nano host can observe a signed OPEN after revocation without signing or rebroadcasting', async t => {
  // Given an unopened receive-only account with one confirmed incoming SEND.
  const f = await wallet(t);
  f.grant(true);
  const {confirm,work,publish} = chain(t,null);
  const previous = NanoStateBlock.signed(otherKey,'B'.repeat(64),other,100n,ZERO_HASH,'0'.repeat(16));
  const send = NanoStateBlock.signed(otherKey,previous.hash,other,90n,upperHex(addressPublicKey(f.address)),'0'.repeat(16));
  confirm(previous,'change');
  confirm(send,'send');
  t.mock.method(NanoRpcClient.prototype,'receivableExists',async hash => hash === send.hash);
  const receive = hash => f.call('receive',{network,hash},f.earning);
  // When acknowledgement is lost and the grant is revoked before a fresh host can see chain evidence.
  const pending = await receive(send.hash);
  assert.equal(pending.state,'PENDING');
  await rm(join(f.dataDir,'keys'), {recursive:true});
  f.grant(false);
  assert.deepEqual(await receive(send.hash),pending);
  const [block,subtype] = publish.mock.calls[0].arguments;
  assert.equal(subtype,'open');
  assert.equal(block.hash,pending.hash);
  confirm(block,subtype);
  // Then the exact candidate settles without a key, a second publication or a new receive.
  assert.deepEqual(await receive(send.hash),{...pending,state:'SETTLED'});
  await assert.rejects(receive('CD'.repeat(32)),{code:'PERMISSION_DENIED'});
  assert.equal(publish.mock.callCount(),1);
  assert.equal(work.mock.callCount(),1);
});

test('Nano recipient reads avoid journal creation and revoke detects a disappeared grant',async t=>{
  const f=await wallet(t);
  chain(t,null);
  t.mock.method(NanoRpcClient.prototype,'receivable',async()=>[]);
  const before=await readdir(f.dataDir);
  assert.equal((await f.call('balance.get',{network},f.earning)).balanceAtomic,'0');
  assert.deepEqual((await f.call('receivable.list',{network,limit:10},f.earning)).items,[]);
  assert.deepEqual(await readdir(f.dataDir),before);
  f.grant(true);
  const config=loadConfiguration(f.dataDir);
  await rm(join(f.dataDir,'receive.sqlite3'));
  assert.throws(()=>setNanoReceiveGrant({directory:f.dataDir,address:f.address,index:1,network,enabled:false,
    expected:{config,receive:true},terminalConfirmed:true}),{code:'WALLET_CONFIGURATION_CHANGED'});
});
