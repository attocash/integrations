import { isDeepStrictEqual } from 'node:util';
import { mutationHash } from './canonical-json.js';
import { defaultMarketplaceHome, defaultMarketplaceProfile } from './defaults.js';
import { readEarningWallet, requireBundledHost, saveEarningWallet } from './earning-wallet.js';
import { readEarnings } from './earnings-api.js';
import { changed, controllerWallet, localReview, needsSelection, walletSource, withReceiveGrant,
  type Context, type Source } from './earnings-review.js';
import { walletEnvironment } from './wallet-home.js';
import { localWallet, payoutReadiness, receiverHint } from './earning-readiness.js';
import { MarketplaceApiClient } from './marketplace-api.js';
import { isControllerAddress } from './marketplace-validation.js';
import { completeChange, currentPayout, definitive, payoutApprovals, payoutJournal, proofsExpired, signChange,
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
    if (command === 'revoke') return writeTerminalResult(await revoke(ctx, prompt, address), json);
    if (command === 'setup') requireBundledHost(env);
    const api = new MarketplaceApiClient(store,id);
    if (profile.authMode === 'scoped-api-key' && command !== 'clear') {
      const current = await readEarnings(api,profile,asset);
      return writeTerminalResult(command === 'status' ? status(ctx,current)
        : await selectForAgent(store,ctx,api,current,source,prompt),json);
    }
    // Session and server support precede wallet discovery, recovery prompts and any private change record.
    requireSession(profile);
    const before = await currentPayout(api,asset);
    writeTerminalResult(command === 'status' ? status(ctx,before)
      : await configure(store,api,ctx,before,command === 'clear',source,prompt),json);
  } finally { store.close(); }
}

function account(profile: MarketplaceProfile) {
  return {profileId:profile.id, origin:profile.origin, audience:profile.audience, accountId:profile.accountId,
    identityId:profile.identityId, controllerNetwork:profile.controllerNetwork, controllerAddress:profile.controllerAddress,
    controllerIndex:profile.controllerIndex};
}

function earningContext({home,env,profile}: Context) {
  return {profile,walletEnv:walletEnvironment(home,env)};
}

function availableWallet(ctx: Context, address?: string) {
  try { return localWallet(earningContext(ctx),ctx.asset,address); }
  catch { return undefined; }
}

function status(ctx: Context, payout: Payout | Awaited<ReturnType<typeof readEarnings>>) {
  requireBundledHost(ctx.env);
  const {selected, receiving, ready} = payoutReadiness(earningContext(ctx),payout);
  const local = selected && {...selected.wallet,...selected.info};
  const matches = ready || receiving === 'RECEIVE_PERMISSION_REQUIRED';
  const status = {
    PAYOUT_REQUIRED:'destination-required', WALLET_REQUIRED:'wallet-unavailable', PAYOUT_MISMATCH:'wallet-mismatch',
    RECEIVE_PERMISSION_REQUIRED:'receive-approval-required', READY:'ready', BACKGROUND_RUNNING:'ready',
  }[receiving];
  return {...account(ctx.profile), payout, local:local ?? 'unavailable', matches, receiving, status};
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
    const local = availableWallet(ctx);
    return {status:'no-separate-earnings-wallet',receive:local?.info.permissions.receive ?? null};
  }
  const review = await localReview(ctx,wallet);
  const {access} = review.destination!;
  await approve(prompt, [
    'Revoke the native receive grant for this wallet and account?',
    terminalFields({...account(profile),wallet,existingAccess:access}),
    'Other profiles sharing this grant also lose it.',
    access.receiveViaTransfers ? 'Existing payment permissions will still allow Marketplace receiving.'
      : access.nativeReceiveViaTransfers ? 'Native MCP spending access will still allow receiving outside Marketplace.'
      : 'This account has no transfer permission that permits receiving.',
    'Marketplace payouts, login and payment settings stay unchanged.',
  ].join('\n'));
  if (!isDeepStrictEqual(wallet,readEarningWallet(home,profile,asset,address))
    || !isDeepStrictEqual(review,await localReview(ctx,wallet))) throw changed();
  await saveEarningWallet(ctx,review,{enabled:false,terminalConfirmed:true});
  const local = availableWallet(ctx,wallet.address);
  return {status:'receive-grant-revoked',wallet,receive:local?.info.permissions.receive ?? null,
    ...(!local && {notice:'The grant was removed. Other receiving access could not be checked.'}),
    ...(local?.info.permissions.receive && {notice:'Existing permissions still allow receiving.'})};
}

