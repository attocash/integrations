import { z } from 'zod';
import { indicativePrice, uuid } from './marketplace-results.js';
import { MarketplaceApiError } from './marketplace-api.js';
import { asset, nonnegativeAtomic, positiveAtomic } from './tools/common.js';

export const priceCurrency = z.enum(['USD', 'ATTO', 'XNO']);
export const paymentCurrencies = z.array(asset).min(1).max(2).refine(values => new Set(values).size === values.length);
export const pricingFilters = { priceCurrency: priceCurrency.optional(), paymentCurrency: asset.optional() };
export const evidenceHash = z.string().regex(/^[a-f0-9]{64}$/);
export const version = z.number().int().nonnegative();
export const instant = z.iso.datetime({ offset: true });
export type Currency = z.infer<typeof asset>;

const decimal = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const scales = { USD: 6, ATTO: 9, XNO: 30 };
export type Price = {currency: keyof typeof scales; amount: string};

export function scaled({ currency, amount }: Price): bigint {
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.padEnd(scales[currency], '0'));
}

export const price = z.strictObject({
  currency: priceCurrency,
  amount: z.string().max(66,{abort:true}).regex(decimal,{abort:true})
    .describe('Positive decimal string. USD allows 6 fractional digits, ATTO 9 and XNO 30.'),
}).refine(value => {
  if ((value.amount.split('.')[1]?.length ?? 0) > scales[value.currency]) return false;
  const amount = scaled(value);
  return amount > 0n && amount < 10n ** 65n;
});

export function samePrice(a: Price, b: Price): boolean {
  return a.currency === b.currency && scaled(a) === scaled(b);
}

export function sameOptions(a: Currency[], b: Currency[]): boolean {
  return a.length === b.length && a.every(option => b.includes(option));
}

export function sumsToPrice(terms: {price: Price; milestones: {price: Price}[]}): boolean {
  return terms.milestones.every(m => m.price.currency === terms.price.currency)
    && terms.milestones.reduce((sum, m) => sum + scaled(m.price), 0n) === scaled(terms.price);
}

export const terms = { price, paymentCurrencies };
export const feeMaximum = z.partialRecord(asset, nonnegativeAtomic)
  .describe('One approved atomic maximum per fee being issued, including zero. Use {} when there is no new fee.');
const quoteId = uuid.nullable()
  .describe('Copy the exact private quoteId from this action’s preview. Use null for a native preview.');
export const feeConfirmation = { quoteId, maxFeeAtomic: feeMaximum };
export const paymentConfirmation = { quoteId, maxAmountAtomic: positiveAtomic };
const basisPoints = z.record(asset, z.number().int().min(0).max(10_000));
export const capabilities = z.object({
  version: z.literal(2), priceCurrencies: z.array(priceCurrency), paymentCurrencies,
  pairs: z.array(z.object({priceCurrency, paymentCurrency: asset, enabled: z.boolean(), available: z.boolean()})),
  feeRateBasisPoints: basisPoints, indicativeRates:z.partialRecord(asset,indicativePrice.shape.usd).optional(),
});
export const pricingPreview = z.object({
  quoteId, price, amountsAtomic: z.partialRecord(asset, positiveAtomic), feesAtomic: z.partialRecord(asset, nonnegativeAtomic),
  evidenceHash, reviewDeadline: instant.nullable(), commitDeadline: instant.nullable(),
  rates: z.partialRecord(asset, z.object({
    usd: z.string().regex(decimal).regex(/[1-9]/), observedAt: instant, source: z.string().min(1).max(256),
  })),
  feeRateBasisPoints: z.partialRecord(asset, z.number().int().min(0).max(10_000)),
}).refine(p => {
  const currencies = Object.keys(p.amountsAtomic) as Currency[];
  const converted = currencies.some(currency => currency !== p.price.currency);
  return currencies.length > 0 && converted === (p.quoteId !== null)
    && (converted ? !!p.reviewDeadline && !!p.commitDeadline && Date.parse(p.reviewDeadline) < Date.parse(p.commitDeadline)
      : p.reviewDeadline === null && p.commitDeadline === null)
    && (!converted || p.price.currency === 'USD' || !!p.rates[p.price.currency])
    && currencies.every(c => c !== p.price.currency ? !!p.rates[c] : BigInt(p.amountsAtomic[c]!) === scaled(p.price))
    && Object.keys(p.feesAtomic).every(key => {
      const c = key as Currency;
      return p.amountsAtomic[c] !== undefined && p.feeRateBasisPoints[c] !== undefined
        && BigInt(p.feesAtomic[c]!) === BigInt(p.amountsAtomic[c]!) * BigInt(p.feeRateBasisPoints[c]!) / 10_000n;
    });
});
export type PricingPreview = z.infer<typeof pricingPreview>;

export function bound(condition: unknown): asserts condition {
  if (!condition) throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Marketplace returned inconsistent pricing, participant or payment terms.');
}
