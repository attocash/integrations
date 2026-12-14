import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mutationHash } from './canonical-json.js';
import { defaultMarketplaceHome, defaultMarketplaceProfile } from './defaults.js';
import { readEarningWallet, requireBundledHost, saveEarningWallet, type EarningWallet } from './earning-wallet.js';
import { readEarnings } from './earnings-api.js';
import { changed, controllerWallet, inspectWallet, localIdentity, localReview, earningContext, walletSource, withReceiveGrant,
  type Context, type Source } from './earnings-review.js';
import { readWalletMetadata } from './wallet-preferences.js';
import { localWallet, readiness, receiverHint } from './earning-readiness.js';
import { MarketplaceApiClient, MarketplaceApiError } from './marketplace-api.js';
import { isControllerAddress } from './marketplace-validation.js';
import { completeChange, currentPayout, issueChange, payoutApprovals, payoutJournal, proofNetwork, signChange,
  type Change, type Payout } from './payout-change.js';
import { MarketplaceProfileStore, ProfileError, requireSession, type MarketplaceProfile } from './profile-store.js';
import { marketplaceCommand, shellQuote } from './shell-quote.js';
import { absoluteDirectory, requireSetupTerminal, terminalPrompt, type Prompt } from './terminal-input.js';
import { takeJsonFlag, terminalFields, terminalText, writeTerminalResult } from './terminal-output.js';

const help = `atto-marketplace-mcp earnings setup|status|clear|revoke --asset ATTO|XNO [--home <directory>] [--profile <name>] [--json]

setup   Choose a wallet and approve receiving for future earnings. Repeat to resume an interrupted change.
        Use --replace to choose another wallet, or --wallet-dir <existing-directory> [--index <ATTO index>].
        Scoped profiles require earnings:read and --wallet-dir for the existing payout address.
status  Inspect the effective payout and local permissions without signing or starting a receiver.
clear   Remove the explicit payout and review the fallback. Local permission stays unchanged.
revoke  Remove the local receive grant only. Use --address <address> for a previous earnings wallet.
        Existing payment access may still allow receiving.

Login, spending limits, fee wallets and existing work keep their original settings.\n`;

function usage(): never { throw new ProfileError('SETUP_USAGE', help.trim()); }

export async function runEarnings(argv: string[], env: NodeJS.ProcessEnv, prompt: Prompt = terminalPrompt) {
  const {argv:args,json} = takeJsonFlag(argv);
  if (args.includes('--help') || args.includes('-h')) { process.stdout.write(help); return; }
  const command = args[0];
  if (command !== 'setup' && command !== 'status' && command !== 'clear' && command !== 'revoke') usage();
  const options = new Map<string,string>();
  for (let i=1; i<args.length; i++) {
    const key = args[i]!;
    if (options.has(key)) usage();
    if (command === 'setup' && key === '--replace') { options.set(key,'yes'); continue; }
    if (!['--asset','--profile','--home'].includes(key) && !(command === 'setup' && ['--wallet-dir','--index'].includes(key))
      && !(command === 'revoke' && key === '--address')) usage();
    const value = args[++i];
    if (!value || value.startsWith('--')) usage();
    options.set(key,value);
  }
  const asset = options.get('--asset'), address = options.get('--address'), index = options.get('--index');
  const directory = options.get('--wallet-dir');
  if (asset !== 'ATTO' && asset !== 'XNO'
    || address && !isControllerAddress(asset === 'ATTO' ? 'ATTO':'NANO',address)
    || index && (asset !== 'ATTO' || !/^(0|[1-9][0-9]{0,9})$/.test(index) || Number(index) > 0x7fff_ffff)) usage();
  const source = {replace:options.has('--replace'), ...(directory && {directory:absoluteDirectory(directory)}),
    ...(index !== undefined && {index:Number(index)})};
  const home = absoluteDirectory(options.get('--home') ?? env.MARKETPLACE_MCP_HOME ?? defaultMarketplaceHome(env));
  const id = options.get('--profile') ?? env.MARKETPLACE_MCP_PROFILE ?? defaultMarketplaceProfile;
  if (command !== 'status') requireSetupTerminal();
  const store = await MarketplaceProfileStore.open(home);
  try {
    const profile = store.getProfile(id);
    const ctx: Context = {profile,home,env,asset};
    if (command === 'revoke') {
      writeTerminalResult(await revoke(ctx, prompt, address), json);
      return;
    }
    if (command === 'setup') requireBundledHost(env);
    const api = new MarketplaceApiClient(store,id);
    if (profile.authMode === 'scoped-api-key' && command !== 'clear') {
      const current = await readEarnings(api,profile,asset);
      if (command === 'status') writeTerminalResult(await status(ctx,current),json);
      else writeTerminalResult(await selectForAgent(store, ctx, api, current, source, prompt),json);
      return;
    }
    requireSession(profile);
    // Session and server support precede wallet discovery, recovery prompts and any private change record.
    const before = await currentPayout(api,asset);
    if (command === 'status') {
      writeTerminalResult(await status(ctx,before),json);
      return;
    }
    const result = await configure(store,api,ctx,before,command === 'clear',source,prompt);
    writeTerminalResult(result,json);
  } finally { store.close(); }
}

