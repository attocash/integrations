import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { AttoApplication } from '../../atto-cli/dist/application/app.js';
import { OsSecretStore } from '../../atto-cli/dist/storage/secrets.js';
import { inspectMarketplaceWalletSetup } from '@attocash/cli/internal-marketplace';
import { approveNanoWalletPolicy, loadConfiguration, provisionNanoWallet, verifyNanoMessage } from '@attocash/atto-marketplace-nano-adapter';
import { validAttoProof } from '../dist/atto-proof.js';
import { runGuidedSetup } from '../dist/guided-setup.js';
import { prepareNanoWalletInteractive } from '../dist/nano-setup.js';
import { runEarnings } from '../dist/earnings.js';
import { readEarningWallet } from '../dist/earning-wallet.js';
import { MarketplaceProfileStore } from '../dist/profile-store.js';
import { readWalletSelection, saveWalletSelection } from '../dist/wallet-preferences.js';

const phrase = 'abandon '.repeat(23)+'art';
const origin = 'https://earnings.example', audience = 'urn:marketplace:agent-api:fixture';

async function fixture(t, asset = 'ATTO') {
  const home = await mkdtemp(join(tmpdir(),'earnings-test-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  for (const stream of [process.stdin, process.stderr]) {
    const saved = Object.getOwnPropertyDescriptor(stream,'isTTY');
    Object.defineProperty(stream,'isTTY',{configurable:true,value:true});
    t.after(() => saved ? Object.defineProperty(stream,'isTTY',saved) : delete stream.isTTY);
  }
  const attoDirectory = join(home,'existing-atto'), nanoDirectory = join(home,'existing-nano');
  const app = new AttoApplication({directory:attoDirectory,secrets:{get:async()=>phrase,set:async()=>{}}});
  let atto;
  try { await app.createWallet(phrase); atto = app.store.get('identity').address; }
  finally { await app.close(); }
  const seedFile = join(home,'nano-seed.hex');
  await writeFile(seedFile,'11'.repeat(32)+'\n',{mode:0o600});
  await provisionNanoWallet({dataDir:nanoDirectory,seedFile,derivationIndex:7,network:'nano:dev',rpcUrl:'http://localhost:17076',
    origin,audience,terminalConfirmed:true,grants:{externalTransfers:false,controllerPurposes:[]},
    limits:{maxPaymentAtomic:'0',rolling24hAtomic:'0'}});
  const nano = loadConfiguration(nanoDirectory).sourceAddress;
  const controller = asset === 'ATTO' ? nano : atto;
  const store = await MarketplaceProfileStore.open(home);
  let profile;
  try {
    store.createProfile({id:'worker',origin,audience,accountId:randomUUID(),identityId:randomUUID(),agentId:randomUUID(),
      controllerNetwork:asset === 'ATTO' ? 'NANO':'ATTO',controllerAddress:controller,controllerIndex:asset === 'ATTO'?7:0,
      authMode:'controller-session',accessToken:'fixture-access',accessExpiresAt:Date.now()+3_600_000,
      refreshToken:'fixture-refresh',refreshExpiresAt:Date.now()+7_200_000});
    profile = store.getProfile('worker');
  } finally { store.close(); }
  const selection = await saveWalletSelection(home,asset === 'ATTO' ? {nanoDirectory} : {attoDirectory});
  const directory = asset === 'ATTO' ? attoDirectory : nanoDirectory;
  const address = asset === 'ATTO' ? atto : nano;
  const network = asset === 'ATTO' ? 'atto:live' : 'nano:dev';
  const state = {route:{asset,network,revision:0,source:'NONE',changesEnabled:true},prepare:[],complete:[],calls:[],
    prompts:[],errors:'',keys:0};
  const get = OsSecretStore.prototype.get, fetch = globalThis.fetch;
  OsSecretStore.prototype.get = async () => { state.keys++; return phrase; };
  t.after(() => { OsSecretStore.prototype.get=get; globalThis.fetch=fetch; });

  function proof(signer,purpose,binding) {
    const id = randomUUID(), issuedAt = new Date(Date.now()-1000).toISOString(), expiresAt = new Date(Date.now()+120_000).toISOString();
    const nano = signer.startsWith('nano_');
    const message = [`${nano?'Nano ':''}Marketplace Agent Controller Proof v1`,`Audience: ${audience}`,
      `Network: ${nano?'nano:dev':'live'}`,`Address: ${signer}`,`Purpose: ${purpose}`,`Request ID: ${id}`,
      `Binding Hash: ${binding}`,`Nonce: ${'a'.repeat(64)}`,`Issued At: ${issuedAt}`,`Expiration Time: ${expiresAt}`].join('\n');
    return {challengeId:id,issuedAt,expiresAt,message};
  }
  async function verify(signer,message,signature) {
    return signer.startsWith('nano_') ? verifyNanoMessage({address:signer,message,signature}) : validAttoProof(signer,message,signature);
  }
  const base = `${origin}/v1/account/payouts/${asset}`;
  globalThis.fetch = async (url,options) => {
    const path = String(url);
    state.calls.push(path);
    assert.equal(options.headers.authorization,'Bearer fixture-access');
    if (path === base) return state.http === 404 ? new Response('<html>Missing</html>',{status:404}) : Response.json(state.route,{status:state.http ?? 200});
    const body = JSON.parse(options.body);
    if (path === base+'/changes') {
      state.prepare.push(body);
      if (state.lostPreparation) {
        state.lostPreparation = false;
        throw new Error('lost preparation response');
      }
      const old = state.route;
      assert.equal(body.expectedRevision,old.revision);
      const binding = createHash('sha256').update(['marketplace-payout-v1',profile.accountId,profile.identityId,body.requestId,
        body.address?'SET':'CLEAR',asset,network,String(old.revision),old.address??'',body.address??'',body.address??old.fallbackAddress??''].join('\n')).digest('hex');
      state.issued = {changeId:body.requestId,authorizingProof:proof(controller,'payout authorizer',binding),
        ...(body.address && {destinationProof:proof(body.address,'payout destination',state.tamper?'0'.repeat(64):binding)})};
      return Response.json(state.issued);
    }
    const change = state.prepare.at(-1);
    assert.equal(path,base+'/changes/'+change.requestId+'/complete');
    state.complete.push(body);
    assert.equal(body.authorizingMessage,state.issued.authorizingProof.message);
    assert.ok(await verify(controller,body.authorizingMessage,body.authorizingSignature));
    if (change.address) {
      assert.equal(body.destinationMessage,state.issued.destinationProof.message);
      assert.ok(await verify(change.address,body.destinationMessage,body.destinationSignature));
    } else assert.deepEqual(Object.keys(body).sort(),['authorizingMessage','authorizingSignature']);
    if (state.rejected) return Response.json({error:state.rejected},{status:401});
    if (state.beforeCommitFailure) throw new Error('dropped before commit');
    if (state.outcome?.id !== change.requestId) {
      const effective = change.address ?? state.route.fallbackAddress ?? null;
      state.route = {...state.route,revision:state.route.revision+1,address:effective,source:change.address?'EXPLICIT':effective?'CONTROLLER':'NONE'};
      state.outcome = {id:change.requestId,route:state.route};
    }
    if (state.lost) { state.lost = false; throw new Error('lost response'); }
    return Response.json(state.outcome.route);
  };
  async function run(command, flags=[], approve=()=> 'APPROVE', env={}) {
    const out = process.stdout.write, err = process.stderr.write;
    let output = '';
    process.stdout.write = (chunk,...rest) => {if (typeof chunk !== 'string') return out.call(process.stdout,chunk,...rest); output += chunk; return true;};
    process.stderr.write = (chunk,...rest) => {if (typeof chunk !== 'string') return err.call(process.stderr,chunk,...rest); state.errors += chunk; return true;};
    try {
      if (command === 'guided') await runGuidedSetup(['--home',home,'--profile','worker','--json'],env,async()=>assert.fail('unexpected setup'));
      else await runEarnings([command,'--asset',asset,'--profile','worker','--home',home,'--json',...flags],env,async question => {
        state.prompts.push(question);
        return approve(question);
      });
      return JSON.parse(output.trim());
    } finally { process.stdout.write=out; process.stderr.write=err; }
  }
  const snapshot = () => inspectMarketplaceWalletSetup({directory:attoDirectory,index:0});
  return {state,run,directory,address,profile,home,selection,snapshot,nanoDirectory,selected:()=>readEarningWallet(home,profile,asset)};
}

for (const asset of ['ATTO','XNO']) test(`${asset} earnings uses one exact review, keeps the other login and payer, and replays a lost completion after expiry`,async t => {
  const f = await fixture(t,asset);
  const {state: s} = f;
  const native = await f.snapshot(), nano = loadConfiguration(f.nanoDirectory);
  s.lost = true;
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory],question=>{
    assert.ok(question.includes(s.issued.authorizingProof.message));
    assert.ok(question.includes(s.issued.destinationProof.message));
    assert.ok(question.includes(f.profile.accountId));
    assert.equal(f.selected(),undefined);
    assert.equal(s.keys,0);
    return 'APPROVE';
  }),{code:'MARKETPLACE_UNAVAILABLE'});
  assert.match(s.errors,/Local receiving was saved/);
  assert.match(s.errors,/Retry change/);
  assert.equal(f.selected().address,f.address);
  assert.equal(s.prompts.length,1);
  assert.equal(s.complete.length,1);
  const keys = s.keys;
  const now = Date.now;
  Date.now = () => now()+600_000;
  try {
    const result = await f.run('setup');
    assert.equal(result.status,'configured');
    assert.equal(result.recovered,true);
    assert.equal(result.payout.address,f.address);
    assert.doesNotMatch(JSON.stringify(result),/signature|fixture-access/i);
  } finally { Date.now=now; }
  assert.equal(s.keys,keys);
  assert.equal(s.prepare.length,1);
  assert.equal(s.complete.length,2);
  assert.deepEqual(s.complete[0],s.complete[1]);
  assert.equal((await f.run('setup')).status,'ready');
  assert.equal((await f.run('status')).local.permissions.externalTransfers,false);
  assert.equal(s.prompts.length,1);
  assert.deepEqual(readWalletSelection(f.home),f.selection);
  const store = await MarketplaceProfileStore.open(f.home);
  try { assert.deepEqual(store.getProfile('worker'),f.profile); } finally { store.close(); }
  assert.deepEqual(loadConfiguration(f.nanoDirectory),nano);
  assert.deepEqual(await f.snapshot(),{...native,receiveIndexes:asset==='ATTO'?[0]:[]});
  const calls = s.calls.length;
  assert.equal((await f.run('revoke')).receive,false);
  assert.equal(s.calls.length,calls);
  assert.equal((await f.run('status')).status,'receive-approval-required');
  assert.equal((await f.run('setup')).status,'ready');
  assert.equal(s.prepare.length,1);
  assert.equal(s.complete.length,2);
});

