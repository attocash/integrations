import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inspectMarketplaceWalletSetup, marketplacePaymentsUsable } from '@attocash/cli/internal-marketplace';
import { loadConfiguration, nanoReceiveAllowed, type NanoWalletConfiguration } from '@attocash/atto-marketplace-nano-adapter';
import { prepareAttoWalletSource } from './atto-setup.js';
import { earningWalletEnvironment, readEarningWallet, type EarningWallet } from './earning-wallet.js';
import { prepareNanoWalletInteractive } from './nano-setup.js';
import type { Payout } from './payout-change.js';
import { ProfileError, type MarketplaceProfile } from './profile-store.js';
import { shellQuote } from './shell-quote.js';
import type { Prompt } from './terminal-input.js';
import { managedWalletEnvironment } from './wallet-home.js';
import type { DeferredWalletPlan } from './wallet-plan.js';
import { readWalletSelection } from './wallet-preferences.js';
import { callWallet } from './wallet-process.js';
import { publicWalletIdentity } from './wallet-results.js';

type Asset = EarningWallet['asset'];
export type Context = { home:string; env:NodeJS.ProcessEnv; profile:MarketplaceProfile; asset:Asset };
export type Source = { directory?: string; index?: number; replace: boolean };

export function changed() {
  return new ProfileError('WALLET_CONFIGURATION_CHANGED', 'The wallet, permissions, controller or payout terms changed. Review the current settings again.');
}

export async function localIdentity({home,env,profile,asset}: Context, address?: string) {
  const selected = earningWalletEnvironment(managedWalletEnvironment(home, env), profile, asset, address);
  const atto = asset === 'ATTO';
  const directory = atto ? selected.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR! : selected.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR!;
  // A status request must not initialize a missing default wallet.
  if (!existsSync(join(directory, atto ? 'state.sqlite' : 'wallet.json'))) return undefined;
  const result = publicWalletIdentity(await callWallet(selected, {asset,operation:'identity.list',input:{}}));
  if (result.asset !== asset || address && result.address !== address) throw changed();
  return {directory, ...result};
}

export async function walletSource(ctx: Context, before: Pick<Payout,'network'>, source: Source, prompt: Prompt,
  resume?: EarningWallet | null): Promise<{wallet:EarningWallet; provision?:DeferredWalletPlan}> {
  const {home,asset,profile,env} = ctx;
  const defaults = managedWalletEnvironment(home, env);
  const saved = readEarningWallet(home, profile, asset);
  const preferred = source.directory || source.replace ? undefined : resume ?? saved;
  const directory = source.directory ?? preferred?.directory;
  if (asset === 'ATTO') {
    const index = source.index ?? preferred?.index;
    const {snapshot} = await prepareAttoWalletSource({home,env,prompt,network:before.network,
      ...(directory && {directory}), ...(index !== undefined && {controllerIndex:index})});
    if (index !== undefined && snapshot.index !== index) throw changed();
    return {wallet:{asset,directory:snapshot.directory,index:snapshot.index,address:snapshot.address,network:snapshot.network}};
  }
  if (directory && existsSync(join(directory,'wallet.json'))) {
    const config = loadConfiguration(directory);
    return {wallet:{asset,directory,index:config.derivationIndex,address:config.sourceAddress,network:config.network}};
  }
  if (source.directory || saved && !resume && !source.replace) throw changed();
  if (before.network !== 'nano:mainnet' && before.network !== 'nano:dev') throw changed();
  const provision = await prepareNanoWalletInteractive({home,env:defaults,prompt,origin:profile.origin,
    audience:profile.audience,earningsNetwork:before.network});
  return {wallet:{asset,...provision.wallet}, provision};
}

export async function controllerWallet({profile,home,env}: Context): Promise<EarningWallet> {
  const wallets = managedWalletEnvironment(home,env);
  const atto = profile.controllerNetwork === 'ATTO';
  const directory = atto ? wallets.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR! : wallets.MARKETPLACE_MCP_NANO_CONTROLLER_DATA_DIR!;
  const index = profile.controllerIndex;
  return {asset:atto ? 'ATTO':'XNO', directory, index, address:profile.controllerAddress,
    network:atto ? (await inspectMarketplaceWalletSetup({directory,index})).network : loadConfiguration(directory).network};
}

