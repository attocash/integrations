import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {randomBytes, createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {createRequire, findPackageJSON} from 'node:module';
import {tmpdir} from '../../test/support/temporary-directory.mjs';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify, stripVTControlCharacters} from 'node:util';
import test from 'node:test';

const packageDirectory = process.env.ATTO_TEST_MARKETPLACE_MCP_PACKAGE_DIR ?? join(import.meta.dirname, '..');
const cliDirectory = process.env.ATTO_TEST_CLI_PACKAGE_DIR ?? fileURLToPath(new URL('../', import.meta.resolve('@attocash/cli/core')));
const moduleUrl = name => pathToFileURL(join(packageDirectory, 'dist', name)).href;
const targetRequire = createRequire(join(packageDirectory, 'package.json'));
const adapterManifestPath = findPackageJSON('@attocash/atto-marketplace-nano-adapter', pathToFileURL(join(packageDirectory, 'package.json')));
const adapterManifest = JSON.parse(await readFile(adapterManifestPath, 'utf8'));
const adapterUrl = new URL(adapterManifest.exports['.'].import, pathToFileURL(adapterManifestPath)).href;
const {Client} = await import(pathToFileURL(targetRequire.resolve('@modelcontextprotocol/client')).href);
const {StdioClientTransport} = await import(pathToFileURL(targetRequire.resolve('@modelcontextprotocol/client/stdio')).href);
const {provisionNanoWallet, inspectNanoWallet} = await import(adapterUrl);
const {AttoApplication} = await import(pathToFileURL(join(cliDirectory, 'dist/application/app.js')).href);
const {runGuidedSetup, runWalletWizard} = await import(moduleUrl('guided-setup.js'));
const {MarketplaceProfileStore} = await import(moduleUrl('profile-store.js'));
const {readWalletSelection, saveWalletSelection} = await import(moduleUrl('wallet-preferences.js'));
const {managedWalletEnvironment} = await import(moduleUrl('wallet-home.js'));
const {validAttoProof} = await import(moduleUrl('atto-proof.js'));
const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';
const accountId = '11111111-1111-4111-8111-111111111111';
const agentId = '22222222-2222-4222-8222-222222222222';
const identityId = '33333333-3333-4333-8333-333333333333';
const policy = {perRequest: {amount: '5', unit: 'ATTO'}, rolling: [{days: 2, amount: '12', unit: 'ATTO'}]};

