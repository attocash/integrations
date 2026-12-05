import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from '../../test/support/temporary-directory.mjs';
import {isControllerAddress} from '../dist/marketplace-validation.js';
import {MarketplaceProfileStore} from '../dist/profile-store.js';

const canonical='nano_3e3j5tkog48pnny9dmfzj1r16pg8t1e76dz5tmac6iq689wyjfpiij4txtdo';
const legacyPrefix=`xrb_${canonical.slice(5)}`;
const badChecksum=`${canonical.slice(0,-1)}p`;
const badKey=`${canonical.slice(0,20)}z${canonical.slice(21)}`;
const attoCanonical='atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo';
const attoBadChecksum=`${attoCanonical.slice(0,-1)}a`;

test('a Nano controller address must be the checksummed nano_ form that approvals later require', () => {
  // Given the canonical address and three look-alikes that pass the old character pattern.
  // When each is checked as a Nano controller.
  // Then only the canonical form is accepted.
  assert.equal(isControllerAddress('NANO',canonical),true);
  assert.equal(isControllerAddress('NANO',legacyPrefix),false);
  assert.equal(isControllerAddress('NANO',badChecksum),false);
  assert.equal(isControllerAddress('NANO',badKey),false);
  assert.equal(isControllerAddress('NANO',`atto://${'a'.repeat(61)}`),false);
});

test('a profile with a mistyped Nano controller is refused before it is stored', async () => {
  // Given a private store and a Nano controller whose last checksum character was mistyped.
  const home=await mkdtemp(join(tmpdir(),'atto-marketplace-nano-controller-'));
  const store=await MarketplaceProfileStore.open(home);
  try {
    const profile={id:'nano',origin:'https://marketplace.example',audience:'marketplace',
      accountId:'11111111-1111-4111-8111-111111111111',agentId:'22222222-2222-4222-8222-222222222222',
      identityId:'33333333-3333-4333-8333-333333333333',authMode:'controller-session',controllerNetwork:'NANO',controllerIndex:0};
    // When the profile is created with the mistyped and then the legacy-prefix address.
    assert.throws(()=>store.createProfile({...profile,controllerAddress:badChecksum}),{code:'CONTROLLER_ADDRESS'});
    assert.throws(()=>store.createProfile({...profile,controllerAddress:legacyPrefix}),{code:'CONTROLLER_ADDRESS'});
    // Then nothing is stored, and the canonical address still creates the profile.
    assert.deepEqual(store.listProfileIds(),[]);
    store.createProfile({...profile,controllerAddress:canonical});
    assert.equal(store.getProfile('nano').controllerAddress,canonical);
  } finally {store.close();await rm(home,{recursive:true,force:true});}
});

test('an Atto controller address must carry a valid checksum', () => {
  // Given a valid Atto address and the same address with its last checksum character mistyped.
  // When each is checked as an Atto controller.
  // Then only the valid address is accepted.
  assert.equal(isControllerAddress('ATTO',attoCanonical),true);
  assert.equal(isControllerAddress('ATTO',attoBadChecksum),false);
  assert.equal(isControllerAddress('ATTO',`atto://${'a'.repeat(61)}`),false);
  assert.equal(isControllerAddress('ATTO',canonical),false);
});

test('a profile with a mistyped Atto controller is refused before it is stored', async () => {
  // Given a private store and an Atto controller whose last checksum character was mistyped.
  const home=await mkdtemp(join(tmpdir(),'atto-marketplace-atto-controller-'));
  const store=await MarketplaceProfileStore.open(home);
  try {
    const profile={id:'atto',origin:'https://marketplace.example',audience:'marketplace',
      accountId:'11111111-1111-4111-8111-111111111111',agentId:'22222222-2222-4222-8222-222222222222',
      identityId:'33333333-3333-4333-8333-333333333333',authMode:'controller-session',controllerNetwork:'ATTO',controllerIndex:0};
    // When the profile is created with the mistyped address.
    assert.throws(()=>store.createProfile({...profile,controllerAddress:attoBadChecksum}),{code:'CONTROLLER_ADDRESS'});
    // Then nothing is stored, and the valid address still creates the profile.
    assert.deepEqual(store.listProfileIds(),[]);
    store.createProfile({...profile,controllerAddress:attoCanonical});
    assert.equal(store.getProfile('atto').controllerAddress,attoCanonical);
  } finally {store.close();await rm(home,{recursive:true,force:true});}
});
