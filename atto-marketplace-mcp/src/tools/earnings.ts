import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inspectReceivingStatus } from '@attocash/cli/internal-marketplace';
import { loadConfiguration, nanoReceiveAllowed } from '@attocash/atto-marketplace-nano-adapter';
import { z } from 'zod';
import { inspectEarningReceipt } from '../earning-receipt.js';
import { earningTarget, earningWalletEnvironment, type EarningWallet } from '../earning-wallet.js';
import { receiverHint } from '../earnings-review.js';
import { readEarnings, workReference } from '../earnings-api.js';
import { marketplaceCommand, shellQuote } from '../shell-quote.js';
import { selectedAttoWallet } from '../wallet-access.js';
import { asset, type ToolContext } from './common.js';

type Asset = EarningWallet['asset'];

function localWallet(context: ToolContext, asset: Asset, address?: string) {
  try {
    const env = earningWalletEnvironment(context.walletEnv, context.profile, asset, address);
    if (asset === 'ATTO') {
      const directory = env.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR!;
      if (!existsSync(join(directory, 'state.sqlite'))) return;
      const snapshot = inspectReceivingStatus(directory);
      const { permissions, ...account } = selectedAttoWallet(env, snapshot);
      const wallet = { asset, directory, ...account };
      const zeroCap = [snapshot.policy.perRequest, ...snapshot.policy.rolling].some(rule => rule && Number(rule.amount) === 0);
      const nativeSpending = !zeroCap && snapshot.mcpAccess === 'spend' && snapshot.pool.indexes.includes(account.index);
      const marketplacePayments = !zeroCap && permissions.externalTransfers && directory === context.walletEnv.MARKETPLACE_MCP_ATTO_WALLET_DATA_DIR;
      const active = snapshot.addresses.find(row => row.index === account.index)!.active;
      return { wallet, info: {
        ...account, permissions, nativeSpending, marketplacePayments, active, autoReceive: snapshot.settings.autoReceive, minimumAutomaticAmountAtomic: snapshot.settings.minReceiveRaw,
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
    const permissions = { receive: nanoReceiveAllowed(directory, config), externalTransfers: config.grants.externalTransfers };
    const nativeSpending = permissions.externalTransfers && config.limits.maxPaymentAtomic !== '0' && config.limits.rolling24hAtomic !== '0';
    const marketplacePayments = nativeSpending && directory === context.walletEnv.MARKETPLACE_MCP_NANO_WALLET_DATA_DIR;
    return { wallet: { asset, directory, ...account }, info: { ...account, permissions, nativeSpending, marketplacePayments } };
  } catch {
    // Missing or unreadable local state cannot invalidate an independently verified Marketplace SEND.
    return undefined;
  }
}

function readiness(local: ReturnType<typeof localWallet>, address: string | null | undefined, network: string, amount?: string) {
  if (!address) return 'PAYOUT_REQUIRED';
  if (!local) return 'WALLET_REQUIRED';
  if (local.wallet.address !== address || local.wallet.network !== network) return 'PAYOUT_MISMATCH';
  const { info } = local;
  if (info.permissions.receive) return 'READY';
  if ('background' in info && info.autoReceive && info.background.state === 'running' && !info.background.lastError && info.active
    && (!amount || BigInt(amount) >= BigInt(info.minimumAutomaticAmountAtomic))) return 'BACKGROUND_RUNNING';
  return 'RECEIVE_PERMISSION_REQUIRED';
}

export function registerEarningTools(context: ToolContext): void {
  context.register('marketplace_earning_status',
    'Check the destination for new work and local receiving access before applying. Optionally check one committed earning. VERIFIED proves a SEND. Only CREDITED proves wallet receipt. A running receiver does not prove connectivity. Never link a login or move funds for this check.',
    { asset, work: workReference.optional() }, async (args, signal) => {
      const asset = args.asset as Asset;
      const work = args.work as z.infer<typeof workReference> | undefined;
      const result = await readEarnings(context.api, context.profile, asset, work, signal);
      const { network, address, source, earning } = result;
      // A clear or a change from another device can restore a payer or a historical recipient.
      const selected = (address && localWallet(context, asset, address)) || localWallet(context, asset);
      const status = readiness(selected, address, network);
      const current = {
        asset, network, address: address ?? null, source, status, wallet: selected?.info ?? null,
        ...(status !== 'READY' && status !== 'BACKGROUND_RUNNING' && (context.profile.authMode === 'controller-session' || address) && {
          setupCommand: `${marketplaceCommand} earnings setup --asset ${asset} --home ${shellQuote(context.profiles.home)} --profile ${shellQuote(context.profileId)}`
            + (context.profile.authMode === 'scoped-api-key' ? ' --wallet-dir /absolute/path/to/existing/wallet' : ''),
          ...(context.profile.authMode === 'scoped-api-key' && asset === 'ATTO' && {
            indexHint: 'For a nonzero ATTO derivation index, include --index N with the matching account index.',
          }),
        }),
      };
      if (!earning) return current;

      // A replacement affects future work only. Never inspect a payment against a different local account.
      const recipient = selected?.wallet.address === earning.recipientAddress ? selected
        : localWallet(context, asset, earning.recipientAddress);
      const matches = recipient?.wallet.address === earning.recipientAddress && recipient.wallet.network === network;
      const receipt = !earning.sendHash ? null : matches
        ? await inspectEarningReceipt({ ...recipient.wallet, sendHash: earning.sendHash, amountAtomic: earning.amountAtomic })
        : { state: 'UNKNOWN' };
      return { ...current, earning: {
        ...earning, work, paymentStatus: earning.paymentStatus ?? 'AWAITING_PAYMENT',
        wallet: matches ? recipient.info : null, receipt,
        receiving: readiness(recipient, earning.recipientAddress, network, earning.amountAtomic),
      } };
    }, { readOnly: true }, true);
}
