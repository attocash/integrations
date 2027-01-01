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
  const { pendingResultIdentity } = options;
  const reservation = { kind: 'MARKETPLACE_MUTATION_RECOVERY', pendingResultIdentity };
  const reserved = JSON.stringify(reservation);

  // A throttled review has not sent the command. Preserve its delay without letting a retry skip review.
  async function prepare(previous?: string | null) {
    try { await options.prepare?.(); }
    catch (error) {
      const retryAt = retryDeadline(error);
      if (retryAt) {
        const delayed = JSON.stringify({...reservation, retryAt, needsPreparation:true});
        if (previous === undefined) store.beginMutation(identity, delayed);
        else store.setPendingMutationResultIdentity(profile.id, requestId, requestHash, previous, delayed);
      } else if (previous && error instanceof MarketplaceApiError && error.httpStatus !== undefined &&
        [400, 403, 404, 409, 422].includes(error.httpStatus)) {
        store.discardUnsentReview(identity, previous);
      }
      throw error;
    }
  }
  if (options.prepare && !store.getMutation(identity)) await prepare();
  const previous = store.beginMutation(identity, reserved);
  if (previous.state === 'COMPLETE') {
    if (options.validateResult) {
      let saved: unknown;
      try { saved = previous.resultIdentity === null ? null : JSON.parse(previous.resultIdentity); }
      catch { throw new ProfileError('RECOVERY_REQUIRED', 'The saved Marketplace acknowledgement is invalid. Keep the original command and requestId.'); }
      options.validateResult(saved, 'saved');
    }
    return { requestId, recovered: true, resultIdentity: previous.resultIdentity };
  }
  const {pending,retryAt,needsPreparation} = savedPendingIdentity(previous.resultIdentity);
  if (retryAt && retryAt > Date.now()) {
    throw new MarketplaceApiError('RETRY_LATER','Wait before retrying this exact command.',503,
      {retryAfterSeconds:Math.ceil((retryAt - Date.now()) / 1000)});
  }
  if (pendingResultIdentity !== undefined && pending !== pendingResultIdentity) {
    throw new ProfileError('IDEMPOTENCY_CONFLICT', 'This pending request is bound to different application content.');
  }

  if (needsPreparation) {
    await prepare(previous.resultIdentity);
    store.setPendingMutationResultIdentity(profile.id, requestId, requestHash, previous.resultIdentity, reserved);
    previous.resultIdentity = reserved;
  }
  const { json: result } = await send().catch(error => {
    if (!(error instanceof MarketplaceApiError)) throw error;
    const recovery = options.recoveryOnError?.(error);
    const retryAt = retryDeadline(error);
    if (recovery || retryAt) {
      store.setPendingMutationResultIdentity(profile.id,requestId,requestHash,previous.resultIdentity,
        JSON.stringify({...reservation,recovery,retryAt}));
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

function retryDeadline(error: unknown) {
  const delay = error instanceof MarketplaceApiError ? error.details?.retryAfterSeconds : undefined;
  return typeof delay === 'number' && delay > 0 ? Date.now() + delay * 1000 : undefined;
}

function savedPendingIdentity(value: string | null) {
  try {
    const parsed = asRecord(value === null ? {} : JSON.parse(value));
    if (parsed.kind !== 'MARKETPLACE_MUTATION_RECOVERY' || parsed.command !== undefined
      || (parsed.needsPreparation !== undefined && parsed.needsPreparation !== true)
      || (parsed.pendingResultIdentity !== undefined && typeof parsed.pendingResultIdentity !== 'string')) {
      throw new Error('Invalid recovery record');
    }
    return {pending:parsed.pendingResultIdentity, needsPreparation:parsed.needsPreparation === true,
      retryAt:typeof parsed.retryAt === 'number' ? parsed.retryAt : undefined};
  } catch {
    throw new ProfileError('RECOVERY_REQUIRED', 'The saved Marketplace request has an invalid recovery record.');
  }
}