test('unsupported, paused and unauthorized servers stop before wallet setup or proofs',async t=>{
  const f = await fixture(t);
  const initial = await f.snapshot();
  for (const [status,code] of [[404,'PAYOUT_UNSUPPORTED'],[403,'AUTHORIZATION_DENIED'],[503,'MARKETPLACE_HTTP'],[200,'PAYOUT_PAUSED']]) {
    f.state.http=status;
    f.state.route.changesEnabled=false;
    await assert.rejects(f.run('setup'),{code});
  }
  assert.equal(f.state.prompts.length,0);
  assert.deepEqual(await f.snapshot(),initial);
  assert.equal(f.selected(),undefined);
  assert.deepEqual(readWalletSelection(f.home),f.selection);
  assert.equal(f.state.prepare.length,0);
});

test('tampered destination and stale controller permissions cannot grant access or submit proofs',async t=>{
  const f = await fixture(t);
  f.state.tamper=true;
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory]),{code:'APPROVAL_BINDING'});
  assert.equal(f.state.prompts.length,0);
  f.state.tamper=false;
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory],async()=>{
    const current=loadConfiguration(f.nanoDirectory);
    await approveNanoWalletPolicy({dataDir:f.nanoDirectory,grants:current.grants,
      limits:{maxPaymentAtomic:'1',rolling24hAtomic:'10'},terminalConfirmed:true});
    return 'APPROVE';
  }),{code:'WALLET_CONFIGURATION_CHANGED'});
  assert.equal(f.selected(),undefined);
  assert.equal(f.state.complete.length,0);
  assert.equal(f.state.keys,0);
  assert.deepEqual((await f.snapshot()).receiveIndexes,[]);
});

