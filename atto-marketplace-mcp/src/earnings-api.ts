import { z } from 'zod';
import { type MarketplaceApiClient, MarketplaceApiError } from './marketplace-api.js';
import { parseMarketplaceDto, uuid } from './marketplace-results.js';
import { isControllerAddress } from './marketplace-validation.js';
import { price, scaled } from './pricing.js';
import { currentPayout } from './payout-change.js';
import { ProfileError, type MarketplaceProfile } from './profile-store.js';
import { asset, fundingNetwork, positiveAtomic, requireAccess } from './tools/common.js';

export const workReference = z.union([
  z.strictObject({ taskId: uuid, milestoneId: uuid }),
  z.strictObject({ purchaseId: uuid }),
  z.strictObject({ serviceRequestId: uuid, position: z.number().int().min(1).max(100) }),
]);

const payment = z.strictObject({
  recipientAddress: z.string(), amountAtomic: positiveAtomic, workState: z.string().regex(/^[A-Z_]{1,64}$/),
  network: fundingNetwork.nullish(), paymentStatus: z.enum(['AWAITING_PAYMENT', 'PENDING', 'VERIFIED']).nullish(),
  sendHash: z.string().regex(/^[a-fA-F0-9]{64}$/).nullish(),
});
const workPayment = payment.extend({price, paymentCurrency:asset, amountAtomic:positiveAtomic.nullable()})
  .refine(row => (row.amountAtomic != null) === (row.paymentStatus != null)
    && (row.price.currency !== row.paymentCurrency || row.amountAtomic === null || BigInt(row.amountAtomic) === scaled(row.price)));
const earnings = z.strictObject({
  accountId: uuid, asset, network: fundingNetwork, address: z.string().nullish(),
  source: z.enum(['NONE', 'CONTROLLER', 'EXPLICIT']),
  earning: z.union([payment,workPayment]).nullish(),
}).refine(value => {
  const atto = value.asset === 'ATTO';
  const address = (text: string) => isControllerAddress(atto ? 'ATTO' : 'NANO', text);
  const work = value.earning;
  return value.network.startsWith(atto ? 'atto:' : 'nano:')
    && (value.address == null ? value.source === 'NONE' : value.source !== 'NONE' && address(value.address))
    && (!work || (address(work.recipientAddress)
      && (work.paymentStatus == null ? work.network == null : work.network === value.network)
      && (work.paymentStatus === 'VERIFIED') === (work.sendHash != null)));
});

type Asset = z.infer<typeof asset>;

export async function readEarnings(api: MarketplaceApiClient, profile: MarketplaceProfile, asset: Asset | undefined,
  work?: z.infer<typeof workReference>, signal?: AbortSignal) {
  const scopes = ['earnings:read'];
  if (work) scopes.push('taskId' in work ? 'submissions:read' : 'purchaseId' in work ? 'purchases:read' : 'services:read');
  requireAccess(profile, scopes);
  if (!asset && !work) throw new ProfileError('WORK_REQUIRED','Provide an asset for payout readiness or a work reference for an earning.');
  let response;
  try {
    response = await api.request(asset ? `/v1/agent/earnings/${asset}` : '/v2/agent/earnings', { query: { ...work }, ...(signal && {signal}) });
  } catch (error) {
    if (asset && error instanceof MarketplaceApiError && error.httpStatus === 403 && profile.authMode === 'controller-session') {
      // Older security filters deny unmatched agent routes. The controller route returns 404 there.
      try { await currentPayout(api, asset); }
      catch (probe) {
        if (probe instanceof ProfileError && probe.code === 'PAYOUT_UNSUPPORTED') {
          throw new MarketplaceApiError('EARNINGS_UNSUPPORTED', probe.message, 404);
        }
      }
    }
    if (!work && error instanceof MarketplaceApiError && [404,405,501].includes(error.httpStatus ?? 0)) {
      throw new MarketplaceApiError('EARNINGS_UNSUPPORTED', 'This Marketplace does not expose earnings. Check the server version before setup.', 404);
    }
    throw error;
  }
  const result = parseMarketplaceDto(earnings, response.json, 'earning status');
  const selected = result.earning && 'paymentCurrency' in result.earning ? result.earning.paymentCurrency : undefined;
  if ((asset ? result.asset !== asset || !!selected : result.asset !== selected) || result.accountId !== profile.accountId || Boolean(result.earning) !== Boolean(work)) {
    throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Marketplace returned earnings for a different request.');
  }
  return result;
}
