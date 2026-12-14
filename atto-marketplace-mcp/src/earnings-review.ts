import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inspectMarketplaceWalletSetup, marketplacePaymentsUsable } from '@attocash/cli/internal-marketplace';
import { loadConfiguration, reviewNanoReceiveGrant, type NanoWalletConfiguration } from '@attocash/atto-marketplace-nano-adapter';
import { prepareAttoWalletSource } from './atto-setup.js';
import { readEarningWallet, type EarningWallet } from './earning-wallet.js';
import { prepareNanoWalletInteractive } from './nano-setup.js';
import type { Change, Payout } from './payout-change.js';
import { assertWalletDirectory, ProfileError, type MarketplaceProfile } from './profile-store.js';
import { attoCanSpend, localWallet, nanoCanSpend, paymentAccess, receiveAccess } from './earning-readiness.js';
import { reviewedAttoPermissions } from './wallet-access.js';
import type { Prompt } from './terminal-input.js';
import { walletEnvironmentFrom } from './wallet-home.js';
import type { DeferredWalletPlan } from './wallet-plan.js';
import { readWalletMetadata, type WalletSelection } from './wallet-preferences.js';

type Asset = EarningWallet['asset'];
export type Context = { home:string; env:NodeJS.ProcessEnv; profile:MarketplaceProfile; asset:Asset };
export type Source = { directory?: string; index?: number; replace: boolean };

export function changed() {
  return new ProfileError('WALLET_CONFIGURATION_CHANGED', 'The wallet, permissions, controller or payout terms changed. Review the current settings again.');
}

export function earningContext({home,env,profile}: Context) {
  return {profile,walletEnv:walletEnvironmentFrom(home,env,readWalletMetadata(home))};
}

export async function localIdentity(ctx: Context, address?: string) {
  const local = localWallet(earningContext(ctx),ctx.asset,address);
  return local && {...local.wallet,permissions:local.info.permissions};
}

export async function walletSource(ctx: Context, before: Pick<Payout,'network'>, source: Source, prompt: Prompt,
  resume?: Change): Promise<{wallet:EarningWallet; provision?:DeferredWalletPlan}> {
  const {home,asset,profile,env} = ctx;
  const saved = readEarningWallet(home, profile, asset);
  const preferred = source.directory || source.replace ? undefined : resume?.wallet ?? saved;
  const directory = source.directory ?? preferred?.directory;
  if (asset === 'ATTO') {
    const index = source.index ?? preferred?.index ?? (source.directory ? 0 : undefined);
    const {snapshot} = await prepareAttoWalletSource({home,env,prompt,network:before.network,earnings:true,
      ...(directory && {directory}), ...(index !== undefined && {controllerIndex:index})});
    if (index !== undefined && snapshot.index !== index) throw changed();
    return {wallet:{asset,directory:snapshot.directory,index:snapshot.index,address:snapshot.address,network:snapshot.network}};
  }
  if (directory && existsSync(join(directory,'wallet.json'))) {
    const config = loadConfiguration(directory);
    return {wallet:{asset,directory,index:config.derivationIndex,address:config.sourceAddress,network:config.network}};
  }
  const resumeIntent = resume?.nanoIntent;
  if (directory && !resumeIntent) throw changed();
  if (before.network !== 'nano:mainnet' && before.network !== 'nano:dev') throw changed();
  const provision = await prepareNanoWalletInteractive({home,env:earningContext(ctx).walletEnv,prompt,origin:profile.origin,
    audience:profile.audience,earningsNetwork:before.network,...(resumeIntent && {resumeIntent})});
  const wallet = {asset,...provision.wallet};
  if (resumeIntent && !isDeepStrictEqual(wallet,resume?.wallet)) throw changed();
  return {wallet, provision};
}