test('a damaged earnings selection stops replacement before prompting for a recovery wallet',async t=>{
  // Given a stored earnings selection with an invalid schema.
  const f = await fixture(t);
  const db = MarketplaceProfileStore.openWalletPreferences(f.home,false);
  try { db.exec('CREATE TABLE earning_wallets (invalid TEXT)'); }
  finally { db.close(); }

  // When the operator asks to replace the wallet.
  await assert.rejects(f.run('setup',['--replace'],()=>assert.fail('unexpected wallet prompt')),{code:'WALLET_SETUP_REQUIRED'});

  // Then wallet recovery and payout preparation never start.
  assert.equal(f.state.prompts.length,0);
  assert.equal(f.state.keys,0);
  assert.deepEqual(f.state.prepare,[]);
});

test('a failed preparation keeps its request ID and wallet for the next setup',async t=>{
  // Given a setup interrupted before it could present either proof.
  const f = await fixture(t);
  f.state.lostPreparation = true;
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory]),{code:'MARKETPLACE_UNAVAILABLE'});
  assert.equal(f.state.prompts.length,0);
  assert.equal(f.selected(),undefined);

  // When the operator resumes without specifying the original directory.
  const result = await f.run('setup');

  // Then the same request succeeds with one approval and one completion.
  assert.equal(result.status,'configured');
  assert.equal(f.state.prepare.length,2);
  assert.deepEqual(f.state.prepare[1],f.state.prepare[0]);
  assert.equal(f.state.prompts.length,1);
  assert.equal(f.state.complete.length,1);
  assert.equal(f.selected().directory,f.directory);
});

