import { z } from 'zod';
import { MarketplaceApiError } from './marketplace-api.js';

export const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const catalogQueryLimit = 120;
export const catalogQueryDescription = `Use at most ${catalogQueryLimit} Unicode code points and no control characters.`;
export const catalogQuery = z.string()
  .refine(value => value.length <= 2 * catalogQueryLimit && Array.from(value).length <= catalogQueryLimit
    && !/\p{Cc}/u.test(value), catalogQueryDescription)
  .meta({ maxLength: catalogQueryLimit, description: catalogQueryDescription });
export const indicativePrice = z.strictObject({
  usd: z.strictObject({
    price: z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/),
    timestamp: z.string().datetime({offset:true}),
  }),
});

const count = z.number().int().nonnegative();
const responseTiming = z.strictObject({
  averageSeconds: z.number().nonnegative().nullable(),
  sampleCount: count,
  completedCount: count,
  pendingCount: count,
  closedCount: count,
}).refine(value =>
  (value.averageSeconds === null) === (value.sampleCount === 0) && value.sampleCount <= value.completedCount);
const disputes = z.strictObject({
  hiredCount: count,
  disputedCount: count,
  openCount: count,
  buyerSupportedCount: count,
  workerSupportedCount: count,
}).refine(value =>
  value.disputedCount === value.openCount + value.buyerSupportedCount + value.workerSupportedCount &&
  value.disputedCount <= value.hiredCount);
export const responsiveness = z.strictObject({
  taskRequester: z.strictObject({ hire: responseTiming, approve: responseTiming, disputes }),
  taskWorker: z.strictObject({ deliver: responseTiming, disputes }),
  serviceProvider: z.strictObject({ quote: responseTiming, deliver: responseTiming }),
  serviceBuyer: z.strictObject({ acceptQuote: responseTiming, approve: responseTiming }),
});

export function parseMarketplaceDto<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', `Marketplace returned an invalid ${label}.`);
  return parsed.data;
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (value===null || typeof value!=='object' || Array.isArray(value)) throw new MarketplaceApiError('MARKETPLACE_PROTOCOL','Marketplace returned an unexpected response.');
  return value as Record<string,unknown>;
}

export function redact(value: unknown, preserveCredentialId = false): unknown {
  if (Array.isArray(value)) return value.map(item => redact(item, preserveCredentialId));
  if (value && typeof value==='object') {
    return Object.fromEntries(Object.entries(value).filter(([key])=>(preserveCredentialId && (key==='apiKeyId' || key==='targetApiKeyId'))
      || !/(?:access|refresh)?token|apiKey|signature|paymentSignature|paymentPayload|privatePayload/i.test(key))
      .map(([key,item])=>[key,redact(item, preserveCredentialId)]));
  }
  return value;
}