async function fixture(t, customWallet = false) {
  const root = await mkdtemp(join(tmpdir(), 'marketplace-guided-onboarding-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = join(root, 'selected-configuration');
  const userHome = join(root, 'user-home');
  const wallet = customWallet ? join(root, 'custom-cli-wallet') : process.platform === 'darwin' ? join(userHome, 'Library', 'Application Support', 'Atto CLI') : process.platform==='win32'?join(userHome,'AppData','Local','Atto CLI'):join(root, 'xdg', 'atto-cli');
  const bin = join(root, 'bin'), keyLog = join(root, 'keyring-access.log');
  await mkdir(bin, {recursive: true, mode: 0o700});
  // A disposable keyring adapter records only service/account lookups, never the phrase.
  await writeFile(join(bin, 'secret-tool'), [
    '#!/bin/sh', `printf '%s\\n' "$*" >> '${keyLog}'`, 'case "$1" in',
    ` lookup) printf '%s\\n' '${phrase}';;`, ' *) exit 77;;', 'esac', '',
  ].join('\n'), {mode: 0o700});
  const env = {ATTO_TEST_KEY_LOG:keyLog, LOCALAPPDATA:join(userHome,'AppData','Local'), PATH: bin + ':' + (process.env.PATH ?? ''), HOME: userHome, XDG_DATA_HOME: join(root, 'xdg'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_RUNTIME_DIR: '', DBUS_SESSION_BUS_ADDRESS: '',
    ATTO_TEST_HOME: userHome, ATTO_TEST_MAIN: moduleUrl('main.js')};
  const open = () => new AttoApplication({directory: wallet, secrets: {get: async () => phrase, set: async () => {}, remove: async () => {}}});
  return {root, home, wallet, keyLog, env, open};
}

async function existingAtto(f) {
  const app = f.open();
  try {
    await app.createWallet(phrase);
    const initial = await app.call('wallet_status');
    app.store.set('settings', {...initial.settings, network: 'LOCAL', nodeUrl: 'http://127.0.0.1:41234', workerUrl: 'http://127.0.0.1:41235', autoReceive: false});
    const {proposal} = await app.call('limits_propose', {policy, access: 'spend', pool: {indexes: [0, 2], consolidate: true}, messageSigningIndexes: [1, 7]});
    await app.approveLimitsProposal(proposal.id);
    app.ledger.reserve({id: 'retained-payment', index: 0, destination: initial.identity.address, raw: '1000', network: 'LOCAL', createdAt: Date.now()});
  } finally {await app.close();}
  await writeFile(join(f.wallet, 'profile.json'), JSON.stringify({version: 1, credentialService: 'Atto CLI', defaultCli: true}), {mode: 0o600});
  return attoSnapshot(f);
}

async function attoSnapshot(f) {
  const app = f.open();
  try {return {identity: app.store.get('identity'), settings: app.store.get('settings'), policy: app.ledger.policy(),
    access: app.ledger.mcpAccess(), pool: app.ledger.pool(), indexes: app.ledger.messageSigningIndexes(), proposal:app.ledger.proposal(), journal: app.store.get('spending.records')};}
  finally {await app.close();}
}

function terminalRun(env, args, steps, {json: jsonOutput = true, timeoutMs = 15_000} = {}) {
  const nativeFixture='data:text/javascript,'+encodeURIComponent(`
    import {appendFileSync} from 'node:fs';
    export class AsyncEntry {
      constructor(service,account){this.service=service;this.account=account;}
      async getPassword(){appendFileSync(process.env.ATTO_TEST_KEY_LOG,'lookup service '+this.service+' account '+this.account+' key_type mnemonic\\n');return ${JSON.stringify(phrase)};}
      async setPassword(value){
        if(process.env.ATTO_TEST_ALLOW_WALLET_CREATION!=='1'||value!==${JSON.stringify(phrase)})throw new Error('Read-only credential fixture');
        appendFileSync(process.env.ATTO_TEST_KEY_LOG,'store imported fixture\\n');
      }
      async deleteCredential(){throw new Error('Read-only credential fixture');}
    }
  `);
  const harness = [
    "import {registerHooks} from 'node:module';",
    `registerHooks({resolve(specifier,context,next){return specifier==='@napi-rs/keyring'?{url:${JSON.stringify(nativeFixture)},shortCircuit:true}:next(specifier,context);}});`,
    "import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module';",
    'os.homedir=()=>process.env.ATTO_TEST_HOME; syncBuiltinESMExports();',
    "Object.defineProperty(process.stdin,'isTTY',{configurable:true,value:true});",
    "Object.defineProperty(process.stderr,'isTTY',{configurable:true,value:true});",
    "process.stdin.on('resume',()=>process.stdin.ref?.()); process.stdin.on('pause',()=>process.stdin.unref?.());",
    "process.stdin.setRawMode=value=>{process.stdin.isRaw=value;return process.stdin;};",
    // Redirect only the pinned production transport to the isolated HTTP fixture.
    "if(process.env.ATTO_TEST_PRODUCTION_TRANSPORT){const original=globalThis.fetch;globalThis.fetch=async(input,options)=>{const url=new URL(input);if(url.origin!=='https://api.atto.market')throw new Error('Unexpected production origin');const response=await original(process.env.ATTO_TEST_PRODUCTION_TRANSPORT+url.pathname,options);Object.defineProperty(response,'url',{value:url.href});return response;};}",
    'const {run}=await import(process.env.ATTO_TEST_MAIN);',
    "try {await run(JSON.parse(process.env.ATTO_TEST_ARGS),process.env);} catch(error) {process.stdout.write(JSON.stringify({testError:error.code??'UNEXPECTED'})+'\\n');}",
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', harness], {cwd: packageDirectory,
    env: {...env, ATTO_TEST_ARGS: JSON.stringify(jsonOutput ? [...args, '--json'] : args)}, stdio: ['pipe', 'pipe', 'pipe']});
  let stdout = '', stderr = '', pending = '', index = 0;
  child.stdout.on('data', value => {stdout += value;});
  child.stderr.on('data', value => {
    stderr += value; pending += stripVTControlCharacters(value.toString());
    while (index < steps.length) {
      const step = steps[index], offset = pending.indexOf(step.prompt);
      if (offset < 0) break;
      pending = pending.slice(offset + step.prompt.length); index++;
      if(step.signal)child.kill(step.signal);
      else child.stdin.write(step.answer + '\n');
    }
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {child.kill('SIGKILL'); reject(new Error(`Guided setup timed out after answering ${index}/${steps.length} prompts.`));}, timeoutMs);
    child.once('error', error => {clearTimeout(timer); reject(error);});
    child.once('close', code => {clearTimeout(timer); resolve({code, index, stdout, stderr: stripVTControlCharacters(stderr),
      output: stdout.trim().split(/\r?\n/).filter(line => jsonOutput ? Boolean(line) : line.startsWith('{')).map(line => JSON.parse(line))});});
  });
}

const step = (prompt, answer = '') => ({prompt, answer});
const marketplaceApproval = () => [step('Allow external Atto transfers from this wallet', 'no'), step('Type APPROVE to save this Marketplace wallet access:', 'APPROVE')];
const reuseChoices = () => [step('Account pool:'), step('Spending policy:')];
function assertPrivateOutput(output) {
  for (const secret of [phrase, 'access-guided-fixture-secret', 'refresh-guided-fixture-secret']) assert.equal(output.includes(secret), false);
}

async function listen(t, handler) {
  const server = createServer((request, response) => {void Promise.resolve(handler(request, response)).catch(() => json(response, 500, {error: 'fixture-failure'}));});
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => {server.closeAllConnections(); return new Promise(resolve => server.close(resolve));});
  return {origin: `http://127.0.0.1:${server.address().port}`};
}
async function body(request) {let text = ''; for await (const chunk of request) text += chunk; return text ? JSON.parse(text) : null;}
function json(response, status, value) {response.writeHead(status, {'content-type': 'application/json'}); response.end(JSON.stringify(value));}
function challenge(address, audience = 'marketplace') {
  const challengeId = '44444444-4444-4444-8444-444444444444';
  const issuedAt = new Date(Date.now() - 1000).toISOString(), expiresAt = new Date(Date.now() + 120_000).toISOString();
  const binding = createHash('sha256').update(['marketplace-login-v1', accountId, identityId].join('\n')).digest('hex');
  return {challengeId, issuedAt, expiresAt, accountId, controllerId: identityId,
    message: ['Marketplace Agent Controller Proof v1', `Audience: ${audience}`, 'Network: live', `Address: ${address}`, 'Purpose: login',
      `Request ID: ${challengeId}`, `Binding Hash: ${binding}`, `Nonce: ${'a'.repeat(64)}`, `Issued At: ${issuedAt}`, `Expiration Time: ${expiresAt}`].join('\n')};
}

async function controlledTerminal(action) {
  const stdin = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'), stderr = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  const writeOut = process.stdout.write, writeError = process.stderr.write;
  let output = '';
  Object.defineProperty(process.stdin, 'isTTY', {configurable: true, value: true});
  Object.defineProperty(process.stderr, 'isTTY', {configurable: true, value: true});
  process.stdout.write = (chunk, ...rest) => {if (typeof chunk !== 'string') return writeOut.call(process.stdout, chunk, ...rest); output += chunk; return true;};
  process.stderr.write = (chunk, ...rest) => typeof chunk === 'string' ? true : writeError.call(process.stderr, chunk, ...rest);
  try {return {result: await action(), output};}
  finally {
    process.stdout.write = writeOut; process.stderr.write = writeError;
    if (stdin) Object.defineProperty(process.stdin, 'isTTY', stdin); else delete process.stdin.isTTY;
    if (stderr) Object.defineProperty(process.stderr, 'isTTY', stderr); else delete process.stderr.isTTY;
  }
}
function answers(values) {return async () => {assert.ok(values.length, 'Unexpected onboarding prompt'); return values.shift();};}
async function nanoWallet(f, name, origin = 'http://localhost:8080') {
  const directory = join(f.root, name);
  const seedFile=join(f.root,name+'-seed.hex');
  await writeFile(seedFile,randomBytes(32).toString('hex')+'\n',{mode:0o600});
  const wallet = await provisionNanoWallet({seedFile,dataDir: directory, derivationIndex: 3, network: 'nano:dev', rpcUrl: 'http://localhost:17076',
    origin, audience: 'marketplace',  grants: { externalTransfers: false, controllerPurposes: ['login']},
    limits: {maxPaymentAtomic: '100', rolling24hAtomic: '1000'}, terminalConfirmed: true});
  return {...wallet, directory};
}