/** A delegated profile may bind an existing wallet locally, never change the account destination. */
async function selectForAgent(store: MarketplaceProfileStore, ctx: Context, api: MarketplaceApiClient, current: Awaited<ReturnType<typeof readEarnings>>,
  source: Source, prompt: Prompt) {
  const {profile,asset} = ctx;
  if (!current.address) throw new ProfileError('PAYOUT_REQUIRED','Ask the account controller to configure the payout address first.');
  if (!source.directory || source.replace) throw new ProfileError('WALLET_SETUP_REQUIRED',
    'Use --wallet-dir with the existing wallet for the current payout address. Only a controller can replace the destination.');
  const {wallet} = await walletSource(ctx,current,source,prompt);
  if (wallet.address !== current.address || wallet.network !== current.network) throw changed();
  const review = await localReview(ctx,wallet);
  if (needsSelection(review)) {
    await approve(prompt, [
      'Select this existing payout wallet for receiving on the scoped profile.',
      terminalFields({...account(profile),wallet,existingAccess:review.destination?.access,currentlyAllowsReceiving:review.destination?.receive,previousLocalWallet:review.selected}),
      'The native receive grant applies to this wallet across local profiles. The login, payout and spending settings stay unchanged.',
    ].join('\n'));
    if (!isDeepStrictEqual(profile,store.getProfile(profile.id))
      || !isDeepStrictEqual(current,await readEarnings(api,profile,asset))
      || !isDeepStrictEqual(profile,store.getProfile(profile.id))) throw changed();
    await saveEarningWallet(ctx,review,{enabled:true,terminalConfirmed:true});
  }
  return status(ctx,await readEarnings(api,profile,asset));
}

