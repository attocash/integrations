import { inspectReceivingStatus, type inspectMarketplaceWalletSetup } from '@attocash/cli/internal-marketplace';
import { loadConfiguration, reviewNanoReceiveGrant, type NanoWalletConfiguration } from '@attocash/atto-marketplace-nano-adapter';
import { earningTarget, earningWalletEnvironment, type EarningWallet, matchesNanoTarget, requireBundledHost } from './earning-wallet.js';
import { selectedAttoWallet } from './wallet-access.js';
import { shellQuote } from './shell-quote.js';
import { hasScope, paymentScopes, type ToolContext } from './tools/common.js';
import type { MarketplaceProfile } from './profile-store.js';

type Asset = EarningWallet['asset'];
type WalletContext = Pick<ToolContext, 'profile' | 'walletEnv'>;

export function attoCanSpend(policy: ReturnType<typeof inspectReceivingStatus>['policy'], authorized: boolean) {
  return authorized && ![policy.perRequest, ...policy.rolling].some(rule => rule && Number(rule.amount) === 0);
}

export function nanoCanSpend(config: NanoWalletConfiguration) {
  return config.grants.externalTransfers && config.limits.maxPaymentAtomic !== '0' && config.limits.rolling24hAtomic !== '0';
}

export function paymentAccess(profile: MarketplaceProfile, nativeSpending: boolean, selected: boolean) {
  return { nativeSpending, marketplacePayments: nativeSpending && selected && paymentScopes.every(scope => hasScope(profile,scope)) };
}

type AttoSnapshot = ReturnType<typeof inspectReceivingStatus> | Awaited<ReturnType<typeof inspectMarketplaceWalletSetup>>;

export function attoAccess({profile, walletEnv}: WalletContext, {directory,index}: EarningWallet, snapshot: AttoSnapshot, receiveViaTransfers: boolean) {
  const spend = ('mcpAccess' in snapshot ? snapshot.mcpAccess : snapshot.access) === 'spend';
  const spending = attoCanSpend(snapshot.policy, spend && snapshot.pool.indexes.includes(index));
  return {
    ...paymentAccess(profile, spending, receiveViaTransfers && directory === walletEnv.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR),
    explicitReceiveGrant: snapshot.receiveIndexes.includes(index), receiveViaTransfers, nativeReceiveViaTransfers: spend,
    active: snapshot.addresses.find(row => row.index === index)!.active,
  };
}

export function nanoAccess({profile, walletEnv}: WalletContext, directory: string, config: NanoWalletConfiguration, explicitReceiveGrant: boolean) {
  const receiveViaTransfers = config.grants.externalTransfers;
  return {
    ...paymentAccess(profile, nanoCanSpend(config), directory === walletEnv.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR),
    explicitReceiveGrant, receiveViaTransfers, nativeReceiveViaTransfers: receiveViaTransfers,
  };
}

export function localWallet(context: WalletContext, asset: Asset, address?: string) {
  try {
    requireBundledHost(context.walletEnv);
    const env = earningWalletEnvironment(context.walletEnv, context.profile, asset, address);
    if (asset === 'ATTO') {
      const directory = env.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR!;
      const snapshot = inspectReceivingStatus(directory);
      const { permissions, ...account } = selectedAttoWallet(env, snapshot);
      const wallet = { asset, directory, ...account };
      return { wallet, info: {
        ...account, permissions, ...attoAccess(context, wallet, snapshot, permissions.externalTransfers),
        autoReceive: snapshot.settings.autoReceive, minimumAutomaticAmountAtomic: snapshot.settings.minReceiveRaw,
        background: { ...snapshot.backgroundReceive, ...receiverHint(wallet) },
      } };
    }
    const directory = env.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR!;
    const config = loadConfiguration(directory, { readOnly: true });
    const target = earningTarget(env, asset);
    if (!target || !matchesNanoTarget(config, target)) return;
    const account = { index: config.derivationIndex, address: config.sourceAddress, network: config.network };
    const explicit = reviewNanoReceiveGrant(directory,config,{readOnly:true});
    const permissions = { receive: explicit || config.grants.externalTransfers, externalTransfers: config.grants.externalTransfers };
    return { wallet: { asset, directory, ...account }, info: { ...account, permissions, ...nanoAccess(context,directory,config,explicit) } };
  } catch {
    // Missing or unreadable local state cannot invalidate an independently verified Marketplace SEND.
    return undefined;
  }
}

// Prefer the actual route after a clear or a change on another device. Show a
// mismatched local selection only for diagnosis, never for a committed receipt.
export function payoutReadiness(context: WalletContext, {asset, address, network}: {asset: Asset; address?: string | null | undefined; network: string}) {
  const selected = (address && localWallet(context, asset, address)) || localWallet(context, asset);
  const receiving = readiness(selected, address, network);
  const ready = receiving === 'READY' || receiving === 'BACKGROUND_RUNNING';
  return {selected, receiving, ready};
}

export function readiness(local: ReturnType<typeof localWallet>, address: string | null | undefined, network: string, amount?: string) {
  if (!address) return 'PAYOUT_REQUIRED';
  if (!local) return 'WALLET_REQUIRED';
  if (local.wallet.address !== address || local.wallet.network !== network) return 'PAYOUT_MISMATCH';
  const { info } = local;
  if (info.permissions.receive) return 'READY';
  if ('background' in info && info.autoReceive && info.background.state === 'running' && !info.background.lastError && info.active
    && (!amount || BigInt(amount) >= BigInt(info.minimumAutomaticAmountAtomic))) return 'BACKGROUND_RUNNING';
  return 'RECEIVE_PERMISSION_REQUIRED';
}

export function receiverHint(wallet: EarningWallet) {
  if (wallet.asset !== 'ATTO') return undefined;
  return {
    command:`atto --data-dir ${shellQuote(wallet.directory)} wallet receive --background`,
    coverage:'Optional detached receiver for all active addresses in this wallet profile. It observes the configured minimum. Restart after reboot.',
  };
}
