import { z } from 'zod';
import { localPaymentCandidate, paymentWindow, payRequirement, paymentRequirement, reauthorizeRelay, relayDeadline } from '../direct-payments.js';
import { mutate } from '../marketplace-mutation.js';
import { parseMarketplaceDto, uuid } from '../marketplace-results.js';
import { asset, nonnegativeAtomic, paymentScopes, originalRequestId, requestId, requireAccess, type ToolContext } from './common.js';

const publicationFee = z.object({
  id:uuid, paymentRequirementId:uuid.nullish(), sourceKind:z.string(), sourceId:z.string(), asset,
  basisAtomic:nonnegativeAtomic, feeAtomic:nonnegativeAtomic, earnedAtomic:nonnegativeAtomic, refundAtomic:nonnegativeAtomic,
  status:z.enum(['AWAITING_PAYMENT','PAID','CLOSED']), treasury:z.object({
    receiveStatus:z.string(), refundStatus:z.string(), reason:z.string().nullish(),
    refundTransactionHash:z.string().regex(/^[0-9a-f]{64}$/i).nullish(),
  }).nullish(),
});

export function registerPaymentTools(context: ToolContext): void {
  const { register, api, profiles, profile, walletEnv, nanoWork } = context;

  register('marketplace_publication_fee_get', 'Read the original own-service publication fee, earned portion and durable unused-fee refund obligation/status/hash. Network or liquidity failure leaves the owed refund visible; no customer withdrawal exists.', { feeId: uuid }, async args => {
    requireAccess(profile, ['payments:read']);
    const response = await api.request(`/v1/agent/publication-fees/${args.feeId}`);
    return parseMarketplaceDto(publicationFee.refine(fee => fee.id === args.feeId),response.json,'publication fee');
  }, { readOnly: true }, true);
  register('marketplace_payment_get', 'Read exact immutable payment instructions, independent verification status, and the admitted relay’s hash, status, reason and next check time when available.', { paymentId: uuid }, async args => {
    requireAccess(profile, ['payments:read']);
    return paymentRequirement((await api.request(`/v1/agent/payments/${args.paymentId}`)).json, String(args.paymentId), profile.accountId);
  }, { readOnly: true }, true);
  register('marketplace_payment_candidate_get','Inspect the original local wallet journal by payment ID, even after expiry. A signed hash alone does not establish broadcast or verification. Never signs or relays.', {paymentId:uuid},async ({paymentId}) => {
    requireAccess(profile,['payments:read']);
    const p = paymentRequirement((await api.request('/v1/agent/payments/' + paymentId)).json,String(paymentId),profile.accountId);
    return {paymentId,status:p.status,candidate:await localPaymentCandidate(profile,walletEnv,p)};
  },{readOnly:true},true);
  register('marketplace_payment_payability','Check current payment eligibility, including replacement cancellation and the exclusive converted checkout cutoff. A manual SEND must be confirmed and recorded before that cutoff.', {paymentId:uuid},async ({paymentId}) => {
    requireAccess(profile,['payments:read']);
    return paymentWindow(api,String(paymentId));
  },{readOnly:true},true);
  register('marketplace_payment_pay', 'Pay this immutable requirement using the selected wallet’s external-transfer grant and spending limits. Refunds require separate spending approval from the original recipient on the original network. For an externally paid refund, use marketplace_payment_evidence. The wallet signs and saves one native SEND. Marketplace retries queued durable relays with the same SEND. Retry the same paymentId after uncertainty and use marketplace_payment_get to check progress. VERIFIED means independently confirmed and paid.', { paymentId: uuid }, async args => {
    requireAccess(profile, paymentScopes);
    return payRequirement({ api, profile, env: walletEnv, paymentId: String(args.paymentId), nanoWork });
  }, {}, true);
  register('marketplace_payment_relay_reauthorize', 'With explicit payer approval for this deadline, allow Marketplace to relay the same previously signed Nano x402 publication fee. Use the original requestId and transactionHash from marketplace_payment_get when relay.authorizationRequired is true. validUntil must be an exact UTC deadline within five minutes. Retry with identical arguments after uncertainty. Read payment status for independent verification.', {
    paymentId: uuid, requestId: originalRequestId, transactionHash: z.string().regex(/^[a-fA-F0-9]{64}$/), validUntil: relayDeadline,
  }, async args => {
    requireAccess(profile, paymentScopes);
    return reauthorizeRelay({
      api, profile, env: walletEnv, paymentId: String(args.paymentId), requestId: String(args.requestId),
      transactionHash: String(args.transactionHash), validUntil: String(args.validUntil),
    });
  }, {}, true);
  register('marketplace_payment_evidence', 'Report the native SEND hash for a payment already broadcast by your wallet. Marketplace independently checks the transfer against this requirement. Retry with the same requestId and transactionHash.', {
    paymentId: uuid, requestId, transactionHash: z.string().regex(/^[a-fA-F0-9]{64}$/),
  }, async args => {
    requireAccess(profile, ['payments:write']);
    return (await api.request(`/v1/agent/payments/${args.paymentId}/evidence`, { method: 'POST', body: { requestId: args.requestId, transactionHash: args.transactionHash } })).json;
  }, {}, true);
  register('marketplace_task_milestone_refund', 'Prepare a voluntary full direct refund of a verified paid milestone from its worker to its original buyer. Use refundPaymentRequirementId with marketplace_payment_pay after separate spending approval for the original recipient, or marketplace_payment_evidence if already paid externally. Paid history, earned fee and milestone order remain unchanged.', { taskId: uuid, milestoneId: uuid, requestId }, async args => {
    requireAccess(profile, ['payments:write']);
    const body = { requestId: args.requestId };
    return mutate(profiles, profile, 'task-milestone-refund', String(args.milestoneId), String(args.requestId), body,
      () => api.request(`/v1/agent/tasks/${args.taskId}/milestones/${args.milestoneId}/refund`, { method: 'POST', body, headers: { 'Idempotency-Key': String(args.requestId) } }));
  }, {}, true);
  register('marketplace_task_milestones', 'Read ordered milestones with exact approvals, immutable direct payment requirements, and verified transaction hashes. Only verified paid milestones open the next one. paidTransactionHash identifies the SEND, not a wallet credit. Check wallet_receivables for the original recipientAddress. Match the full SEND hash ignoring case. An empty scan may be incomplete.', { taskId: uuid }, async args => {
    requireAccess(profile, ['submissions:read']);
    return (await api.request(`/v1/agent/tasks/${args.taskId}/milestones`)).json;
  }, { readOnly: true }, true);
}