function account(profile: MarketplaceProfile) {
  return {profileId:profile.id, origin:profile.origin, audience:profile.audience, accountId:profile.accountId,
    identityId:profile.identityId, controllerNetwork:profile.controllerNetwork, controllerAddress:profile.controllerAddress,
    controllerIndex:profile.controllerIndex};
}

async function status(ctx: Context, payout: Payout | Awaited<ReturnType<typeof readEarnings>>) {
  requireBundledHost(ctx.env);
  const context = earningContext(ctx);
  const selected = (payout.address && localWallet(context,ctx.asset,payout.address)) || localWallet(context,ctx.asset);
  const local = selected && {...selected.wallet,...selected.info};
  const receiving = readiness(selected,payout.address,payout.network);
  const matches = local !== undefined && local.address === payout.address && local.network === payout.network;
  return {...account(ctx.profile), payout, local:local ?? 'unavailable', matches, receiving,
    status:!payout.address ? 'destination-required' : !local ? 'wallet-unavailable' : !matches ? 'wallet-mismatch'
      : receiving === 'READY' || receiving === 'BACKGROUND_RUNNING' ? 'ready' : 'receive-approval-required'};
}

async function approve(prompt: Prompt, review: string) {
  if ((await prompt(`${review}\nType APPROVE to confirm: `)).trim() !== 'APPROVE') {
    throw new ProfileError('APPROVAL_DECLINED','Earnings approval was declined. No receiving permission or payout change was submitted.');
  }
  requireSetupTerminal();
}

async function revoke(ctx: Context, prompt: Prompt, address?: string) {
  const {home,profile,asset} = ctx;
  const wallet = readEarningWallet(home,profile,asset,address);
  if (!wallet) {
    if (address) throw new ProfileError('WALLET_SETUP_REQUIRED','No earnings wallet is saved for this address.');
    const local = await localIdentity(ctx).catch(() => undefined);
    return {status:'no-separate-earnings-wallet',receive:local?.permissions.receive ?? null};
  }
  const selected = address ? readEarningWallet(home,profile,asset) : wallet;
  const payer = readWalletMetadata(home);
  const reviewed = await inspectWallet(ctx,wallet,undefined,{payer});
  await approve(prompt, [
    'Revoke the native receive grant for this wallet and account?',
    terminalFields({...account(profile),wallet,existingAccess:reviewed.access}),
    'Other profiles sharing this grant also lose it.',
    reviewed.access.receiveViaTransfers ? 'Existing payment permissions will still allow Marketplace receiving.'
      : reviewed.access.nativeReceiveViaTransfers ? 'Native MCP spending access will still allow receiving outside Marketplace.'
      : 'This account has no transfer permission that permits receiving.',
    'Marketplace payouts, login and payment settings stay unchanged.',
  ].join('\n'));
  if (!isDeepStrictEqual(wallet,readEarningWallet(home,profile,asset,address))
    || !isDeepStrictEqual(reviewed,await inspectWallet(ctx,wallet))) throw changed();
  await saveEarningWallet(home,profile,wallet,false,true,{selected,payer,destination:reviewed});
  const local = await localIdentity(ctx,wallet.address).catch(() => undefined);
  return {status:'receive-grant-revoked',wallet,receive:local?.permissions.receive ?? null,
    ...(!local && {notice:'The grant was removed. Other receiving access could not be checked.'}),
    ...(local?.permissions.receive && {notice:'Existing permissions still allow receiving.'})};
}