test('unsigned approval resumes the same pair, and a revoked grant prevents a pending signed change taking effect',async t=>{
  const f = await fixture(t);
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory],()=> 'no'),{code:'APPROVAL_DECLINED'});
  assert.equal(f.selected(),undefined);
  f.state.beforeCommitFailure=true;
  await assert.rejects(f.run('setup'),{code:'MARKETPLACE_UNAVAILABLE'});
  assert.equal(f.state.prepare.length,1);
  assert.equal(f.state.prompts[0],f.state.prompts[1]);
  assert.equal((await f.run('revoke')).receive,false);
  f.state.beforeCommitFailure=false;
  await assert.rejects(f.run('setup'),{code:'WALLET_CONFIGURATION_CHANGED'});
  assert.equal(f.state.complete.length,1);
  assert.deepEqual((await f.snapshot()).receiveIndexes,[]);
});

test('clear needs only the authorizer, previews the fallback and works without the payout key',async t=>{
  const f = await fixture(t);
  f.state.route = {...f.state.route,address:f.address,source:'EXPLICIT',revision:4};
  await rm(f.directory,{recursive:true});
  await writeFile(join(f.nanoDirectory,'receive.sqlite3'),'corrupt unrelated receive DB',{mode:0o600});
  const result = await f.run('clear',[],question=>{
    assert.match(question,/Resulting Address: none/);
    assert.match(question,/Purpose: payout authorizer/);
    assert.doesNotMatch(question,/Purpose: payout destination/);
    return 'APPROVE';
  });
  assert.equal(result.payout.source,'NONE');
  assert.equal(result.payout.revision,5);
  assert.equal(f.state.prepare[0].address,null);
  assert.equal(f.state.keys,0);
  assert.deepEqual(readWalletSelection(f.home),f.selection);
});

