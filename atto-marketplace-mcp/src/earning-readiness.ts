import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inspectReceivingStatus } from '@attocash/cli/internal-marketplace';
import { loadConfiguration, reviewNanoReceiveGrant, type NanoWalletConfiguration } from '@attocash/atto-marketplace-nano-adapter';
import { earningTarget, earningWalletEnvironment, type EarningWallet, requireBundledHost } from './earning-wallet.js';
import { selectedAttoWallet } from './wallet-access.js';
import { shellQuote } from './shell-quote.js';
import { hasScope, paymentScopes, type ToolContext } from './tools/common.js';
import type { MarketplaceProfile } from './profile-store.js';

type Asset = EarningWallet['asset'];

export function attoCanSpend(policy: ReturnType<typeof inspectReceivingStatus>['policy'], authorized: boolean) {
  return authorized && ![policy.perRequest, ...policy.rolling].some(rule => rule && Number(rule.amount) === 0);
}

export function nanoCanSpend(config: NanoWalletConfiguration) {
  return config.grants.externalTransfers && config.limits.maxPaymentAtomic !== '0' && config.limits.rolling24hAtomic !== '0';
}

export function paymentAccess(profile: MarketplaceProfile, nativeSpending: boolean, selected: boolean) {
  return { nativeSpending, marketplacePayments: nativeSpending && selected && paymentScopes.every(scope => hasScope(profile,scope)) };
}

export function receiveAccess(explicitReceiveGrant: boolean, receiveViaTransfers: boolean, nativeReceiveViaTransfers = receiveViaTransfers) {
  return {explicitReceiveGrant, receiveViaTransfers, nativeReceiveViaTransfers};
}

export function localWallet(context: Pick<ToolContext, 'profile' | 'walletEnv'>, asset: Asset, address?: string) {
  try {
    requireBundledHost(context.walletEnv);
    const env = earningWalletEnvironment(context.walletEnv, context.profile, asset, address);
    if (asset === 'ATTO') {
      const directory = env.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR!;
      if (!existsSync(join(directory, 'state.sqlite'))) return;
      const snapshot = inspectReceivingStatus(directory);
      const { permissions, ...account } = selectedAttoWallet(env, snapshot);
      const wallet = { asset, directory, ...account };
      const spending = attoCanSpend(snapshot.policy, snapshot.mcpAccess === 'spend' && snapshot.pool.indexes.includes(account.index));
      const access = paymentAccess(context.profile, spending, permissions.externalTransfers && directory === context.walletEnv.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR);
      const active = snapshot.addresses.find(row => row.index === account.index)!.active;
      return { wallet, info: {
        ...account, permissions, ...access,
        ...receiveAccess(snapshot.receiveIndexes.includes(account.index),permissions.externalTransfers,snapshot.mcpAccess === 'spend'),
        active, autoReceive: snapshot.settings.autoReceive, minimumAutomaticAmountAtomic: snapshot.settings.minReceiveRaw,
        background: { ...snapshot.backgroundReceive, ...receiverHint(wallet) },
      } };
    }
    const directory = env.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR!;
    if (!existsSync(join(directory, 'wallet.json'))) return;
    const config = loadConfiguration(directory, { readOnly: true });
    const target = earningTarget(env, asset);
    if (config.origin !== context.profile.origin || config.audience !== context.profile.audience
      || (target?.address && config.sourceAddress !== target.address)
      || (target?.index !== undefined && (config.derivationIndex !== target.index || config.network !== target.network))) return;
    const account = { index: config.derivationIndex, address: config.sourceAddress, network: config.network };
    const explicit = reviewNanoReceiveGrant(directory,config,{readOnly:true});
    const permissions = { receive: explicit || config.grants.externalTransfers, externalTransfers: config.grants.externalTransfers };
    const access = paymentAccess(context.profile, nanoCanSpend(config), directory === context.walletEnv.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR);
    return { wallet: { asset, directory, ...account }, info: { ...account, permissions, ...access, ...receiveAccess(explicit,permissions.externalTransfers) } };
  } catch {
    // Missing or unreadable local state cannot invalidate an independently verified Marketplace SEND.
    return undefined;
  }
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