/** A delegated profile may bind an existing wallet locally, never change the account destination. */
async function selectForAgent(store: MarketplaceProfileStore, ctx: Context, api: MarketplaceApiClient, current: Awaited<ReturnType<typeof readEarnings>>,
  source: Source, prompt: Prompt) {
  const {home,profile,asset} = ctx;
  if (!current.address) throw new ProfileError('PAYOUT_REQUIRED','Ask the account controller to configure the payout address first.');
  if (!source.directory || source.replace) throw new ProfileError('WALLET_SETUP_REQUIRED',
    'Use --wallet-dir with the existing wallet for the current payout address. Only a controller can replace the destination.');
  const {wallet} = await walletSource(ctx,current,source,prompt);
  if (wallet.address !== current.address || wallet.network !== current.network) throw changed();
  const review = await localReview(ctx,wallet,undefined);
  if (!isDeepStrictEqual(wallet,review.selected) || !review.destination?.receive) {
    await approve(prompt, [
      'Select this existing payout wallet for receiving on the scoped profile.',
      terminalFields({...account(profile),wallet,existingAccess:review.destination?.access,currentlyAllowsReceiving:review.destination?.receive,previousLocalWallet:review.selected}),
      'The native receive grant applies to this wallet across local profiles. The login, payout and spending settings stay unchanged.',
    ].join('\n'));
    if (!isDeepStrictEqual(profile,store.getProfile(profile.id))
      || !isDeepStrictEqual(current,await readEarnings(api,profile,asset))
      || !isDeepStrictEqual(profile,store.getProfile(profile.id))) throw changed();
    await saveEarningWallet(home,profile,wallet,true,true,{...review,selected:review.selected ?? undefined,destination:review.destination!});
  }
  return status(ctx,await readEarnings(api,profile,asset));
}