test('session rejection preserves the signed change until the service definitively rejects the proof',async t=>{
  const f = await fixture(t);
  f.state.rejected='invalid_credentials';
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory]),{code:'AUTHORIZATION_DENIED'});
  f.state.rejected='invalid_wallet_proof';
  await assert.rejects(f.run('setup'),{code:'PAYOUT_PROOF_REJECTED'});
  assert.deepEqual(f.state.complete[1],f.state.complete[0]);
  assert.equal(f.state.prompts.length,1);
  f.state.rejected=undefined;
  assert.equal((await f.run('setup')).status,'configured');
  assert.equal(f.state.prompts.length,2);
  assert.notEqual(f.state.prepare[0].requestId,f.state.prepare[1].requestId);
});

test('a later replacement stays effective after an interrupted completion, even when the old wallet is unavailable',async t=>{
  const f = await fixture(t);
  f.state.lost=true;
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory]),{code:'MARKETPLACE_UNAVAILABLE'});
  await rm(f.directory,{recursive:true});
  f.state.route = {...f.state.route,address:null,source:'NONE',revision:2};
  const recovered=await f.run('setup');
  assert.equal(recovered.status,'superseded');
  assert.equal(recovered.completed.address,f.address);
  assert.equal(recovered.payout.address,null);
  assert.equal(f.state.prepare.length,1);
  assert.deepEqual(f.state.complete[1],f.state.complete[0]);
});

test('the Nano recovery wizard provisions a receive-only wallet on the payout network without changing the Atto payer',async t=>{
  const f = await fixture(t,'XNO');
  const result = await f.run('setup',[],question=>question.startsWith('Nano wallet:')?'1':'APPROVE');
  assert.equal(result.status,'configured');
  assert.equal(f.state.prompts.length,2);
  assert.equal(f.selected().directory,join(f.home,'wallets','nano-earnings'));
  const {managedWalletEnvironment} = await import('../dist/wallet-home.js');
  const {executeWalletRequest} = await import('../dist/wallet-host.js');
  const ordinary = managedWalletEnvironment(f.home,{});
  assert.equal(readEarningWallet(f.home,{...f.profile,id:'another'},'XNO'),undefined);
  await assert.rejects(executeWalletRequest({asset:'XNO',operation:'identity.list',input:{}},ordinary),{code:'WALLET_SETUP_REQUIRED'});
  assert.deepEqual((await f.run('guided')).localRecipients.XNO,{address:result.payout.address,network:'nano:dev',receiving:'READY'});
  const wallet = loadConfiguration(f.selected().directory);
  assert.equal(wallet.network,'nano:dev');
  assert.equal(wallet.sourceAddress,result.payout.address);
  assert.equal(wallet.keySource.type,'shared-recovery');
  assert.deepEqual(wallet.grants,{externalTransfers:false,controllerPurposes:[]});
  assert.deepEqual(readWalletSelection(f.home),f.selection);
});

