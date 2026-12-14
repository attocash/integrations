import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { createApprovalRequest, verifyTypedSignature } from './approval-files.js';
import { signApprovedRequest } from './approval-terminal.js';
import { validateTypedApproval } from './approval-validation.js';
import { attoNetworks, fundingNetworks, xnoFundingNetworks } from './asset-network.js';
import { mutationHash } from './canonical-json.js';
import type { EarningWallet } from './earning-wallet.js';
import { MarketplaceApiClient, MarketplaceApiError } from './marketplace-api.js';
import { parseMarketplaceDto, uuid } from './marketplace-results.js';
import { isControllerAddress } from './marketplace-validation.js';
import { MarketplaceProfileStore, ProfileError, type MarketplaceProfile } from './profile-store.js';

const asset = z.enum(['ATTO','XNO']);
const address = z.string().max(128).nullish().transform(value => value ?? null);
const payout = z.strictObject({
  asset, network: z.enum(fundingNetworks), revision: z.number().int().nonnegative(),
  address, source: z.enum(['EXPLICIT','CONTROLLER','NONE']), fallbackAddress: address, changesEnabled: z.boolean(),
}).refine(value => {
  const atto = value.asset === 'ATTO';
  return (atto ? attoNetworks : xnoFundingNetworks).some(network => network === value.network)
    && [value.address, value.fallbackAddress].every(item => item === null || isControllerAddress(atto ? 'ATTO' : 'NANO', item))
    && (value.source === 'NONE') === (value.address === null)
    && (value.source === 'EXPLICIT' || value.address === value.fallbackAddress);
});
const timestamp = z.string().datetime({offset:true});
const challenge = z.strictObject({ challengeId: uuid, message: z.string().min(1).max(4096), issuedAt: timestamp, expiresAt: timestamp });
const issued = z.strictObject({ changeId: uuid, authorizingProof: challenge, destinationProof: challenge.nullish() });
const signature = z.string().regex(/^[A-Fa-f0-9]{128}$/);
const pending = z.strictObject({
  requestId: uuid, before: payout,
  wallet: z.strictObject({asset, directory: z.string(), index: z.number().int().nonnegative(), address: z.string(), network: z.string()}).nullable(),
  authorizingNetwork: z.string(), proofs: issued.optional(),
  nanoIntent: z.record(z.string(),z.unknown()).optional(),
  signed: z.strictObject({ authorizing: signature, destination: signature.optional(), reviewDigest: z.string() }).optional(),
});
export type Payout = z.infer<typeof payout>;
export type Change = z.infer<typeof pending>;
type Asset = Payout['asset'];
const path = (asset: Asset) => '/v1/account/payouts/' + asset;

export async function currentPayout(api: MarketplaceApiClient, asset: Asset): Promise<Payout> {
  try {
    const response = await api.request(path(asset), {auth:'controller-session', allowStatus:[200]});
    const result = parseMarketplaceDto(payout, response.json, 'payout destination');
    if (result.asset !== asset) throw invalid();
    return result;
  } catch (error) {
    if (error instanceof MarketplaceApiError && [404,405,501].includes(error.httpStatus ?? 0)) {
      throw new ProfileError('PAYOUT_UNSUPPORTED', 'This Marketplace server does not support payout settings. No wallet or login changes were made.');
    }
    if (error instanceof MarketplaceApiError && (error.httpStatus === 401 || error.httpStatus === 403)) {
      throw new MarketplaceApiError('AUTHORIZATION_DENIED', 'Marketplace denied access to payouts for this controller session.', error.httpStatus);
    }
    throw error;
  }
}