export async function controllerWallet({profile,home,env}: Context): Promise<EarningWallet> {
  const wallets = walletEnvironmentFrom(home,env,readWalletMetadata(home));
  const atto = profile.controllerNetwork === 'ATTO';
  const directory = atto ? wallets.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR! : wallets.MARKETPLACE_MCP_NANO_CONTROLLER_DATA_DIR!;
  assertWalletDirectory(directory);
  const index = profile.controllerIndex;
  return {asset:atto ? 'ATTO':'XNO', directory, index, address:profile.controllerAddress,
    network:atto ? (await inspectMarketplaceWalletSetup({directory,index})).network : loadConfiguration(directory).network};
}

/** Bind the review to native identity and authority, including pending settings and the unchanged payer. */
export async function inspectWallet(ctx: Context, wallet: EarningWallet, provision?: DeferredWalletPlan,
  selection: {payer: WalletSelection | undefined; controllerOnly?:boolean} = {payer:readWalletMetadata(ctx.home)}) {
  const {home,profile,env} = ctx;
  const {directory,index,address,network} = wallet;
  assertWalletDirectory(directory, !!provision);
  const selected = walletEnvironmentFrom(home,env,selection.payer);
  if (wallet.asset === 'ATTO') {
    const native = await inspectMarketplaceWalletSetup({directory,index});
    if (native.address !== address || native.network !== network) throw changed();
    const permissions = reviewedAttoPermissions(selection.payer,native);
    const spending = attoCanSpend(native.policy,marketplacePaymentsUsable(native));
    const marketplace = permissions.externalTransfers && directory === selected.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR;
    return {
      wallet, native:{atto:native}, receive:permissions.receive,
      access:{...paymentAccess(profile,spending,marketplace),
        ...receiveAccess(native.receiveIndexes.includes(index),permissions.externalTransfers,native.access === 'spend'),
        limits:native.formattedLimits,
        active:native.addresses.find(item => item.index === index)!.active,minimumRaw:native.settings.minReceiveRaw},
    };
  }
  const creating = provision && !existsSync(join(directory,'wallet.json'));
  const config = creating ? provision.intent.configuration as NanoWalletConfiguration : loadConfiguration(directory);
  if (config.sourceAddress !== address || config.derivationIndex !== index || config.network !== network
    || config.origin !== profile.origin || config.audience !== profile.audience) throw changed();
  const explicit = !selection.controllerOnly && !creating && reviewNanoReceiveGrant(directory,config);
  return {
    wallet, native:{nano:config}, receive:explicit || config.grants.externalTransfers,
    access:{...paymentAccess(profile,nanoCanSpend(config),directory === selected.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR),
      ...receiveAccess(explicit,config.grants.externalTransfers),limitsRaw:config.limits},
  };
}

export async function localReview(ctx: Context, wallet: EarningWallet | null, controller: EarningWallet | undefined,
  provision?: DeferredWalletPlan) {
  const {home,profile,asset} = ctx;
  const selected = wallet && readEarningWallet(home,profile,asset);
  const payer = readWalletMetadata(home);
  const destination = wallet && await inspectWallet(ctx,wallet,provision,{payer});
  const authorizer = controller && !isDeepStrictEqual(controller,wallet) ? await inspectWallet(ctx,controller,undefined,{payer,controllerOnly:true}) : undefined;
  return {payer, selected, destination, authorizer};
}

/** Update only the reviewed grant. The controller may share this native wallet at another index. */
type Review = Awaited<ReturnType<typeof localReview>>;
export function withReceiveGrant(review: Review, wallet: EarningWallet): Review {
  const expected = structuredClone(review);
  expected.selected = wallet;
  if (expected.destination!.receive) return expected;
  expected.destination!.receive = true;
  expected.destination!.access.explicitReceiveGrant = true;
  for (const snapshot of [expected.destination, expected.authorizer]) {
    const atto = snapshot?.native.atto;
    if (atto?.directory === wallet.directory) {
      atto.receiveIndexes = atto.addresses.filter(row => row.index === wallet.index || atto.receiveIndexes.includes(row.index))
        .map(row => row.index);
    }
  }
  return expected;
}