async function configure(store: MarketplaceProfileStore, api: MarketplaceApiClient, ctx: Context, before: Payout,
  clear: boolean, source: Source, prompt: Prompt) {
  const {profile,home,asset} = ctx;
  const journal = payoutJournal(store,profile,asset,clear);
  let saved = journal.change;
  const resume = `${marketplaceCommand} earnings ${clear ? 'clear' : 'setup'} --asset ${asset} --home ${shellQuote(home)} --profile ${shellQuote(profile.id)}`;
  // SET and CLEAR have distinct legacy journals. An unconfirmed opposite action
  // must be reconciled before approving another change at the same revision.
  const checkOpposite = () => {
    const other = payoutJournal(store,profile,asset,!clear).change;
    if (other?.signed && other.before.revision === before.revision && !proofsExpired(other)) {
      throw new ProfileError('PAYOUT_PENDING', `An earlier signed change is unconfirmed. Resume earnings ${clear ? 'setup' : 'clear'} for this profile and asset first.`);
    }
  };
  if (!saved?.signed) checkOpposite();
  const pin = () => {
    journal.check();
    if (!saved?.signed) checkOpposite();
    const current = store.getProfile(profile.id);
    requireSession(current);
    if (!isDeepStrictEqual(account(current),account(profile))) throw changed();
  };
  if (saved?.signed && before.revision === saved.before.revision) {
    if (proofsExpired(saved)) {
      // The revision has not advanced. No old signatures are needed to select a replacement.
      pin();
      journal.save(null);
      saved = undefined;
    } else if (source.replace || source.directory && source.directory !== saved.wallet?.directory
        || source.index !== undefined && source.index !== saved.wallet?.index) {
      throw new ProfileError('PAYOUT_PENDING', `A signed change for ${saved.wallet?.address} is unconfirmed. No change was submitted. To resume it, run ${resume}. To choose another wallet, wait for the pending proofs to expire at ${saved.proofs?.authorizingProof.expiresAt} and check status again.`);
    }
  }
  if (saved?.signed) {
    const pending = saved;
    // At a later revision only an idempotent read of the recorded outcome can succeed.
    const checkReplay = async () => {
      pin();
      if (before.revision > pending.before.revision) return;
      if (!before.changesEnabled) throw paused();
      const current = await localReview(ctx,pending.wallet,await controllerWallet(ctx));
      if (!isDeepStrictEqual(before,pending.before) || mutationHash(current) !== pending.signed!.reviewDigest) {
        journal.save(null);
        throw changed();
      }
      pin();
    };
    return submit(saved,true,checkReplay);
  }

  if (clear && before.source !== 'EXPLICIT') return {status:'no-override',payout:before};
  if (clear) requireBundledHost(ctx.env);
  const choose = source.replace || source.directory !== undefined || source.index !== undefined;
  let existing: EarningWallet | undefined;
  const resumeChange = saved && !source.replace && (!source.directory || source.directory === saved.wallet?.directory)
    && isDeepStrictEqual(before,saved.before) ? saved : undefined;
  if (!clear && !choose && !resumeChange && before.address) {
    const local = await localIdentity(ctx,before.address).catch(() => undefined);
    if (local?.address === before.address && local.network === before.network) {
      if (local.permissions.receive) return {status:'ready',payout:before,local,optionalReceiver:receiverHint(local)};
      const {permissions:_,...wallet} = local;
      existing = wallet;
    }
  }
  // During a pause an explicit directory can still select the effective
  // destination locally. Never enter an interactive creation path here.
  if (!before.changesEnabled && !existing && (!before.address || !source.directory || source.replace)) throw paused();
  process.stderr.write(terminalFields({...account(profile),currentPayout:before}) + '\n');
  const candidate = clear ? undefined : existing ? {wallet:existing} : await walletSource(ctx,before,source,prompt,resumeChange);
  const wallet = candidate?.wallet ?? null;
  const provision = candidate?.provision;
  if (wallet && wallet.network !== before.network) throw new ProfileError('NETWORK_MISMATCH','Choose a wallet on the exact Marketplace payout network.');
  const needsChange = !wallet || before.address !== wallet.address;
  if (needsChange && !before.changesEnabled) throw paused();
  const controller = needsChange ? await controllerWallet(ctx) : undefined;
  const inspect = () => localReview(ctx,wallet,controller,provision);
  const reviewed = await inspect();
  await provision?.validate();
  let change: Change | undefined;
  let pair: ReturnType<typeof payoutApprovals> | undefined;
  if (controller) {
    const authorizingNetwork = proofNetwork(controller);
    const reusable = saved && saved.authorizingNetwork === authorizingNetwork && isDeepStrictEqual(saved.wallet,wallet)
      && isDeepStrictEqual(saved.before,before) && (!saved.proofs || [saved.proofs.authorizingProof,saved.proofs.destinationProof]
        .every(item => !item || Date.parse(item.expiresAt) > Date.now()));
    change = saved && reusable ? saved : {requestId:randomUUID(),before,wallet,authorizingNetwork};
    // An interrupted first publication must return to the same immutable Nano journal.
    if (provision && provision.asset === 'XNO') change.nanoIntent = provision.intent;
    pin();
    journal.save(change);
    if (!change.proofs) {
      try {
        change.proofs = await issueChange(api,change);
        pair = payoutApprovals(profile,change);
        journal.save(change);
      } catch (error) {
        if (definitive(error) || error instanceof ProfileError) journal.save(null);
        throw error;
      }
    }
  }
  if (change) pair ??= payoutApprovals(profile,change);
  const resultAddress = wallet?.address ?? before.fallbackAddress;
  const needsGrant = wallet && (!isDeepStrictEqual(wallet,reviewed.selected) || !reviewed.destination?.receive);
  if (wallet && !needsChange && !needsGrant) return {status:'ready',payout:before,optionalReceiver:receiverHint(wallet)};
  const review = [
    clear ? 'Clear the explicit earnings destination.' : !needsChange ? 'Keep the current earnings destination.'
      : before.address ? 'Replace the current earnings destination.' : 'Set the earnings destination.',
    terminalFields({...account(profile), previous:before, resultingAddress:resultAddress ?? 'none',
      changeId:change?.requestId, authorizingWallet:controller, earningsWallet:wallet ?? undefined,
      existingAccess:reviewed.destination?.access, currentlyAllowsReceiving:reviewed.destination?.receive,
      previousLocalWallet:reviewed.selected ?? undefined}),
    provision?.review,
    needsGrant && !reviewed.destination?.receive ? 'Allow the agent to receive at this address. Previous wallets keep their grants until revoked.'
      : 'Local receiving permissions stay unchanged.',
    'This applies to new task hires, Shop publications and accepted service quotes. Existing work keeps its original recipient.',
    'Login, fee wallet and spending permissions stay unchanged. Refunds require separate payment authorization at the original recipient.',
    ...[pair?.authorizer, pair?.destination].flatMap(request => request
      ? [request.challenge.message.split('\n').map(terminalText).join('\n')] : []),
  ].filter(Boolean).join('\n');
  await approve(prompt,review);
  let granted = false;
  const check = async () => {
    pin();
    await provision?.validate();
    if (!isDeepStrictEqual(expected(),await inspect())) throw changed();
    pin();
    if (change && proofsExpired(change)) throw new ProfileError('APPROVAL_EXPIRED','The payout proofs expired. Review the current destination again.');
  };
  const expected = () => granted && wallet ? withReceiveGrant(reviewed,wallet) : reviewed;
  try {
    if (!isDeepStrictEqual(before,await currentPayout(api,asset))) throw changed();
    await check();
    if (provision) { await provision.commit(); await check(); }
    const signatures = change && pair && controller && await signChange(pair,change,controller,check);
    if (needsGrant) {
      await saveEarningWallet(home,profile,wallet,true,true,{...reviewed,selected:reviewed.selected ?? undefined,destination:reviewed.destination!});
      granted = true;
      await check();
    }
    if (wallet) {
      const local = await localIdentity(ctx);
      if (local?.address !== wallet.address || local.network !== wallet.network || local.index !== wallet.index
        || local.directory !== wallet.directory || !local.permissions.receive) throw changed();
      await check();
    }
    if (change && signatures) {
      delete change.nanoIntent;
      change.signed = {...signatures,reviewDigest:mutationHash(expected())};
      journal.save(change);
      return await submit(change,false,check,pair);
    }
    const payout = await currentPayout(api,asset);
    if (!isDeepStrictEqual(before,payout)) throw changed();
    return {status:'ready',payout,optionalReceiver:receiverHint(wallet!)};
  } catch (error) {
    if (granted) process.stderr.write(`Local receiving was saved for ${wallet!.address}.\n`);
    if (!change?.signed) process.stderr.write('No payout completion was submitted.\n');
    throw error;
  }

  async function submit(change: Change, recovered: boolean, checkCurrent: () => Promise<void>, approved?: ReturnType<typeof payoutApprovals>) {
    let completed: Payout;
    try {
      completed = await completeChange(api,approved ?? payoutApprovals(profile,change,true),change,checkCurrent);
    } catch (error) {
      if (error instanceof ProfileError) {
        if (!recovered) journal.save(null);
      } else if (definitive(error)) {
        journal.save(null);
        process.stderr.write('Marketplace rejected the payout completion. Review the current destination again.\n');
      } else {
        process.stderr.write(`Payout completion is unconfirmed. Retry change ${change.requestId} with ${terminalText(resume)}\n`);
      }
      throw error;
    }
    const payout = await currentPayout(api,asset).catch(error => {
      process.stderr.write(`Marketplace completed change ${change.requestId}. Confirm the current destination with ${terminalText(resume)}\n`);
      throw error;
    });
    journal.save(null);
    const effective = payout.revision === completed.revision && payout.network === completed.network
      && payout.address === completed.address && payout.source === completed.source;
    return {status:!effective ? 'superseded' : clear ? 'cleared':'configured',
      changeId:change.requestId,recovered,completed,payout,
      ...(effective && change.wallet && {optionalReceiver:receiverHint(change.wallet)})};
  }
}

function proofsExpired(change: Change) {
  return [change.proofs?.authorizingProof,change.proofs?.destinationProof]
    .some(proof => proof && Date.parse(proof.expiresAt) <= Date.now());
}

function definitive(error: unknown) {
  return error instanceof MarketplaceApiError
    && (error.code === 'PAYOUT_PROOF_REJECTED' || [400,409,410,422].includes(error.httpStatus ?? 0));
}
function paused() {
  return new ProfileError('PAYOUT_PAUSED','This server has paused payout changes. Current routing and wallet settings are preserved.');
}