// Separate from login, credential and identity-link handoffs. A unique state per write fences concurrent terminals.
export function payoutJournal(store: MarketplaceProfileStore, profile: MarketplaceProfile, before: Payout, clear: boolean) {
  const {asset} = before;
  function read(clear: boolean) {
    const key = mutationHash(['payout',profile.id,profile.origin,profile.audience,profile.accountId,profile.identityId,
      profile.controllerNetwork,profile.controllerAddress,profile.controllerIndex,asset,clear]);
    const handle = key.slice(0,32);
    let saved;
    try { saved = store.getHandoff(profile.id, handle); }
    catch (error) {
      if (!(error instanceof ProfileError && error.code === 'HANDOFF_NOT_FOUND')) throw error;
    }
    if (saved && (saved.kind !== 'PAYOUT' || saved.requestHash !== key)) throw invalid();
    const payload = saved && JSON.parse(saved.privatePayload);
    const change = payload ? pending.parse(payload) : undefined;
    if (change && (change.before.asset !== asset || clear !== (change.wallet === null))) throw invalid();
    return {key, handle, state:saved?.state, privatePayload:saved?.privatePayload, change};
  }

  const entry = read(clear);
  const {key,handle} = entry;
  function save(next: Change | null) {
    const updated = randomUUID();
    const json = JSON.stringify(next);
    if (!entry.state) store.putHandoff(profile.id, handle, 'PAYOUT', key, updated, json, 0);
    else if (!store.claimHandoff(profile.id, handle, entry.state, updated, json)) throw changed();
    entry.state = updated;
    entry.privatePayload = json;
    entry.change = next ?? undefined;
  }

  return {
    resume() {
      const {change} = entry;
      // At the same revision an expired change can be retired without the old wallet.
      if (change?.signed && before.revision === change.before.revision && proofsExpired(change)) save(null);
      return entry.change;
    },
    save,
    check() {
      if (!entry.state) return;
      const current = store.getHandoff(profile.id, handle);
      if (current.state !== entry.state || current.privatePayload !== entry.privatePayload || current.requestHash !== key) throw changed();
    },
    // SET and CLEAR have distinct legacy journals. Re-read the other one after each approval or signing step.
    checkOpposite() {
      const other = read(!clear).change;
      if (other?.signed && other.before.revision === before.revision && !proofsExpired(other)) {
        throw new ProfileError('PAYOUT_PENDING', `An earlier signed change is unconfirmed. Resume earnings ${clear ? 'setup' : 'clear'} for this profile and asset first.`);
      }
    },
    async prepare(api: MarketplaceApiClient, controller: EarningWallet, wallet: EarningWallet | null, nanoIntent?: Change['nanoIntent']) {
      const prior = entry.change;
      const authorizingNetwork = proofNetwork(controller);
      const next: Change = prior && !prior.signed && prior.authorizingNetwork === authorizingNetwork
        && isDeepStrictEqual(prior.wallet,wallet) && isDeepStrictEqual(prior.before,before) && !proofsExpired(prior)
        ? {...prior} : {requestId:randomUUID(),before,wallet,authorizingNetwork};
      // Claim the request ID and original Nano provisioning intent before any network call.
      if (nanoIntent) next.nanoIntent = nanoIntent;
      save(next);
      const issuing = !next.proofs;
      try {
        next.proofs ??= await issueChange(api,next);
        const approvals = payoutApprovals(profile,next);
        if (issuing) save(next);
        return {controller, ...approvals};
      } catch (error) {
        if (issuing && (definitive(error) || error instanceof ProfileError)) save(null);
        throw error;
      }
    },
  };
}

export function proofsExpired(change: Change) {
  return [change.proofs?.authorizingProof,change.proofs?.destinationProof]
    .some(proof => proof && Date.parse(proof.expiresAt) <= Date.now());
}

export function definitive(error: unknown) {
  return error instanceof MarketplaceApiError
    && (error.code === 'PAYOUT_PROOF_REJECTED' || [400,409,410,422].includes(error.httpStatus ?? 0));
}

// An expired, unconsumed proof and an expired session both use HTTP 401.
// Only an explicit proof rejection should retire the local request ID.
async function post(api: MarketplaceApiClient, url: string, body: unknown, statuses: number[]) {
  const response = await api.request(url, {auth:'controller-session', method:'POST', allowStatus:[...statuses,401], body});
  if (response.status !== 401) return response.json;
  if (z.object({error:z.literal('invalid_wallet_proof')}).safeParse(response.json).success) {
    throw new MarketplaceApiError('PAYOUT_PROOF_REJECTED', 'The payout proof was rejected or expired. Review a new change.', 401);
  }
  throw new MarketplaceApiError('AUTHORIZATION_DENIED', 'Marketplace denied access to payouts for this controller session.', 401);
}

async function issueChange(api: MarketplaceApiClient, change: Change) {
  const {requestId, before, wallet} = change;
  const response = await post(api,path(before.asset) + '/changes',
    {requestId, expectedRevision:before.revision, address:wallet?.address ?? null}, [200,201]);
  return parseMarketplaceDto(issued, response, 'payout change');
}

