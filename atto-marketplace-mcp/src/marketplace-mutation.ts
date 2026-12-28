import { mutationHash } from './canonical-json.js';
import { MarketplaceApiError, type ApiResponse } from './marketplace-api.js';
import { asRecord } from './marketplace-results.js';
import { ProfileError, type MarketplaceProfile, type MarketplaceProfileStore } from './profile-store.js';

interface MutationOptions {
  prepare?: () => Promise<void>;
  pendingResultIdentity?: string;
  validateResult?: (result: unknown, source: 'response' | 'saved') => void;
  resultIdentityFields?: string[];
  resultReferences?: (result: Record<string,unknown>) => Record<string,unknown>;
  recoveryOnError?: (error: MarketplaceApiError) => object | undefined;
}

export async function mutate(
  store: MarketplaceProfileStore, profile: MarketplaceProfile, operation: string, target: string,
  requestId: string, payload: unknown, send: () => Promise<ApiResponse>, options: MutationOptions = {},
): Promise<unknown> {
  const requestHash = mutationHash({ operation, target, payload, accountId: profile.accountId });
  const identity = { profileId: profile.id, requestId, operation, target, requestHash };
  if (!store.getMutation(identity)) await options.prepare?.();
  const { pendingResultIdentity } = options;
  const reserved = JSON.stringify({ kind: 'MARKETPLACE_MUTATION_RECOVERY', pendingResultIdentity });
  const previous = store.beginMutation(identity, reserved);
  if (previous.state === 'COMPLETE') {
    options.validateResult?.(previous.resultIdentity === null ? null : JSON.parse(previous.resultIdentity), 'saved');
    return { requestId, recovered: true, resultIdentity: previous.resultIdentity };
  }
  const {pending,retryAt} = savedPendingIdentity(previous.resultIdentity);
  if (retryAt && retryAt > Date.now()) {
    throw new MarketplaceApiError('RETRY_LATER','Wait before retrying this exact command.',503,
      {retryAfterSeconds:Math.ceil((retryAt - Date.now()) / 1000)});
  }
  if (pendingResultIdentity !== undefined && pending !== pendingResultIdentity) {
    throw new ProfileError('IDEMPOTENCY_CONFLICT', 'This pending request is bound to different application content.');
  }

  const { json: result } = await send().catch(error => {
    if (!(error instanceof MarketplaceApiError)) throw error;
    const recovery = options.recoveryOnError?.(error);
    const delay = error.details?.retryAfterSeconds;
    const retryAt = typeof delay === 'number' && delay > 0 ? Date.now() + delay * 1000 : undefined;
    if (recovery || retryAt) {
      store.setPendingMutationResultIdentity(profile.id,requestId,requestHash,previous.resultIdentity,
        JSON.stringify({kind:'MARKETPLACE_MUTATION_RECOVERY',pendingResultIdentity,recovery,retryAt}));
    }
    throw error;
  });
  options.validateResult?.(result, 'response');
  const record = asRecord(result);
  const safeIdentity = Object.fromEntries(Object.entries(record).filter(([key]) =>
    /(?:id|state|version|replayed)$/i.test(key) || options.resultIdentityFields?.includes(key)));
  store.completeMutation(profile.id, requestId, requestHash, JSON.stringify({...safeIdentity,...options.resultReferences?.(record)}));
  return result;
}

function savedPendingIdentity(value: string | null) {
  try {
    const parsed = asRecord(value === null ? {} : JSON.parse(value));
    if (parsed.kind !== 'MARKETPLACE_MUTATION_RECOVERY' || parsed.command !== undefined
      || (parsed.pendingResultIdentity !== undefined && typeof parsed.pendingResultIdentity !== 'string')) {
      throw new Error('Invalid recovery record');
    }
    return {pending:parsed.pendingResultIdentity,retryAt:typeof parsed.retryAt === 'number' ? parsed.retryAt : undefined};
  } catch {
    throw new ProfileError('RECOVERY_REQUIRED', 'The saved Marketplace request has an invalid recovery record.');
  }
}