test('revocation reports receiving retained through a legacy zero-limit transfer grant',async t=>{
  const f = await fixture(t,'XNO');
  const current = loadConfiguration(f.nanoDirectory);
  await approveNanoWalletPolicy({dataDir:f.nanoDirectory,grants:{...current.grants,externalTransfers:true},
    limits:current.limits,terminalConfirmed:true});
  f.state.route = {...f.state.route,address:f.address,fallbackAddress:f.address,source:'CONTROLLER'};
  const result = await f.run('setup',['--wallet-dir',f.directory],question=>{
    assert.match(question,/Native Spending: false/);
    assert.doesNotMatch(question,/Purpose: payout/);
    return 'APPROVE';
  });
  assert.equal(result.status,'ready');
  assert.equal(f.state.prepare.length,0);
  const local = (await f.run('status')).local;
  assert.equal(local.explicitReceiveGrant,false);
  assert.equal(local.receiveViaTransfers,true);
  assert.equal(local.nativeSpending,false);
  const revoked = await f.run('revoke');
  assert.equal(revoked.receive,true);
  assert.match(revoked.notice,/still allow receiving/);
  assert.deepEqual(loadConfiguration(f.nanoDirectory).limits,current.limits);
  assert.deepEqual(readWalletSelection(f.home),f.selection);
});

test('replacement never submits another wallet’s interrupted change and an expired lost wallet can be retired',async t=>{
  const f = await fixture(t);
  f.state.beforeCommitFailure=true;
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory]),{code:'MARKETPLACE_UNAVAILABLE'});
  f.state.beforeCommitFailure=false;
  await rm(f.directory,{recursive:true});
  await assert.rejects(f.run('setup',['--replace']),{code:'PAYOUT_PENDING'});
  const now=Date.now;
  Date.now=()=>now()+600_000;
  try {
    await assert.rejects(f.run('setup',['--replace'],()=>{throw new Error('choose a new wallet');}), /choose a new wallet/);
  } finally { Date.now=now; }
  assert.equal(f.state.complete.length,1);
  assert.equal(f.state.route.revision,0);
});

test('clearing an override uses the restored payer without converting its legacy rights to an explicit grant',async t=>{
  const f = await fixture(t,'XNO');
  const current = loadConfiguration(f.nanoDirectory);
  await approveNanoWalletPolicy({dataDir:f.nanoDirectory,grants:{...current.grants,externalTransfers:true},
    limits:current.limits,terminalConfirmed:true});
  await saveWalletSelection(f.home,{nanoDirectory:f.nanoDirectory});
  const other = join(f.home,'other');
  await provisionNanoWallet({dataDir:other,seedFile:join(f.home,'nano-seed.hex'),derivationIndex:8,network:'nano:dev',
    rpcUrl:current.rpcUrl,origin,audience,terminalConfirmed:true,grants:{externalTransfers:false,controllerPurposes:[]}});
  f.state.route = {...f.state.route,address:f.address,fallbackAddress:f.address,source:'CONTROLLER'};
  assert.equal((await f.run('setup',['--wallet-dir',other])).status,'configured');
  assert.equal((await f.run('clear')).payout.address,f.address);
  assert.equal((await f.run('status')).local.address,f.address);
  assert.equal((await f.run('setup',[],()=>assert.fail('restored wallet already receives'))).status,'ready');
  await approveNanoWalletPolicy({dataDir:f.nanoDirectory,grants:current.grants,limits:current.limits,terminalConfirmed:true});
  assert.equal((await f.run('status')).local.permissions.receive,false);
});

test('revoking with an unselected default wallet does not require opening its keys',async t=>{
  const f=await fixture(t);
  const {mkdir,rename}=await import('node:fs/promises');
  await mkdir(join(f.home,'wallets'),{mode:0o700});
  await rename(f.directory,join(f.home,'wallets','atto'));
  assert.equal((await f.run('revoke')).status,'no-separate-earnings-wallet');
  assert.equal(f.state.keys,0);
});

