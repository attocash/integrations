import { z } from 'zod';
import { canonicalJson, mutationHash } from '../canonical-json.js';
import { MarketplaceApiError, type RequestOptions } from '../marketplace-api.js';
import { mutate } from '../marketplace-mutation.js';
import { asRecord, parseMarketplaceDto } from '../marketplace-results.js';
import { bound, capabilities, pricingPreview, type Currency, type PricingPreview } from '../pricing.js';
import { ProfileError, requireSession } from '../profile-store.js';
import { originalRequestId, requireAccess, type ToolContext } from './common.js';

type Body = Record<string, unknown>;
type Review = PricingPreview | {preview: PricingPreview; termsHash: string};
type Access = string[] | 'controller';
type Confirm = {quoteId: string | null; maxAmountAtomic: string} | {quoteId: string | null; maxFeeAtomic: Partial<Record<Currency,string>>};

function recoveryOnError({httpStatus, code, details}: MarketplaceApiError) {
  if (httpStatus !== 409) return;
  switch (code) {
    case 'QUOTE_EXPIRED':
    case 'QUOTE_MISMATCH':
      return {state:'REJECTED', code, nextAction:'NEW_PREVIEW'};
    case 'APPLICATION_CONFLICT':
      return {state:'REJECTED', code, nextAction:'REFRESH_APPLICATIONS'};
    case 'PRICING_CONFLICT':
    case 'ALREADY_INVOICED':
      // Only PRICING_CONFLICT carries the API client's allowlisted UUIDs.
      return {state:'RECONCILE', code, nextAction:'CHECK_OBLIGATION', references:code === 'PRICING_CONFLICT' ? details : {}};
  }
}

async function pricingCapabilities({api}: ToolContext) {
  try {
    return parseMarketplaceDto(capabilities, (await api.request('/v2/pricing/capabilities', {auth:'none'})).json, 'pricing capabilities');
  } catch (error) {
    if (error instanceof MarketplaceApiError && [404,405,501].includes(error.httpStatus ?? 0)) {
      throw new MarketplaceApiError('PRICING_UNSUPPORTED', 'This server does not support v2 pricing. No legacy request was substituted.', error.httpStatus);
    }
    throw error;
  }
}

export type PricingTools = ReturnType<typeof registerPricingTools>;