/** Bind the review to native identity and authority, including pending settings and the unchanged payer. */
export async function inspectWallet(ctx: Context, wallet: EarningWallet, provision?: DeferredWalletPlan) {
  const {home,profile,env} = ctx;
  const {directory,index,address,network} = wallet;
  const selected = managedWalletEnvironment(home,env);
  if (wallet.asset === 'ATTO') {
    const native = await inspectMarketplaceWalletSetup({directory,index});
    if (native.address !== address || native.network !== network) throw changed();
    const payer = readWalletSelection(home);
    const grant = payer?.attoAccess;
    const spending = marketplacePaymentsUsable(native);
    const marketplace = spending && directory === selected.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR && payer?.attoDirectory === directory
      && grant?.address === address && grant.index === index && grant.network === network && grant.fingerprint === native.fingerprint
      && grant.externalTransfers;
    const zero = [native.policy.perRequest,...native.policy.rolling].some(rule => rule && Number(rule.amount) === 0);
    return {
      wallet, native:{atto:native},
      receive:marketplace || native.receiveIndexes.includes(index),
      access:{nativeSpending:spending && !zero,marketplacePayments:marketplace && !zero,limits:native.formattedLimits,
        active:native.addresses.find(item => item.index === index)!.active,minimumRaw:native.settings.minReceiveRaw},
    };
  }
  const creating = provision && !existsSync(join(directory,'wallet.json'));
  const config = creating ? provision.intent.configuration as NanoWalletConfiguration : loadConfiguration(directory);
  if (config.sourceAddress !== address || config.derivationIndex !== index || config.network !== network
    || config.origin !== profile.origin || config.audience !== profile.audience) throw changed();
  const spending = config.grants.externalTransfers && config.limits.maxPaymentAtomic !== '0' && config.limits.rolling24hAtomic !== '0';
  return {
    wallet, native:{nano:config}, receive:!creating && nanoReceiveAllowed(directory,config),
    access:{nativeSpending:spending,marketplacePayments:spending && directory === selected.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR,
      limitsRaw:config.limits},
  };
}

export async function localReview(ctx: Context, wallet: EarningWallet | null, controller: EarningWallet | undefined,
  provision?: DeferredWalletPlan) {
  const {home,profile,asset} = ctx;
  const selected = wallet && readEarningWallet(home,profile,asset);
  const payer = readWalletSelection(home);
  const destination = wallet && await inspectWallet(ctx,wallet,provision);
  const authorizer = controller && !isDeepStrictEqual(controller,wallet) ? await inspectWallet(ctx,controller) : undefined;
  return {payer, selected, destination, authorizer};
}

/** Update only the reviewed grant. The controller may share this native wallet at another index. */
type Review = Awaited<ReturnType<typeof localReview>>;
export function withReceiveGrant(review: Review, wallet: EarningWallet): Review {
  const expected = structuredClone(review);
  expected.selected = wallet;
  if (expected.destination!.receive) return expected;
  expected.destination!.receive = true;
  for (const snapshot of [expected.destination, expected.authorizer]) {
    const atto = snapshot?.native.atto;
    if (atto?.directory === wallet.directory) {
      atto.receiveIndexes = atto.addresses.filter(row => row.index === wallet.index || atto.receiveIndexes.includes(row.index))
        .map(row => row.index);
    }
  }
  return expected;
}

export function receiverHint(wallet: EarningWallet) {
  if (wallet.asset !== 'ATTO') return undefined;
  return {
    command:`atto --data-dir ${shellQuote(wallet.directory)} wallet receive --background`,
    coverage:'Optional detached receiver for all active addresses in this wallet profile. It observes the configured minimum. Restart after reboot.',
  };
}