test('revocation rechecks the historical address even when the current selection is unchanged',async t=>{
  // Given a grant for a previously selected wallet.
  const f = await fixture(t);
  await f.run('setup',['--wallet-dir',f.directory]);
  const db = MarketplaceProfileStore.openWalletPreferences(f.home,false);
  try {
    db.exec('UPDATE earning_wallets SET selected=0');

    // When the historical address disappears during approval.
    await assert.rejects(f.run('revoke',['--address',f.address],()=>{
      db.exec('DELETE FROM earning_wallets');
      return 'APPROVE';
    }),{code:'WALLET_CONFIGURATION_CHANGED'});
  } finally { db.close(); }

  // Then the native grant stays intact and no wallet is selected.
  assert.deepEqual((await f.snapshot()).receiveIndexes,[0]);
  assert.equal(f.selected(),undefined);
});

for (const asset of ['ATTO','XNO']) {
  test(`${asset} can bind the existing wallet during a pause and revoke with the controller offline`,async t=>{
    const f=await fixture(t,asset);
    Object.assign(f.state.route,{source:'EXPLICIT',revision:4,address:f.address,changesEnabled:false});
    const flags=['--wallet-dir',f.directory];
    await assert.rejects(f.run('setup',['--replace',...flags]),{code:'PAYOUT_PAUSED'});
    assert.equal((await f.run('setup',flags)).status,'ready');
    assert.equal((await f.run('setup',flags)).status,'ready');
    assert.equal(f.state.prompts.length,1);
    assert.deepEqual(f.state.prepare,[]);
    assert.deepEqual(f.state.complete,[]);
    const controller=asset==='ATTO'?f.selection.nanoDirectory:f.selection.attoDirectory;
    if (process.platform !== 'win32') {
      await chmod(controller,0o755);
      assert.equal((await f.run('revoke')).receive,false);
      assert.equal((await f.run('setup',flags)).status,'ready');
    }
    await rm(controller,{recursive:true});
    assert.equal((await f.run('status')).status,'ready');
    assert.equal((await f.run('revoke')).receive,false);
    assert.equal((await f.run('status')).status,'receive-approval-required');
  });

  test(`${asset} controller clears an offline destination also saved as the payer`,async t=>{
    const f=await fixture(t,asset);
    await saveWalletSelection(f.home,asset==='ATTO'?{attoDirectory:f.directory}:{nanoDirectory:f.directory});
    await f.run('setup',['--wallet-dir',f.directory]);
    await rm(f.directory,{recursive:true});
    assert.equal((await f.run('clear')).status,'cleared');
    assert.equal(f.state.complete.length,2);
  });
}

test('opposing commands leave a pending signed payout intact until reconciliation',async t=>{
  const f=await fixture(t);
  f.state.beforeCommitFailure=true;
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory]),{code:'MARKETPLACE_UNAVAILABLE'});
  await assert.rejects(f.run('clear'),{code:'PAYOUT_PENDING'});
  f.state.beforeCommitFailure=false;
  assert.equal((await f.run('setup')).status,'configured');
  f.state.beforeCommitFailure=true;
  await assert.rejects(f.run('clear'),{code:'MARKETPLACE_UNAVAILABLE'});
  await assert.rejects(f.run('setup'),{code:'PAYOUT_PENDING'});
  f.state.beforeCommitFailure=false;
  assert.equal((await f.run('clear')).status,'cleared');
  assert.equal(f.state.prepare.length,2);
  assert.deepEqual(f.state.complete[0],f.state.complete[1]);
  assert.deepEqual(f.state.complete[2],f.state.complete[3]);
});

