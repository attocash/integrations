import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inspectMarketplaceWalletSetup } from '@attocash/cli/internal-marketplace';
import { loadConfiguration, reviewNanoReceiveGrant, type NanoWalletConfiguration } from '@attocash/atto-marketplace-nano-adapter';
import { prepareAttoWalletSource } from './atto-setup.js';
import { matchesNanoTarget, readEarningWallet, type EarningWallet } from './earning-wallet.js';
import { prepareNanoWalletInteractive } from './nano-setup.js';
import type { Change, Payout } from './payout-change.js';
import { assertWalletDirectory, ProfileError, type MarketplaceProfile } from './profile-store.js';
import { attoAccess, nanoAccess } from './earning-readiness.js';
import { reviewedAttoPermissions } from './wallet-access.js';
import type { Prompt } from './terminal-input.js';
import { walletEnvironment, walletEnvironmentFrom } from './wallet-home.js';
import type { DeferredWalletPlan } from './wallet-plan.js';
import { readWalletMetadata } from './wallet-preferences.js';

type Asset = EarningWallet['asset'];
export type Context = { home:string; env:NodeJS.ProcessEnv; profile:MarketplaceProfile; asset:Asset };
export type Source = { directory?: string; index?: number; replace: boolean };

export function changed() {
  return new ProfileError('WALLET_CONFIGURATION_CHANGED', 'The wallet, permissions, controller or payout terms changed. Review the current settings again.');
}

export async function walletSource(ctx: Context, before: Pick<Payout,'network'>, source: Source, prompt: Prompt,
  resume?: Change): Promise<{wallet:EarningWallet; provision?:DeferredWalletPlan}> {
  const {home,asset,profile,env} = ctx;
  // Validate the selection before wallet preparation can prompt for or create a recovery wallet.
  const saved = readEarningWallet(home,profile,asset);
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
  const provision = await prepareNanoWalletInteractive({home,env:walletEnvironment(home,env),prompt,origin:profile.origin,
    audience:profile.audience,earningsNetwork:before.network,...(resumeIntent && {resumeIntent})});
  const wallet = {asset,...provision.wallet};
  if (resumeIntent && !isDeepStrictEqual(wallet,resume?.wallet)) throw changed();
  return {wallet, provision};
}

export async function controllerWallet({profile,home,env}: Context): Promise<EarningWallet> {
  const wallets = walletEnvironment(home,env);
  const atto = profile.controllerNetwork === 'ATTO';
  const directory = atto ? wallets.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR! : wallets.MARKETPLACE_MCP_NANO_CONTROLLER_DATA_DIR!;
  assertWalletDirectory(directory);
  const index = profile.controllerIndex;
  return {asset:atto ? 'ATTO':'XNO', directory, index, address:profile.controllerAddress,
    network:atto ? (await inspectMarketplaceWalletSetup({directory,index})).network : loadConfiguration(directory).network};
}

/** Bind the review to native identity and authority, including pending settings and the unchanged payer. */
export async function localReview({home,env,profile,asset}: Context, wallet: EarningWallet | null, controller?: EarningWallet,
  provision?: DeferredWalletPlan) {
  const payer = readWalletMetadata(home);
  const context = {profile, walletEnv:walletEnvironmentFrom(home,env,payer)};
  const target = wallet
    ? {selected:readEarningWallet(home,profile,asset), destination:await inspect(wallet,'destination')}
    : {selected:null, destination:null};
  const authorizer = controller && !isDeepStrictEqual(controller,wallet) ? await inspect(controller,'controller') : undefined;
  return {payer, ...target, authorizer};

  async function inspect(target: EarningWallet, role: 'destination' | 'controller') {
    const plan = role === 'destination' ? provision : undefined;
    const {directory,index,address,network} = target;
    assertWalletDirectory(directory, !!plan);
    if (target.asset === 'ATTO') {
      const native = await inspectMarketplaceWalletSetup({directory,index});
      if (native.address !== address || native.network !== network) throw changed();
      const permissions = reviewedAttoPermissions(payer,native);
      return {
        wallet:target, native:{atto:native}, receive:permissions.receive,
        access:{...attoAccess(context,target,native,permissions.externalTransfers),
          limits:native.formattedLimits,minimumRaw:native.settings.minReceiveRaw},
      };
    }
    const creating = plan && !existsSync(join(directory,'wallet.json'));
    const config = creating ? plan.intent.configuration as NanoWalletConfiguration : loadConfiguration(directory);
    if (!matchesNanoTarget(config,{address,index,network,origin:profile.origin,audience:profile.audience})) throw changed();
    const explicit = role === 'destination' && !creating && reviewNanoReceiveGrant(directory,config);
    return {
      wallet:target, native:{nano:config}, receive:explicit || config.grants.externalTransfers,
      access:{...nanoAccess(context,directory,config,explicit),limitsRaw:config.limits},
    };
  }
}

type Review = Awaited<ReturnType<typeof localReview>>;

export function selectionToSave(review: Review) {
  const {destination, selected} = review;
  if (destination && (!destination.receive || !isDeepStrictEqual(destination.wallet,selected))) return review;
}

/** Update only the reviewed grant. The controller may share this native wallet at another index. */
export function withReceiveGrant(review: NonNullable<ReturnType<typeof selectionToSave>>) {
  const expected = structuredClone(review);
  const destination = expected.destination;
  const wallet = destination.wallet;
  expected.selected = wallet;
  if (destination.receive) return expected;
  destination.receive = true;
  destination.access.explicitReceiveGrant = true;
  for (const snapshot of [expected.destination, expected.authorizer]) {
    const atto = snapshot?.native.atto;
    if (atto?.directory === wallet.directory) {
      atto.receiveIndexes = atto.addresses.filter(row => row.index === wallet.index || atto.receiveIndexes.includes(row.index))
        .map(row => row.index);
    }
  }
  return expected;
}
