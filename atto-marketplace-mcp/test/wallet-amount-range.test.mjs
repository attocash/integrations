import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from '../../test/support/temporary-directory.mjs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {provisionNanoWallet, addressFromPublicKey, publicKey, derivePrivateKey, NanoWalletError} from '@attocash/atto-marketplace-nano-adapter';

const directory=process.env.ATTO_TEST_MARKETPLACE_MCP_PACKAGE_DIR??join(import.meta.dirname,'..');
const {callWallet}=await import(pathToFileURL(join(directory,'dist/wallet-process.js')).href);
const {publicWalletErrorCode}=await import(pathToFileURL(join(directory,'dist/wallet-host.js')).href);

// wallet_transfer accepts any positive integer of up to 65 digits; a Nano raw amount is a uint128.
const aboveNanoMaximum=((1n<<128n)).toString();

test('Given a provider amount rejection, when returning the wallet error, then it reports an invalid request',()=>{
  // Both native wallets raise INVALID_AMOUNT for an amount outside their native range.
  assert.equal(publicWalletErrorCode(new NanoWalletError('INVALID_AMOUNT','The private Nano wallet rejected this operation.')),'INVALID_REQUEST');
  assert.equal(publicWalletErrorCode({code:'INVALID_AMOUNT'}),'INVALID_REQUEST');
});

test('Given an XNO transfer above the native raw maximum, when the wallet host rejects it, then the caller gets INVALID_REQUEST',async t=>{
  const home=await mkdtemp(join(tmpdir(),'marketplace-nano-amount-range-'));t.after(()=>rm(home,{recursive:true,force:true}));
  const dataDir=join(home,'nano'),seedFile=join(home,'seed.hex');
  await writeFile(seedFile,'42'.repeat(32)+'\n',{mode:0o600});
  // The unreachable RPC proves the amount is refused before any node, work or signing step.
  await provisionNanoWallet({seedFile,dataDir,derivationIndex:1,network:'nano:dev',rpcUrl:'http://localhost:1',
    origin:'http://localhost:8080',audience:'amount-range',terminalConfirmed:true,
    grants:{externalTransfers:true,controllerPurposes:[]},limits:{maxPaymentAtomic:null,rolling24hAtomic:null}});
  const env={MARKETPLACE_MCP_NANO_WALLET_DATA_DIR:dataDir};
  const destination=addressFromPublicKey(publicKey(derivePrivateKey(new Uint8Array(32),7)));
  await assert.rejects(callWallet(env,{asset:'XNO',operation:'transfer.send',
    input:{network:'nano:dev',destination,amountAtomic:aboveNanoMaximum,requestId:randomUUID()}}),{code:'INVALID_REQUEST'});
});