// Always reconstruct the typed actions from the pinned account and reviewed routing, including on exact replay.
export function payoutApprovals(profile: MarketplaceProfile, change: Change, allowExpired = false) {
  const {before, requestId, proofs, wallet, authorizingNetwork} = change;
  if (!proofs || proofs.changeId !== requestId || Boolean(proofs.destinationProof) !== Boolean(wallet)
    || proofs.authorizingProof.challengeId === proofs.destinationProof?.challengeId
    || (wallet ? wallet.asset !== before.asset || wallet.network !== before.network : before.source !== 'EXPLICIT')) throw invalid();
  const common = {profileId:profile.id, origin:profile.origin, audience:profile.audience,
    accountId:profile.accountId, identityId:profile.identityId};
  const action = {kind:'payout', changeId:requestId, operation:wallet ? 'SET' : 'CLEAR',
    asset:before.asset, network:before.network, expectedRevision:before.revision,
    previousAddress:before.address, address:wallet?.address ?? null, resultingAddress:wallet?.address ?? before.fallbackAddress};
  const authorizer = validateTypedApproval(createApprovalRequest({
    ...common, handoffId:proofs.authorizingProof.challengeId.replaceAll('-',''), purpose:'payout authorizer',
    action:{...action, role:'AUTHORIZE'}, challenge:proofs.authorizingProof, controllerNetwork:profile.controllerNetwork,
    controllerAddress:profile.controllerAddress, controllerIndex:profile.controllerIndex,
  }), {nativeNetwork:authorizingNetwork, allowExpired});
  const destination = wallet && proofs.destinationProof ? validateTypedApproval(createApprovalRequest({
    ...common, handoffId:proofs.destinationProof.challengeId.replaceAll('-',''), purpose:'payout destination',
    action:{...action, role:'DESTINATION'}, challenge:proofs.destinationProof, controllerNetwork:before.asset === 'ATTO' ? 'ATTO' : 'NANO',
    controllerAddress:wallet.address, controllerIndex:wallet.index,
  }), {nativeNetwork:proofNetwork(wallet), allowExpired}) : undefined;
  return {change, authorizer, destination};
}

function proofNetwork(wallet: EarningWallet) {
  return wallet.asset === 'ATTO' ? 'live' : wallet.network;
}

type PreparedChange = ReturnType<typeof payoutApprovals> & {controller: EarningWallet};

export async function signChange({controller,change,authorizer,destination}: PreparedChange, check: () => Promise<void>) {
  const authorizing = await signApprovedRequest(authorizer, {directory:controller.directory, network:proofNetwork(controller)});
  await check();
  if (!destination || !change.wallet) return {authorizing};
  const signature = await signApprovedRequest(destination, {directory:change.wallet.directory, network:proofNetwork(change.wallet)});
  await check();
  return {authorizing, destination:signature};
}

export async function completeChange(api: MarketplaceApiClient, pair: ReturnType<typeof payoutApprovals>, check: () => Promise<void>) {
  const {change, authorizer, destination} = pair;
  const {signed, before, wallet} = change;
  if (!signed || Boolean(signed.destination) !== Boolean(destination)) throw invalid();
  await verifyTypedSignature(authorizer, signed.authorizing);
  if (destination) await verifyTypedSignature(destination, signed.destination!);
  await check();
  const response = await post(api,`${path(before.asset)}/changes/${change.requestId}/complete`, {
    authorizingMessage:authorizer.challenge.message, authorizingSignature:signed.authorizing,
    ...(destination && {destinationMessage:destination.challenge.message, destinationSignature:signed.destination}),
  }, [200]);
  const result = parseMarketplaceDto(payout, response, 'completed payout change');
  if (result.asset !== before.asset || result.network !== before.network || result.revision !== before.revision + 1
    || result.address !== (wallet?.address ?? before.fallbackAddress) || (result.source === 'EXPLICIT') !== Boolean(wallet)) throw invalid();
  return result;
}

function invalid() {
  return new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'The payout change does not match the reviewed asset, revision, network or destination.');
}
function changed() {
  return new ProfileError('PAYOUT_CHANGED', 'Another terminal advanced this payout change. Inspect earnings status before continuing.');
}