test('a concurrent clear during approval blocks a new receive grant until reconciliation',async t=>{
  // Given an existing payout without a local grant.
  const f = await fixture(t);
  Object.assign(f.state.route,{source:'EXPLICIT',revision:4,address:f.address});

  // When another terminal signs a clear while the setup prompt is open.
  await assert.rejects(f.run('setup',['--wallet-dir',f.directory],async()=>{
    f.state.beforeCommitFailure = true;
    await assert.rejects(f.run('clear'),{code:'MARKETPLACE_UNAVAILABLE'});
    return 'APPROVE';
  }),{code:'PAYOUT_PENDING'});

  // Then the grant is untouched and the exact clear can still complete.
  assert.equal(f.selected(),undefined);
  assert.deepEqual((await f.snapshot()).receiveIndexes,[]);
  f.state.beforeCommitFailure = false;
  assert.equal((await f.run('clear')).status,'cleared');
  assert.equal(f.state.prepare.length,1);
  assert.deepEqual(f.state.complete[1],f.state.complete[0]);
});

test('fresh clear respects a custom host before preparing a proof or accessing the bundled key',async t=>{
  const f=await fixture(t,'XNO');
  Object.assign(f.state.route,{source:'EXPLICIT',revision:4,address:f.address});
  await assert.rejects(f.run('clear',[],()=>assert.fail('no approval'),{MARKETPLACE_MCP_WALLET_HOST_COMMAND:'/never'}),{code:'WALLET_SETUP_REQUIRED'});
  assert.equal(f.state.keys,0);
  assert.deepEqual(f.state.prepare,[]);
});

for (const explicit of [true,false]) test(`interrupted Nano publication resumes the original journal with ${explicit?'an explicit':'the saved'} path`,async t=>{
  const f=await fixture(t,'XNO');
  await assert.rejects(f.run('setup',[],q=>q.startsWith('Nano wallet:')?'1':'cancel'),{code:'APPROVAL_DECLINED'});
  const dataDir=join(f.home,'wallets','nano-earnings');
  // Simulate exit after the protected source claimed this directory but before the config was published.
  await provisionNanoWallet({dataDir,recoveryWalletDirectory:f.selection.attoDirectory,derivationIndex:0,
    network:'nano:dev',rpcUrl:'http://localhost:17076',origin,audience,terminalConfirmed:true});
  await rm(join(dataDir,'wallet.json'));
  await writeFile(join(dataDir,'.nano-'+'a'.repeat(32)+'.tmp'),'interrupted',{mode:0o600});
  const result=await f.run('setup',explicit?['--wallet-dir',dataDir]:[],q=>{
    assert.match(q,/Set the earnings destination/);
    return 'APPROVE';
  });
  assert.equal(result.status,'configured');
  assert.equal(f.state.prepare.length,1);
  assert.equal(f.selected().directory,dataDir);
  const config=loadConfiguration(dataDir);
  assert.equal(config.sourceAddress,f.state.prepare[0].address);
  assert.deepEqual(config.grants,{externalTransfers:false,controllerPurposes:[]});
  assert.deepEqual(config.limits,{maxPaymentAtomic:'0',rolling24hAtomic:'0'});
});

test('ordinary Nano setup offers the claimed mainnet earnings account and requires separate transfer approval',async t=>{
  const f=await fixture(t,'XNO');
  const dataDir=join(f.home,'wallets','nano-earnings');
  await provisionNanoWallet({dataDir,recoveryWalletDirectory:f.selection.attoDirectory,derivationIndex:0,
    network:'nano:mainnet',rpcUrl:'https://rpc.nano.to',origin,audience,terminalConfirmed:true});
  const plan=await prepareNanoWalletInteractive({home:f.home,env:{},origin,audience,prompt:async question=>{
    if (question.startsWith('Nano wallet:')) {assert.ok(question.includes('Reuse existing Nano wallet at '+dataDir));return '1';}
    assert.match(question,/Nano access/);
    return '3';
  }});
  assert.equal(plan.wallet.directory,dataDir);
  assert.equal(loadConfiguration(dataDir).grants.externalTransfers,false);
  await plan.commit();
  assert.equal(loadConfiguration(dataDir).grants.externalTransfers,true);
  assert.deepEqual(readWalletSelection(f.home),f.selection);
});
