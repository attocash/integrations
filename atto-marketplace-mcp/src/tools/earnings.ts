import { z } from 'zod';
import { inspectEarningReceipt } from '../earning-receipt.js';
import type { EarningWallet } from '../earning-wallet.js';
import { localWallet, readiness } from '../earning-readiness.js';
import { readEarnings, workReference } from '../earnings-api.js';
import { marketplaceCommand, shellQuote } from '../shell-quote.js';
import { asset, type ToolContext } from './common.js';

type Asset = EarningWallet['asset'];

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
        ...(context.walletEnv.MARKETPLACE_MCP_WALLET_HOST_COMMAND ? {
          notice: 'Earnings require the bundled wallet host. Use a separate local session without the custom wallet host to inspect or receive.',
        } : status !== 'READY' && status !== 'BACKGROUND_RUNNING' && (context.profile.authMode === 'controller-session' || address) && {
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
        ...earning, work, paymentStatus: earning.paymentStatus ?? null,
        wallet: matches ? recipient.info : null, receipt,
        receiving: readiness(recipient, earning.recipientAddress, network, earning.amountAtomic),
      } };
    }, { readOnly: true }, true);
}