export function registerPricingTools(context: ToolContext) {
  const {profile, profiles, api, register} = context;
  const writes = new Map<string, Access>();
  function authorize(access: Access) {
    if (access === 'controller') requireSession(profile);
    else requireAccess(profile, access);
  }

  function tool<S extends Record<string, z.ZodType>>(name: string, description: string, shape: S, access: Access,
    action: 'read' | 'write' | 'preview', run: (args: z.output<z.ZodObject<S>>) => Promise<unknown>) {
    if (action === 'write') writes.set('pricing-' + name,access);
    register('marketplace_v2_' + name, description, shape, async args => {
      authorize(access);
      return run(args as z.output<z.ZodObject<S>>);
    }, {readOnly: action === 'read', destructive: action === 'write'}, true);
  }

  async function get<T>(path: string, schema: z.ZodType<T>, options: RequestOptions = {}) {
    return parseMarketplaceDto(schema, (await api.request('/v2/' + path, options)).json, 'pricing response');
  }

  function command<T extends object>(name: string, path: string, key: string, body: Body, parse: (value: unknown) => T,
    options: {method?: 'PUT'; prepare?: (info: z.infer<typeof capabilities>) => Promise<void> | void;
      responseLimitBytes?: number; save?: string[]} = {}) {
    const target = '/v2/agent/' + path;
    return mutate(profiles, profile, 'pricing-' + name, target, key, body, async () => {
      const response = await api.request(target, {method: options.method ?? 'POST', body,
        headers: {'Idempotency-Key':key}, timeoutMs: 55_000, responseLimitBytes: options.responseLimitBytes});
      return {...response, json:parse(response.json)};
    }, {
      prepare: async () => {
        const info = await pricingCapabilities(context);
        await options.prepare?.(info);
      },
      pendingResultIdentity: canonicalJson(body),
      recoveryOnError,
      resultReferences: result => {
        if (!result.order) return {};
        const order = asRecord(result.order);
        const milestones = Array.isArray(order.milestones) ? order.milestones.map(item => {
          const {position, paymentRequirementId, refundPaymentRequirementId} = asRecord(item);
          return {position, paymentRequirementId, refundPaymentRequirementId};
        }) : [];
        return {feeId:order.feeId,feePaymentRequirementId:order.feePaymentRequirementId,milestones};
      },
      resultIdentityFields: ['status', 'paymentCurrency', 'amountAtomic', 'grossAtomic', 'paymentCutoff', ...(options.save ?? [])],
    });
  }

  // Bind even a quote-less native preview to its actor, action, version and exact choices.
  function reviewKey(path: string, body: Body, quoteId: string | null) {
    return mutationHash({origin:profile.origin, accountId:profile.accountId, path, body, quoteId});
  }
  async function preview<T extends Review>(path: string, body: Body, schema: z.ZodType<T>,
    check: (result: T) => void) {
    await pricingCapabilities(context);
    const response = await api.request('/v2/agent/' + path + '/preview', {method:'POST', body});
    const result = parseMarketplaceDto(schema, response.json, 'pricing preview');
    check(result);
    saveReview(path, body, result);
    return result;
  }

  function saveReview(path: string, body: Body, result: Review) {
    const review = 'preview' in result ? result.preview : result;
    const reviewedBody = 'termsHash' in result ? {...body,termsHash:result.termsHash} : body;
    const hash = reviewKey(path, reviewedBody, review.quoteId);
    profiles.putHandoff(profile.id, hash.slice(0,32), 'PRICING_PREVIEW', hash, 'REVIEW',
      canonicalJson(review), review.commitDeadline ? Date.parse(review.commitDeadline) : Number.MAX_SAFE_INTEGER);
  }

  function confirm<T extends object>(name: string, path: string, key: string, body: Body, confirmation: Confirm,
    parse: (value: unknown, review: PricingPreview) => T,
    options: {prepare?: (review: PricingPreview) => Promise<void> | void; responseLimitBytes?: number; save?: string[]} = {}) {
    const hash = reviewKey(path, body, confirmation.quoteId);
    const saved = profiles.getHandoff(profile.id, hash.slice(0,32));
    bound(saved.kind === 'PRICING_PREVIEW' && saved.requestHash === hash);
    const review = parseMarketplaceDto(pricingPreview, JSON.parse(saved.privatePayload), 'saved pricing preview');
    bound(review.quoteId === confirmation.quoteId);
    const amounts = Object.values(review.amountsAtomic);
    if ('maxAmountAtomic' in confirmation) {
      if (amounts.length !== 1 || BigInt(amounts[0]!) > BigInt(confirmation.maxAmountAtomic)) {
        throw new ProfileError('MAXIMUM_EXCEEDED', 'The reviewed payment exceeds the approved maximum.');
      }
    } else {
      const fees = Object.entries(review.feesAtomic);
      if (fees.length !== Object.keys(confirmation.maxFeeAtomic).length || fees.some(([asset, amount]) => {
        const max = confirmation.maxFeeAtomic[asset as Currency];
        return max === undefined || BigInt(amount) > BigInt(max);
      })) throw new ProfileError('FEE_MAXIMUM', 'Supply approved maxima covering exactly the fees in this preview, including zero fees.');
    }
    return command(name, path, key, {...body, ...confirmation}, value => parse(value, review), {
      ...options, prepare: async () => options.prepare?.(review),
    });
  }

  register('marketplace_pricing_capabilities', 'Read supported price and settlement currencies, fee percentages and live conversion availability. USD is a pricing unit only. Never drop unavailable choices automatically.',
    {}, () => pricingCapabilities(context), {readOnly:true}, true);
  register('marketplace_pricing_recovery', 'Recover a v2 command by its original requestId. Retry only PENDING commands unchanged. For REJECTED follow nextAction and use a new requestId. For RECONCILE check the referenced obligation before acting.',
    {requestId:originalRequestId}, async ({requestId}) => {
      const row = context.profiles.getMutationByRequestId(context.profileId, String(requestId));
      const access = row && writes.get(row.operation);
      if (!access || !row || row.resultIdentity === null) {
        throw new ProfileError('RECOVERY_REQUIRED', 'No matching pricing command exists for this profile.');
      }
      authorize(access);
      const result = asRecord(JSON.parse(row.resultIdentity));
      const info = {requestId, tool:'marketplace_v2_' + row.operation.slice('pricing-'.length), path:row.target, state:row.state};
      if (row.state === 'COMPLETE') return {...info, result};
      bound(result.kind === 'MARKETPLACE_MUTATION_RECOVERY' && typeof result.pendingResultIdentity === 'string');
      const body = asRecord(JSON.parse(result.pendingResultIdentity));
      bound(row.requestHash === mutationHash({operation:row.operation,target:row.target,payload:body,accountId:profile.accountId}));
      if (Array.isArray(body.fileIds) && body.fileIds.length) requireAccess(profile,['files:write']);
      if (result.recovery) return {...info,...asRecord(result.recovery)};
      return {...info, body, retryAt:result.retryAt};
    }, {readOnly:true}, true);
  return {tool,get,command,preview,confirm};
}