async function configure(store: MarketplaceProfileStore, api: MarketplaceApiClient, ctx: Context, before: Payout,
  clear: boolean, source: Source, prompt: Prompt) {
  const {profile,home,asset} = ctx;
  const journal = payoutJournal(store,profile,before,clear);
  let saved = journal.prior;
  const resume = `${marketplaceCommand} earnings ${clear ? 'clear' : 'setup'} --asset ${asset} --home ${shellQuote(home)} --profile ${shellQuote(profile.id)}`;
  // SET and CLEAR have distinct legacy journals. An unconfirmed opposite action
  // must be reconciled before approving another change at the same revision.
  const checkOpposite = () => {
    const other = payoutJournal(store,profile,before,!clear).prior;
    if (other?.signed && other.before.revision === before.revision && !proofsExpired(other)) {
      throw new ProfileError('PAYOUT_PENDING', `An earlier signed change is unconfirmed. Resume earnings ${clear ? 'setup' : 'clear'} for this profile and asset first.`);
    }
  };
  const pin = () => {
    journal.check();
    if (!saved?.signed) checkOpposite();
    const current = store.getProfile(profile.id);
    requireSession(current);
    if (!isDeepStrictEqual(account(current),account(profile))) throw changed();
  };
  pin();
  if (saved?.signed && before.revision === saved.before.revision) {
    if (proofsExpired(saved)) {
      // The revision has not advanced. No old signatures are needed to select a replacement.
      journal.save(null);
      saved = undefined;
      checkOpposite();
    } else if (source.replace || source.directory && source.directory !== saved.wallet?.directory
        || source.index !== undefined && source.index !== saved.wallet?.index) {
      throw new ProfileError('PAYOUT_PENDING', `A signed change for ${saved.wallet?.address} is unconfirmed. No change was submitted. To resume it, run ${resume}. To choose another wallet, wait for the pending proofs to expire at ${saved.proofs?.authorizingProof.expiresAt} and check status again.`);
    }
  }
  if (saved?.signed) {
    const {wallet, before:original, signed} = saved;
    // At a later revision only an idempotent read of the recorded outcome can succeed.
    return submit(saved,async () => {
      pin();
      if (before.revision > original.revision) return;
      if (!before.changesEnabled) throw paused();
      const current = await localReview(ctx,wallet,await controllerWallet(ctx));
      if (!isDeepStrictEqual(before,original) || mutationHash(current) !== signed.reviewDigest) {
        journal.save(null);
        throw changed();
      }
      pin();
    });
  }

  if (clear && before.source !== 'EXPLICIT') return {status:'no-override',payout:before};
  if (clear) requireBundledHost(ctx.env);
  const choose = source.replace || source.directory !== undefined || source.index !== undefined;
  const resumeChange = saved && !source.replace && (!source.directory || source.directory === saved.wallet?.directory)
    && isDeepStrictEqual(before,saved.before) ? saved : undefined;
  const selected = !clear && !choose && !resumeChange && before.address ? availableWallet(ctx,before.address) : undefined;
  const existing = selected?.wallet.network === before.network ? selected.wallet : undefined;
  if (existing && selected?.info.permissions.receive) {
    const local = {...existing, permissions:selected.info.permissions};
    return {status:'ready',payout:before,local,optionalReceiver:receiverHint(existing)};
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
  if (controller) pin();
  const prepared = controller && await journal.prepare(api, controller, wallet, provision?.intent);
  const resultAddress = wallet?.address ?? before.fallbackAddress;
  const select = needsSelection(reviewed);
  if (wallet && !needsChange && !select) return {status:'ready',payout:before,optionalReceiver:receiverHint(wallet)};
  const review = [
    clear ? 'Clear the explicit earnings destination.' : !needsChange ? 'Keep the current earnings destination.'
      : before.address ? 'Replace the current earnings destination.' : 'Set the earnings destination.',
    terminalFields({...account(profile), previous:before, resultingAddress:resultAddress ?? 'none',
      changeId:prepared?.change.requestId, authorizingWallet:controller, earningsWallet:wallet ?? undefined,
      existingAccess:reviewed.destination?.access, currentlyAllowsReceiving:reviewed.destination?.receive,
      previousLocalWallet:reviewed.selected ?? undefined}),
    provision?.review,
    reviewed.destination && !reviewed.destination.receive ? 'Allow the agent to receive at this address. Previous wallets keep their grants until revoked.'
      : 'Local receiving permissions stay unchanged.',
    'This applies to new task hires, Shop publications and accepted service quotes. Existing work keeps its original recipient.',
    'Login, fee wallet and spending permissions stay unchanged. Refunds require separate payment authorization at the original recipient.',
    ...[prepared?.authorizer, prepared?.destination].flatMap(request => request
      ? [request.challenge.message.split('\n').map(terminalText).join('\n')] : []),
  ].filter(Boolean).join('\n');
  await approve(prompt,review);
  let expected = reviewed;
  const check = async () => {
    pin();
    await provision?.validate();
    if (!isDeepStrictEqual(expected,await inspect())) throw changed();
    pin();
    if (prepared && proofsExpired(prepared.change)) throw new ProfileError('APPROVAL_EXPIRED','The payout proofs expired. Review the current destination again.');
  };
  try {
    if (!isDeepStrictEqual(before,await currentPayout(api,asset))) throw changed();
    await check();
    if (provision) { await provision.commit(); await check(); }
    const signatures = prepared && await signChange(prepared,check);
    if (select) {
      await saveEarningWallet(ctx,reviewed,{enabled:true,terminalConfirmed:true});
      expected = withReceiveGrant(reviewed);
      await check();
    }
    if (wallet) {
      const local = localWallet(earningContext(ctx),asset);
      if (!local?.info.permissions.receive || !isDeepStrictEqual(local.wallet,wallet)) throw changed();
      await check();
    }
    if (prepared && signatures) {
      const {change} = prepared;
      delete change.nanoIntent;
      change.signed = {...signatures,reviewDigest:mutationHash(expected)};
      journal.save(change);
      return await submit(prepared,check);
    }
    const payout = await currentPayout(api,asset);
    if (!isDeepStrictEqual(before,payout)) throw changed();
    return {status:'ready',payout,optionalReceiver:receiverHint(wallet!)};
  } catch (error) {
    if (expected !== reviewed) process.stderr.write(`Local receiving was saved for ${wallet!.address}.\n`);
    if (!prepared?.change.signed) process.stderr.write('No payout completion was submitted.\n');
    throw error;
  }

  async function submit(request: Change | ReturnType<typeof payoutApprovals>, checkCurrent: () => Promise<void>) {
    const recovered = !('change' in request);
    const change = recovered ? request : request.change;
    let completed: Payout;
    try {
      completed = await completeChange(api,recovered ? payoutApprovals(profile,change,true) : request,checkCurrent);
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

function paused() {
  return new ProfileError('PAYOUT_PAUSED','This server has paused payout changes. Current routing and wallet settings are preserved.');
}