for (const production of [true, false]) {
test(`${production ? 'bare production' : 'custom override'} guided setup verifies a real private-host login proof and survives MCP restart`, async t => {
  // Given an existing CLI wallet and an isolated transport serving the production binding.
  const f = await fixture(t), before = await existingAtto(f), requests = [];
  if (production) f.home = join(f.env.ATTO_TEST_HOME, '.config', 'atto', 'marketplace-mcp');
  const profileId = production ? 'main' : 'agent';
  const audience = production ? 'urn:marketplace:agent-api:live' : 'marketplace';
  let issued, verified = false;
  const http = await listen(t, async (request, response) => {
    const value = await body(request); requests.push({path: request.url, body: value});
    if (request.url === '/v1/agent/auth/challenges') {issued = challenge(value.address, audience); return json(response, 200, issued);}
    if (request.url === '/v1/agent/auth/sessions') {
      verified = value.message === issued.message && await validAttoProof(before.identity.address, value.message, value.signature);
      if (!verified) return json(response, 403, {error: 'invalid-proof'});
      return json(response, 200, {accountId, agentId, identityId, accessToken: 'access-guided-fixture-secret',
        accessExpiresAt: new Date(Date.now() + 120_000).toISOString(), refreshToken: 'refresh-guided-fixture-secret',
        refreshExpiresAt: new Date(Date.now() + 240_000).toISOString()});
    }
    return json(response, 404, {});
  });
  const externalTransfers = !production;
  const steps = [step('Wallets:'),step('Atto wallet source:'),step('Atto access:',externalTransfers?'2':'1'),
    step('Type APPROVE to finish setup:','APPROVE')];
  // When basic setup reviews its wallet plan and actual typed login terms in one final approval.
  const result = await terminalRun({...f.env, MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR:f.wallet, ...(production ? {ATTO_TEST_PRODUCTION_TRANSPORT: http.origin} : {})},
    production ? ['setup'] : ['setup', '--home', f.home, '--profile', profileId, '--origin', http.origin, '--audience', audience], steps, {json: !production});
  // Then the default private profile binds production and survives a runtime start without --profile.
  const selectedOrigin = production ? 'https://api.atto.market' : http.origin;
  assert.ok(result.stderr.includes(`Marketplace [https://api.atto.market]: ${selectedOrigin}\n`));
  assert.doesNotMatch(result.stderr, /Marketplace configuration directory|Marketplace profile name|Marketplace origin \[|Agent API audience/);
  assert.equal(result.code, 0); assert.equal(result.index, steps.length); assert.equal(result.output.some(value => value.testError), false, result.stderr);
  assert.equal((result.stderr.match(/Type APPROVE/g) ?? []).length,1);
  assert.doesNotMatch(result.stderr,/Type REUSE|Account pool:|Spending policy:|Type yes to approve this exact proposal|Connect this profile|Atto controller account index|Existing Atto CLI wallet directory|walletFingerprint|nodeUrl|workerUrl/);
  assert.equal(verified, true); assert.deepEqual(requests.map(value => value.path), ['/v1/agent/auth/challenges', '/v1/agent/auth/sessions']);
  assertPrivateOutput(result.stdout + result.stderr);
  let host;
  if (production) {
    assert.equal((result.stdout.match(/Marketplace MCP is ready\./g) ?? []).length, 1);
    assert.match(result.stdout, /Marketplace: https:\/\/api\.atto\.market/);
    assert.match(result.stdout, /Profile: main/);
    assert.match(result.stdout, /Command:/);
    assert.doesNotMatch(result.stdout + result.stderr, /"status"|"walletCommand"|"challengeId"|"requestDigest"|^\s*\{/m);
    host = {command: process.execPath, args: [join(packageDirectory, 'dist/main.js'), '--home', f.home, '--profile', profileId],
      env: managedWalletEnvironment(f.home, {})};
  } else {
    assert.equal(result.output.length, 1, 'Guided JSON output has one final result and no consumed handoffs');
    const ready = result.output[0];
    assert.equal(ready.status, 'ready');
    host = ready.mcpServers['atto-marketplace'];
  }
  assert.equal(host.command, process.execPath); assert.deepEqual(host.args, [join(packageDirectory, 'dist/main.js'), '--home', f.home, '--profile', profileId]);
  assert.equal(host.env.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR, f.wallet);
  assert.ok(Object.keys(host.env).every(name => name.startsWith('MARKETPLACE_MCP_') && (name === 'MARKETPLACE_MCP_HOME' || name.endsWith('_DATA_DIR') || name.endsWith('_HANDOFF_DIR'))));
  const after = await attoSnapshot(f);
  assert.deepEqual(after,before);
  assert.equal(readWalletSelection(f.home).attoDirectory, f.wallet);
  assert.deepEqual(readWalletSelection(f.home).attoAccess, {address: before.identity.address, index: 0, network: 'atto:local',
    fingerprint: before.identity.fingerprint,externalTransfers});
  assert.equal(host.env.MARKETPLACE_MCP_HOME, f.home);
  assert.equal(managedWalletEnvironment(f.home, {}).MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR, f.wallet);
  const lookups = (await readFile(f.keyLog, 'utf8')).trim().split('\n');
  assert.ok(lookups.length >= 1);
  assert.ok(lookups.every(value => value === `lookup service Atto CLI account ${createHash('sha256').update(f.wallet).digest('hex')} key_type mnemonic`));
  const profiles = await MarketplaceProfileStore.open(f.home);
  try {assert.equal(profiles.getProfile(profileId).origin, production ? 'https://api.atto.market' : http.origin); assert.equal(profiles.getProfile(profileId).audience, audience);} finally {profiles.close();}
  const transport = new StdioClientTransport({command: host.command, args: host.args.slice(0, -2), env: {...f.env, ...host.env, ...(production ? {} : {MARKETPLACE_MCP_PROFILE: profileId})}, stderr: 'pipe'});
  const client = new Client({name: 'guided-restart-test', version: '1.0.0'});
  try {
    await client.connect(transport);
    const status = await client.callTool({name: 'wallet_status', arguments: {asset: 'ATTO'}});
    assert.equal(status.isError, undefined);
    const saved = JSON.parse(status.content.find(value => value.type === 'text').text).result;
    assert.deepEqual(saved, {asset: 'ATTO', network: 'atto:local', address: before.identity.address, index: 0,
      permissions:{externalTransfers,receive:externalTransfers}});
  } finally {await client.close();}
  assert.deepEqual(await attoSnapshot(f), after);
});

}

test('fresh basic Atto onboarding imports a wallet with production defaults and one combined approval',async t=>{
  // Given a fresh user home, an imported fixture phrase and a local Marketplace transport.
  const f=await fixture(t),requests=[];
  let issued,address,verified=false;
  const http=await listen(t,async(request,response)=>{
    const input=await body(request);requests.push(request.url);
    if(request.url==='/v1/agent/auth/challenges'){
      address=input.address;issued=challenge(address);return json(response,200,issued);
    }
    if(request.url==='/v1/agent/auth/sessions'){
      verified=input.message===issued.message&&await validAttoProof(address,input.message,input.signature);
      if(!verified)return json(response,403,{error:'invalid-proof'});
      return json(response,200,{accountId,agentId,identityId,accessToken:'access-guided-fixture-secret',
        accessExpiresAt:new Date(Date.now()+120_000).toISOString(),refreshToken:'refresh-guided-fixture-secret',
        refreshExpiresAt:new Date(Date.now()+240_000).toISOString()});
    }
    return json(response,404,{});
  });
  const steps=[step('Wallets:'),step('Atto wallet source:','2'),
    step('Type yes to store this shared recovery phrase','yes'),step('Recovery phrase (hidden):',phrase),
    step('Atto access:'),step('Type APPROVE to finish setup:','APPROVE')];
  // When standard setup creates a dedicated login-only wallet without entering advanced setup.
  const result=await terminalRun({...f.env,ATTO_TEST_ALLOW_WALLET_CREATION:'1'},
    ['setup','--home',f.home,'--origin',http.origin,'--audience','marketplace'],steps);
  // Then production native defaults and read-only authority are retained without technical prompts.
  assert.equal(result.code,0);assert.equal(result.index,steps.length);assert.equal(result.output.length,1);
  assert.equal(result.output[0].status,'ready');assert.equal(verified,true);
  assert.deepEqual(requests,['/v1/agent/auth/challenges','/v1/agent/auth/sessions']);
  assert.doesNotMatch(result.stderr,/Atto network|Trusted Atto|controller account index|Account pool:|Spending policy:|Maximum ATTO|Type APPROVE to save|Type APPROVE to configure/);
  assert.equal((result.stderr.match(/Type APPROVE/g)??[]).length,1);
  assertPrivateOutput(result.stdout+result.stderr);
  const directory=join(f.home,'wallets','atto');
  const app=new AttoApplication({directory,secrets:{get:async()=>phrase,set:async()=>assert.fail('No credential write during inspection')}});
  try{
    const status=await app.call('wallet_status');
    assert.equal(status.settings.network,'LIVE');
    assert.equal(status.settings.nodeUrl,'https://gatekeeper.live.application.atto.cash');
    assert.equal(status.settings.workerUrl,'https://gatekeeper.live.application.atto.cash');
    assert.equal(app.ledger.mcpAccess(),'read-only');assert.deepEqual(app.ledger.messageSigningIndexes(),[]);
    assert.equal(app.ledger.proposal(),null);
  }finally{await app.close();}
  assert.equal(readWalletSelection(f.home).attoAccess.externalTransfers,false);
});

test('interrupted fresh wallet setup resumes its dedicated wallet without recreating keys or changing native state',async t=>{
  // Given the real fresh-import path cancelled during Limited cap input, before final review or selection.
  const f=await fixture(t),requests=[];
  const cancelledSteps=[step('Wallets:'),step('Atto wallet source:','2'),
    step('Type yes to store this shared recovery phrase','yes'),step('Recovery phrase (hidden):',phrase),
    step('Atto access:','2'),step('Maximum ATTO per payment:','3'),{prompt:'Maximum ATTO across a rolling 24 hours:',signal:'SIGINT'}];
  const cancelled=await terminalRun({...f.env,ATTO_TEST_ALLOW_WALLET_CREATION:'1'},['setup','--home',f.home],cancelledSteps);
  assert.equal(cancelled.index,cancelledSteps.length);assert.deepEqual(cancelled.output,[{testError:'CANCELLED'}]);
  assert.doesNotMatch(cancelled.stderr,/Continue:|CLI spend access|pool membership|bounded spending limits/);
  assert.equal(readWalletSelection(f.home),undefined);
  const directory=join(f.home,'wallets','atto');
  const dedicated={...f,wallet:directory,open:()=>new AttoApplication({directory,secrets:{get:async()=>phrase,set:async()=>assert.fail('Inspection cannot write credentials')}})};
  const app=dedicated.open();
  try{
    const identity=app.store.get('identity');
    await app.call('limits_propose',{policy,access:'spend',pool:{indexes:[0],consolidate:false},messageSigningIndexes:[]});
    app.ledger.reserve({id:'interrupted-setup-payment',index:0,destination:identity.address,raw:'1000',network:'LIVE',createdAt:Date.now()});
  }finally{await app.close();}
  const before=await attoSnapshot(dedicated),credentialsBefore=await readFile(f.keyLog,'utf8');
  assert.ok(before.proposal);assert.ok(before.journal.length);
  let issued,verified=false;
  const http=await listen(t,async(request,response)=>{
    const input=await body(request);requests.push(request.url);
    if(request.url==='/v1/agent/auth/challenges'){
      assert.equal(input.address,before.identity.address);issued=challenge(input.address);return json(response,200,issued);
    }
    if(request.url==='/v1/agent/auth/sessions'){
      verified=input.message===issued.message&&await validAttoProof(before.identity.address,input.message,input.signature);
      if(!verified)return json(response,403,{error:'invalid-proof'});
      return json(response,200,{accountId,agentId,identityId,accessToken:'access-guided-fixture-secret',
        accessExpiresAt:new Date(Date.now()+120_000).toISOString(),refreshToken:'refresh-guided-fixture-secret',
        refreshExpiresAt:new Date(Date.now()+240_000).toISOString()});
    }
    return json(response,404,{});
  });
  // When source discovery continues the prepared wallet and the combined Login-only review is declined.
  const restartSteps=[step('Wallets:'),step('Atto wallet source:'),step('Atto access:'),step('Type APPROVE to finish setup:','NO')];
  const args=['setup','--home',f.home,'--origin',http.origin,'--audience','marketplace'];
  const restarted=await terminalRun(f.env,args,restartSteps);
  // Then no unapproved selection, native authority or new credential access is created.
  assert.equal(restarted.index,restartSteps.length);assert.deepEqual(restarted.output,[{testError:'APPROVAL_DECLINED'}]);
  assert.doesNotMatch(restarted.stderr,/Recovery phrase:|Recovery phrase \(hidden\)|Type yes to store|Type REUSE|Atto network|Trusted Atto|controller account index|Account pool:|Spending policy:|Maximum ATTO|Type APPROVE to save|WALLET_EXISTS/);
  assert.equal(readWalletSelection(f.home),undefined);
  assert.deepEqual(await attoSnapshot(dedicated),before);assert.equal(await readFile(f.keyLog,'utf8'),credentialsBefore);
  assert.deepEqual(requests,['/v1/agent/auth/challenges']);
  const profiles=await MarketplaceProfileStore.open(f.home);
  try{assert.deepEqual(profiles.listProfileIds(),[]);assert.equal(profiles.getSetupState('main').state,'LOGIN_APPROVAL');}finally{profiles.close();}
  // When the person resumes and actually approves the exact pending login.
  const approvedSteps=[step('Type APPROVE to finish setup:','APPROVE')];
  const approved=await terminalRun(f.env,['setup','--home',f.home],approvedSteps);
  // Then only that approval opens the existing recovery credential and the original native state is still preserved.
  assert.equal(approved.index,approvedSteps.length);assert.equal(approved.output.length,1);assert.equal(approved.output[0].status,'ready');
  assert.equal(verified,true);assert.deepEqual(requests,['/v1/agent/auth/challenges','/v1/agent/auth/sessions']);
  assert.equal(await readFile(f.keyLog,'utf8'),credentialsBefore+`lookup service Atto MCP account ${createHash('sha256').update(directory).digest('hex')} key_type mnemonic\n`);
  assert.deepEqual(await attoSnapshot(dedicated),before);
  assert.equal(readWalletSelection(f.home).attoDirectory,directory);assert.equal(readWalletSelection(f.home).attoAccess.externalTransfers,false);
  for(const result of [cancelled,restarted,approved])assertPrivateOutput(result.stdout+result.stderr);
});

test('a corrupt interrupted dedicated wallet fails closed without replacement or credential access',async t=>{
  // Given a dedicated wallet database that exists without a Marketplace selection or valid native schema.
  const f=await fixture(t),directory=join(f.home,'wallets','atto'),database=join(directory,'state.sqlite');
  await mkdir(directory,{recursive:true,mode:0o700});
  const original=Buffer.from('invalid interrupted native wallet bytes');await writeFile(database,original,{mode:0o600});
  // When normal setup discovers and attempts to continue that wallet.
  const steps=[step('Wallets:'),step('Atto wallet source:')];
  const result=await terminalRun(f.env,['setup','--home',f.home],steps);
  // Then inspection fails before wallet creation, key-store access, grants, or Marketplace login.
  assert.equal(result.index,steps.length);assert.equal(result.output.length,1);assert.ok(result.output[0].testError);
  assert.doesNotMatch(result.stderr,/Recovery phrase:|Type yes to store|Atto access:|Type APPROVE|Atto network|Trusted Atto/);
  assert.deepEqual(await readFile(database),original);assert.deepEqual(await readdir(directory),['state.sqlite']);assert.equal(readWalletSelection(f.home),undefined);
  await assert.rejects(readFile(f.keyLog),{code:'ENOENT'});
  const profiles=await MarketplaceProfileStore.open(f.home);
  try{assert.deepEqual(profiles.listProfileIds(),[]);assert.equal(profiles.getSetupState('main'),undefined);}finally{profiles.close();}
});

for(const [choice,selectedWallet] of [['','dedicated'],['2','cli']]){
  test(`wallet discovery keeps both dedicated and CLI wallets selectable with ${selectedWallet} chosen`,async t=>{
    // Given distinct dedicated and default CLI wallets, with no saved Marketplace pointer.
    const f=await fixture(t),cliBefore=await existingAtto(f),directory=join(f.home,'wallets','atto');
    const dedicated={...f,wallet:directory,open:()=>new AttoApplication({directory,secrets:{get:async()=>phrase,set:async()=>{}}})};
    const app=dedicated.open();try{await app.createWallet(phrase);}finally{await app.close();}
    const dedicatedBefore=await attoSnapshot(dedicated);
    // When normal wallet setup accepts the default Continue choice or explicitly selects the default CLI wallet.
    const steps=[step('Atto wallet source:',choice),step('Atto access:'),step('Type APPROVE to save this Marketplace wallet setup:','APPROVE')];
    const result=await terminalRun(f.env,['wallet','setup','--home',f.home,'--asset','ATTO'],steps);
    // Then selection preserves both wallets and never opens a recovery credential or asks to recreate/configure them.
    assert.equal(result.index,steps.length);assert.equal(result.output.length,1);assert.equal(result.output[0].status,'wallet-configured');
    assert.equal(result.output[0].directory,selectedWallet==='dedicated'?directory:f.wallet);
    assert.match(result.stderr,/\[2\] Continue CLI wallet/);
    assert.equal((result.stderr.match(/Type APPROVE/g)??[]).length,1);
    assert.doesNotMatch(result.stderr,/Recovery phrase:|Type yes to store|Type REUSE|Atto network|Trusted Atto|controller account index|Account pool:|Spending policy:|Maximum ATTO/);
    assert.deepEqual(await attoSnapshot(f),cliBefore);assert.deepEqual(await attoSnapshot(dedicated),dedicatedBefore);
    assert.equal(readWalletSelection(f.home).attoDirectory,selectedWallet==='dedicated'?directory:f.wallet);
    await assert.rejects(readFile(f.keyLog),{code:'ENOENT'});
  });
}

test('declining fresh recovery storage leaves the wallet and Marketplace selection absent',async t=>{
  // Given a fresh user home and no existing native wallet.
  const f=await fixture(t);
  const steps=[step('Wallets:'),step('Atto wallet source:'),
    step('Type yes to store this shared recovery phrase','no')];
  // When recovery storage consent is declined before creating a wallet.
  const result=await terminalRun(f.env,['setup','--home',f.home],steps);
  // Then no credential is read or stored, no selection is saved and no login is attempted.
  assert.equal(result.index,steps.length);assert.deepEqual(result.output,[{testError:'CANCELLED'}]);
  assert.equal(readWalletSelection(f.home),undefined);
  await assert.rejects(readFile(f.keyLog),{code:'ENOENT'});
  await assert.rejects(readFile(join(f.home,'wallets','atto','state.sqlite')),{code:'ENOENT'});
});

test('login-only wallet selection never authorizes the typed Marketplace login proof',async t=>{
  // Given a selected existing Atto wallet and an isolated login challenge endpoint.
  const f=await fixture(t),before=await existingAtto(f),requests=[];
  const http=await listen(t,async(request,response)=>{
    requests.push(request.url);const input=await body(request);
    if(request.url==='/v1/agent/auth/challenges')return json(response,200,challenge(input.address));
    return json(response,500,{error:'Unexpected signing or login session'});
  });
  const steps=[step('Wallets:'),step('Atto wallet source:'),step('Atto access:','1'),step('Type APPROVE to finish setup:','NO')];
  // When Login-only is selected but final consent for that wallet and exact typed login proof is declined.
  const result=await terminalRun({...f.env,MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR:f.wallet},
    ['setup','--home',f.home,'--origin',http.origin,'--audience','marketplace'],steps);
  // Then the earlier wallet decision never signs or creates a session by itself.
  assert.equal(result.index,4);assert.deepEqual(result.output.filter(value=>value.testError),[{testError:'APPROVAL_DECLINED'}]);
  assert.equal((result.stderr.match(/Type APPROVE/g) ?? []).length,1);
  assert.deepEqual(requests,['/v1/agent/auth/challenges']);
  assert.deepEqual(await attoSnapshot(f),before);
  assert.equal(readWalletSelection(f.home),undefined);
  const profiles=await MarketplaceProfileStore.open(f.home);
  try{assert.deepEqual(profiles.listProfileIds(),[]);assert.equal(profiles.getSetupState('main').state,'LOGIN_APPROVAL');}finally{profiles.close();}
  await assert.rejects(readFile(f.keyLog),{code:'ENOENT'});
});

test('setup --advanced dispatches to the preserved wallet and account chooser',async t=>{
  // Given an existing selected shared CLI wallet.
  const f=await fixture(t),before=await existingAtto(f);
  const steps=[step('Configure an Atto wallet?'),step('Atto wallet:'),step('Atto controller account index'),step('Type REUSE','NO')];
  // When the explicit advanced path is chosen and cancelled before native configuration.
  const result=await terminalRun({...f.env,MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR:f.wallet},['setup','--home',f.home,'--advanced'],steps);
  // Then the normal executable preserves access to account and native-authority configuration.
  assert.equal(result.index,steps.length);assert.deepEqual(result.output,[{testError:'CANCELLED'}]);
  assert.deepEqual(await attoSnapshot(f),before);assert.equal(readWalletSelection(f.home),undefined);
});

test('setup --advanced displays and accepts LIVE endpoints for a new dedicated wallet', async t => {
  const f = await fixture(t);
  const liveUrl = 'https://gatekeeper.live.application.atto.cash';
  const steps = [step('Configure an Atto wallet?'), step('Atto wallet:'), step('Dedicated Atto wallet directory'),
    step('Atto controller account index'), step('[atto:live]:'),
    step(`Trusted Atto node URL [${liveUrl}]:`), step(`Trusted Atto work-service URL [${liveUrl}]:`),
    step('Type APPROVE to configure this dedicated Atto wallet:', 'NO')];

  const result = await terminalRun(f.env, ['setup', '--home', f.home, '--advanced'], steps);

  assert.equal(result.index, steps.length);
  assert.deepEqual(result.output, [{testError: 'CANCELLED'}]);
  assert.ok(result.stderr.includes(`"nodeUrl": "${liveUrl}"`));
  assert.ok(result.stderr.includes(`"workerUrl": "${liveUrl}"`));
});

test('interactive setup cancellation preserves shared ATTO authority and its existing wallet pointer', async t => {
  // Given the existing wallet and its saved authority.
  const f = await fixture(t), before = await existingAtto(f);
  await mkdir(f.home, {mode: 0o700}); await saveWalletSelection(f.home, {attoDirectory: f.wallet});
  const selection = readWalletSelection(f.home),requests=[];
  const http=await listen(t,async(request,response)=>{
    requests.push(request.url);const input=await body(request);
    if(request.url==='/v1/agent/auth/challenges')return json(response,200,challenge(input.address));
    return json(response,500,{error:'Unapproved session must not be created'});
  });
  const steps = [step('Wallets:'),step('Atto wallet source:'),step('Atto access:','2'),step('Type APPROVE to finish setup:', 'DECLINE')];
  // When the combined wallet and actual login review is declined at its sole final approval.
  const result = await terminalRun(f.env, ['setup', '--home', f.home, '--profile', 'cancelled', '--origin', http.origin, '--audience', 'marketplace'], steps);
  // Then source binding and authority are preserved while an unsigned review remains recoverable.
  assert.equal(result.index, steps.length); assert.deepEqual(result.output, [{testError: 'APPROVAL_DECLINED'}]);
  assert.deepEqual(await attoSnapshot(f), before); assert.deepEqual(readWalletSelection(f.home), selection);
  assert.deepEqual(requests,['/v1/agent/auth/challenges']);await assert.rejects(readFile(f.keyLog),{code:'ENOENT'});
  const store = await MarketplaceProfileStore.open(f.home);
  try {assert.deepEqual(store.listProfileIds(), []);const pending=store.getSetupState('cancelled');assert.equal(pending.state,'LOGIN_APPROVAL');
    assert.equal(JSON.parse(pending.privatePayload).walletConsent.version,1);} finally {store.close();}
  assertPrivateOutput(result.stdout + result.stderr);
});

test('full-flag wallet setup cannot overwrite the network or grants of a selected shared CLI wallet', async t => {
  // Given an existing selected CLI wallet whose network and authority belong to its native owner.
  const f = await fixture(t, true), before = await existingAtto(f);
  await mkdir(f.home, {mode: 0o700}); await saveWalletSelection(f.home, {attoDirectory: f.wallet});
  // When explicit full-flag setup attempts to retarget its network and endpoints.
  const result = await terminalRun(f.env, ['wallet', 'setup', '--home', f.home, '--network', 'atto:beta',
    '--node-url', 'http://127.0.0.1:51234', '--worker-url', 'http://127.0.0.1:51235'], []);
  // Then the native profile conflict preserves the original wallet and selection.
  assert.deepEqual(result.output, [{testError: 'PROFILE_CONFLICT'}]);
  assert.deepEqual(await attoSnapshot(f), before); assert.equal(readWalletSelection(f.home).attoDirectory, f.wallet);
});

test('full-flag setup with matching settings retains old grants in a custom shared ATTO wallet', async t => {
  // Given a selected shared wallet with its existing bounded native authority.
  const f = await fixture(t, true), before = await existingAtto(f);
  await mkdir(f.home, {mode: 0o700}); await saveWalletSelection(f.home, {attoDirectory: f.wallet});
  const steps = [...reuseChoices(), ...marketplaceApproval()];
  // When the existing pool and limits are retained in explicit full-flag setup.
  const result = await terminalRun(f.env, ['wallet', 'setup', '--home', f.home, '--index', '3', '--network', 'atto:local',
    '--node-url', before.settings.nodeUrl, '--worker-url', before.settings.workerUrl], steps);
  assert.equal(result.index, steps.length); assert.equal(result.output.length, 1); assert.equal(result.output[0].status, 'wallet-configured',JSON.stringify(result.output));
  // Then no no-op native proposal replaces the original authority or proposal.
  assert.doesNotMatch(result.stderr,/Type yes to approve this exact proposal/);
  assert.deepEqual(await attoSnapshot(f),before);
  assert.equal(readWalletSelection(f.home).attoDirectory, f.wallet);
});

test('standalone ATTO reuse saves its default CLI selection into a newly approved configuration home', async t => {
  // Given the existing wallet and its saved authority.
  const f = await fixture(t), before = await existingAtto(f);
  const steps = [step('Atto wallet source:'),step('Atto access:', '2'),step('Type APPROVE to save this Marketplace wallet setup:', 'APPROVE')];
  // When standalone setup reviews the selected source and mode with one final wallet approval.
  const result = await terminalRun(f.env, ['wallet', 'setup', '--interactive', '--home', f.home, '--asset', 'ATTO'], steps);
  // Then the selected wallet binding and existing authority are preserved.
  assert.equal(result.index, steps.length); assert.equal(result.output.length, 1); assert.equal(result.output[0].status, 'wallet-configured',JSON.stringify(result.output));
  assert.equal(result.output[0].mcpServers, undefined);
  assert.equal((await stat(f.home)).mode&0o777,0o700);
  assert.deepEqual(await attoSnapshot(f),before);
  assert.equal(managedWalletEnvironment(f.home, {}).MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR, f.wallet);
});

test('standalone Nano reuse creates the approved private home and preserves the existing native journal after restart', async t => {
  // Given the existing wallet and its saved authority.
  const f = await fixture(t), wallet = await nanoWallet(f, 'existing-nano');
  const configuration = await readFile(join(wallet.directory, 'wallet.json'));
  const pendingFile = join(wallet.directory, 'retained-native-journal'); await writeFile(pendingFile, 'retained native journal', {mode: 0o600});
  // When the person follows the revised wallet prompts.
  const result = await controlledTerminal(() => runWalletWizard(['--json', '--home', f.home, '--asset', 'XNO'],
    {MARKETPLACE_MCP_NANO_WALLET_DATA_DIR: wallet.directory}, answers(['', '', 'APPROVE'])));
  // Then the selected wallet binding and existing authority are preserved.
  assert.equal(JSON.parse(result.output).status, 'wallet-configured');
  assert.equal((await stat(f.home)).mode & 0o777, 0o700);
  const restart = managedWalletEnvironment(f.home, {});
  assert.equal(restart.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR, wallet.directory);
  assert.equal(restart.MARKETPLACE_MCP_NANO_CONTROLLER_DATA_DIR, wallet.directory);
  assert.deepEqual(await readFile(join(wallet.directory, 'wallet.json')), configuration);
  assert.equal(await readFile(pendingFile, 'utf8'), 'retained native journal');
});

test('cancelled standalone Nano reuse leaves a new configuration home and selection absent', async t => {
  // Given the existing wallet and its saved authority.
  const f = await fixture(t), wallet = await nanoWallet(f, 'existing-nano');
  const configuration = await readFile(join(wallet.directory, 'wallet.json'));
  // When the person follows the revised wallet prompts.
  await assert.rejects(controlledTerminal(() => runWalletWizard(['--home', f.home, '--asset', 'XNO'],
    {MARKETPLACE_MCP_NANO_WALLET_DATA_DIR: wallet.directory}, answers(['', '', 'NO']))), {code: 'APPROVAL_DECLINED'});
  // Then the selected wallet binding and existing authority are preserved.
  assert.equal(readWalletSelection(f.home), undefined); await assert.rejects(readdir(f.home), {code: 'ENOENT'});
  assert.deepEqual(await readFile(join(wallet.directory, 'wallet.json')), configuration);
});

test('a stale Nano environment selection never connects the controller the user replaced in the wizard', async t => {
  // Given the existing wallet and its saved authority.
  const f = await fixture(t), requested = [];
  const http = await listen(t, async (request, response) => {requested.push(await body(request)); json(response, 503, {error: 'fixture-stop-before-signing'});});
  const old = await nanoWallet(f, 'old-nano', http.origin), selected = await nanoWallet(f, 'chosen-nano', http.origin);
  const oldConfiguration = await readFile(join(old.directory, 'wallet.json'));
  // When the person follows the revised wallet prompts.
  await assert.rejects(controlledTerminal(() => runGuidedSetup(['--advanced', '--home', f.home, '--profile', 'agent', '--origin', http.origin, '--audience', 'marketplace'], {MARKETPLACE_MCP_NANO_WALLET_DATA_DIR: old.directory},
    answers(['no', 'yes', 'reuse', selected.directory, 'keep', 'APPROVE']))));
  // Then the selected wallet binding and existing authority are preserved.
  assert.equal(requested.length,1,'The selected wallet must reach the intended login challenge');
  assert.ok(requested.every(value => value.address === selected.address), 'Login requested a controller different from the explicitly selected wallet');
  const store = await MarketplaceProfileStore.open(f.home);
  try {assert.deepEqual(store.listProfileIds(), []);} finally {store.close();}
  assert.deepEqual(await readFile(join(old.directory, 'wallet.json')), oldConfiguration);
  const preference = readWalletSelection(f.home);
  if (preference) assert.equal(preference.nanoDirectory, selected.directory);
  assert.equal((await inspectNanoWallet(selected.directory)).sourceAddress, selected.address);
});

test('standalone Nano wallet setup preserves a wallet-only path without Marketplace connection', async t => {
  // Given an existing Nano wallet and no Marketplace profile.
  const f = await fixture(t), wallet = await nanoWallet(f, 'existing-nano');
  // When standalone wallet setup selects and approves that wallet.
  const result = await controlledTerminal(() => runWalletWizard(['--json', '--home', f.home, '--asset', 'XNO'],
    {MARKETPLACE_MCP_NANO_WALLET_DATA_DIR: wallet.directory}, answers(['', '', 'APPROVE'])));
  const output = JSON.parse(result.output);
  // Then wallet setup saves the wallet without advertising a connected agent.
  assert.equal(output.status, 'wallet-configured'); assert.equal(output.mcpServers, undefined);
  assert.equal(output.address, wallet.address);
  const store = await MarketplaceProfileStore.open(f.home);
  try {assert.deepEqual(store.listProfileIds(), []); assert.equal(store.getSetupState('main'), undefined);} finally {store.close();}
});

test('bare setup reaches wallet decisions on a real terminal using production defaults', {skip: process.platform === 'win32'}, async t => {
  // Given a disposable home and the actual local-terminal input implementation.
  const f = await fixture(t);
  const source = ["import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module';",
    'os.homedir=()=>process.env.ATTO_TEST_HOME; syncBuiltinESMExports();',
    'const {run}=await import(process.env.ATTO_TEST_MAIN);',
    "try{await run(['setup'],process.env);}catch(error){process.stderr.write('Fixture result: '+error.code+'\\n');}"].join('\n');
  const steps = [{prompt:'Wallets:',response:'1'},{prompt:'Atto wallet source:',response:'\x03'}];
  // When the person selects ATTO and cancels at its source choice on a real terminal.
  const result = await promisify(execFile)('python3', [join(import.meta.dirname, 'support/run-terminal.py'), JSON.stringify({
    command:[process.execPath,'--input-type=module','--eval',source], environment:f.env, steps, timeoutSeconds:10,
  })], {env:f.env,timeout:15_000,maxBuffer:1_048_576});
  const metadata = JSON.parse(result.stdout);
  const transcript = stripVTControlCharacters(Buffer.from(metadata.transcriptBase64,'base64').toString('utf8'));
  // Then no technical configuration questions or wallet mutation precede those decisions.
  assert.equal(metadata.timedOut,false,transcript); assert.equal(metadata.stepsAnswered,2,transcript);
  assert.ok(transcript.includes('Marketplace [https://api.atto.market]: https://api.atto.market')); assert.match(transcript,/Profile: main/);
  assert.ok(transcript.includes(join(f.env.ATTO_TEST_HOME,'.config','atto','marketplace-mcp')));
  assert.doesNotMatch(transcript,/Marketplace configuration directory|Marketplace profile name|Agent API audience/);
  assert.match(transcript,/Fixture result: CANCELLED/);
  await assert.rejects(readdir(join(f.env.ATTO_TEST_HOME,'.config','atto','marketplace-mcp','wallets')),{code:'ENOENT'});
});

for (const options of [
  ['--origin','http://localhost:8080'],
  ['--origin','https://api.other.example'],
  ['--origin','https://user:password@api.atto.market','--audience','custom'],
  ['--origin','https://api.atto.market/path','--audience','custom'],
  ['--origin','https://'+'a'.repeat(2050)+'.example','--audience','custom'],
  ['--audience','bad\naudience'],
]) {
  test(`invalid connection ${JSON.stringify(options).slice(0,100)} fails before wallet prompts or mutation`, async t => {
    // Given a new private home and incomplete or invalid explicit connection settings.
    const f = await fixture(t);
    const prompt = async () => assert.fail('Invalid connection reached wallet prompts');
    // When either guided setup owner validates those overrides.
    await assert.rejects(controlledTerminal(()=>runGuidedSetup(['--home',f.home,...options],{},prompt)),{code:'SETUP_USAGE'});
    await assert.rejects(controlledTerminal(()=>runWalletWizard(['--home',f.home,'--asset','XNO',...options],{},prompt)),{code:'SETUP_USAGE'});
    // Then the wallet selection and private wallet state remain absent.
    assert.equal(readWalletSelection(f.home),undefined);
    await assert.rejects(readdir(join(f.home,'wallets')),{code:'ENOENT'});
  });
}

test('saved non-production profiles and payment journals survive default setup and reject retargeting', async t => {
  // Given an existing custom profile selected through the documented home and profile environment overrides.
  const f = await fixture(t), origin = 'http://localhost:8080';
  const initial = await MarketplaceProfileStore.open(f.home);
  initial.createProfile({id:'custom',origin,audience:'custom-audience',accountId,agentId,identityId,
    controllerNetwork:'ATTO',controllerAddress:'atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo',controllerIndex:7,
    authMode:'scoped-api-key',apiKey:'retained-private-key',apiScopes:['tasks:read']});
  const mutation={profileId:'custom',requestId:'55555555-5555-4555-8555-555555555555',operation:'marketplace-fund',target:accountId,requestHash:'retained-terms'};
  initial.beginMutation(mutation,'retained-payment');
  const before=initial.getProfile('custom'); initial.close();
  const env={MARKETPLACE_MCP_HOME:f.home,MARKETPLACE_MCP_PROFILE:'custom'};
  // When setup reopens it without overrides, or a caller tries a different binding.
  const result=await controlledTerminal(()=>runGuidedSetup(['--json'],env,async()=>assert.fail('Existing profile prompted')));
  for(const overrides of [['--origin','https://api.atto.market'],['--audience','urn:marketplace:agent-api:live']]) {
    await assert.rejects(controlledTerminal(()=>runGuidedSetup(overrides,env,async()=>assert.fail('Conflicting profile prompted'))),{code:'PROFILE_CONFLICT'});
  }
  // Then its original account, controller, connection, credential, and journal remain exact.
  assert.equal(JSON.parse(result.output).profileId,'custom');
  const saved=await MarketplaceProfileStore.open(f.home);
  try{assert.deepEqual(saved.getProfile('custom'),before);assert.deepEqual(saved.beginMutation(mutation),{state:'PENDING',resultIdentity:'retained-payment'});}finally{saved.close();}
});

test('pending custom setup keeps its saved binding and requires consent to resume', async t => {
  // Given a pending login under a custom binding and the default main profile.
  const f=await fixture(t), initial=await MarketplaceProfileStore.open(f.home);
  initial.createSetupState('main','LOGIN_READY',JSON.stringify({profileId:'main',origin:'http://localhost:8080',audience:'custom',
    controllerNetwork:'ATTO',controllerAddress:'atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo',controllerIndex:7,accountId,identityId}));
  const before=initial.getSetupState('main');initial.close();
  const prompts=[];
  // When bare connection defaults encounter saved setup and the person declines resumption.
  await assert.rejects(controlledTerminal(()=>runGuidedSetup(['--home',f.home],{},async question=>{prompts.push(question);return 'no';})),{code:'CANCELLED'});
  await assert.rejects(controlledTerminal(()=>runGuidedSetup(['--home',f.home,'--origin','https://api.atto.market'],{},async()=>assert.fail('Conflicting pending setup prompted'))),{code:'PROFILE_CONFLICT'});
  // Then only resume consent was requested and no production binding replaced the pending payload.
  assert.equal(prompts.length,1);assert.match(prompts[0],/Resume this profile/);
  const saved=await MarketplaceProfileStore.open(f.home);
  try{assert.deepEqual(saved.getSetupState('main'),before);assert.deepEqual(saved.listProfileIds(),[]);}finally{saved.close();}
});
