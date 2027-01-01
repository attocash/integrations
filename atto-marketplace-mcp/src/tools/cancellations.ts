import { z } from 'zod';
import { canonicalJson } from '../canonical-json.js';
import { cancellationConflict, MarketplaceApiError } from '../marketplace-api.js';
import { mutate } from '../marketplace-mutation.js';
import { parseMarketplaceDto, uuid } from '../marketplace-results.js';
import { instant, price, version } from '../pricing.js';
import { requireSession } from '../profile-store.js';
import { asset, positiveAtomic, requestId, type ToolContext } from './common.js';

const action = z.enum(['PROPOSE', 'ACCEPT', 'DECLINE', 'WITHDRAW']);
const status = z.enum(['PENDING', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'SUPERSEDED']);
const state = z.string().regex(/^[A-Z][A-Z_]*$/);
const milestones = z.array(z.strictObject({
  position: z.number().int().positive(), state, submissionId: uuid.nullable(), price,
  amountAtomic: positiveAtomic.nullable(), currency: asset.nullable(),
  paymentStatus: z.enum(['AWAITING_PAYMENT', 'PENDING', 'VERIFIED']).nullable(),
  refundStatus: z.enum(['NONE', 'REQUIRED', 'PREPARED', 'PENDING', 'REJECTED', 'REFUNDED']),
  effect: z.enum(['KEEP', 'CANCEL', 'REFUND', 'REVIEW', 'PAY']),
}).refine(row => (row.amountAtomic === null) === (row.currency === null)))
  .min(1).max(100).refine(rows => rows.every((row, i) => row.position === i + 1));

const taskVersions = { taskVersion: version, engagementVersion: version };
const quoteVersion = version.max(2_147_483_647);
const serviceVersions = { quoteVersion, orderVersion: version };
const taskFields = {
  taskId: uuid, ...taskVersions, taskState: z.enum(['IN_PROGRESS','COMPLETED','CANCELLED','EXPIRED']),
  engagementState: z.enum(['ACTIVE','DISPUTED','COMPLETED','CANCELLED']),
};
const serviceFields = { serviceRequestId: uuid, ...serviceVersions, orderState: z.enum(['AWAITING_FEE','ACTIVE','STOPPING','CLOSED']) };
const summary = {
  milestones, responseWindowSeconds: version.positive(), allowedActions: z.array(action),
  blockedReason: z.enum(['cancellation_payment_pending', 'cancellation_payment_due', 'cancellation_ineligible']).nullable(),
};
const proposal = { proposalId: uuid, status, createdAt: instant, deadlineAt: instant, autoAccepted: z.boolean(), decidedAt: instant.nullable(), milestones };
function validProposal(row: {autoAccepted:boolean; status:string; createdAt:string; deadlineAt:string}) {
  return (!row.autoAccepted || row.status === 'ACCEPTED') && Date.parse(row.deadlineAt) > Date.parse(row.createdAt);
}
const taskRole = z.enum(['BUYER', 'WORKER']);
const serviceRole = z.enum(['BUYER', 'PROVIDER']);
const taskView = z.strictObject({
  ...taskFields, ...summary, role: taskRole,
  proposal: z.strictObject({...proposal, ...taskVersions, proposerRole: taskRole}).refine(validProposal).nullable(),
}).refine(view => view.proposal?.status !== 'PENDING' ||
  (view.taskVersion === view.proposal.taskVersion && view.engagementVersion === view.proposal.engagementVersion));
const serviceView = z.strictObject({
  ...serviceFields, ...summary, role: serviceRole,
  proposal: z.strictObject({...proposal, ...serviceVersions, proposerRole: serviceRole}).refine(validProposal).nullable(),
}).refine(view => view.proposal?.status !== 'PENDING' ||
  (view.quoteVersion === view.proposal.quoteVersion && view.orderVersion === view.proposal.orderVersion));

const decisions = { ACCEPT: 'ACCEPTED', DECLINE: 'DECLINED', WITHDRAW: 'WITHDRAWN' } as const;
const descriptions = {
  PROPOSE: 'Propose ending work at the first unfinished position and cancelling all later work. Earlier payments stand. Review responseWindowSeconds first. Without a response a current proposal is automatically accepted after the deadline (default 7 days), subject to payment checks. Include the latest proposal ID even after a decision, or null initially.',
  ACCEPT: 'Accept the other account’s pending proposal before deadlineAt only with explicit approval of the reviewed consequences. This ends work at the first unfinished position and cancels all later work. Earlier payments stand.',
  DECLINE: 'Decline the other account’s pending proposal before deadlineAt. Work continues.',
  WITHDRAW: 'Withdraw your own pending proposal before deadlineAt. Work continues.',
};

export function registerCancellationTools({register, profiles, profileId, api}: ToolContext) {
  for (const domain of ['task', 'service'] as const) {
    const task = domain === 'task';
    const prefix = 'marketplace_' + domain + '_cancellation_';
    const idField = task ? 'taskId' : 'serviceRequestId';
    const ref = {[idField]: uuid};
    const path = (id: string) => '/v2/agent/' + (task ? 'tasks/' : 'service-requests/') + id + '/cancellations';
    const warning = task
      ? 'Review any OPEN submission. Approve and pay completed work first. Manual proposal and acceptance must each identify the exact unfinished attempt.'
      : 'Submitted work stays reviewable. The provider owes a separate full refund for undelivered prepaid work. Repayment can remain outstanding indefinitely.';

    async function read(id: string, signal: AbortSignal) {
      const {json} = await api.request(path(id), {auth:'controller-session', allowStatus:[200], signal});
      const view = task ? parseMarketplaceDto(taskView, json, 'Task cancellation')
        : parseMarketplaceDto(serviceView, json, 'Service cancellation');
      if (('taskId' in view ? view.taskId : view.serviceRequestId) !== id) {
        throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Marketplace returned cancellation details for another resource.');
      }
      return view;
    }

    register(prefix + 'get', 'Controller only, for both pricing generations. Read current allowedActions, versions and effects for every position. Check responseWindowSeconds and proposal.deadlineAt. An unanswered current proposal is automatically accepted after the deadline, subject to payment checks. autoAccepted means no participant response. Compare live milestones with the original proposal and matching work detail before deciding. ' + warning,
      ref, (args, signal) => read(String(args[idField]), signal), {readOnly:true}, true);

    for (const command of action.options) {
      const proposing = command === 'PROPOSE';
      const consenting = proposing || command === 'ACCEPT';
      const fields: Record<string, z.ZodType> = {
        ...ref, requestId,
        ...(task ? {expectedTaskVersion:version, expectedEngagementVersion:version}
          : {expectedQuoteVersion:version.lt(2_147_483_647), expectedOrderVersion:version}),
        ...(proposing ? {expectedLastProposalId:uuid.nullable()} : {proposalId:uuid}),
      };
      if (task && consenting) fields.unfinishedSubmissionId = uuid.optional()
        .describe('Only for an OPEN submission explicitly agreed unfinished. Never infer or prefill this ID.');
      const name = prefix + command.toLowerCase();
      register(name, descriptions[command] + ' Controller only. Read ' + prefix + 'get first. Retry uncertain commands with identical inputs and requestId. No funds move.' + (consenting ? ' ' + warning : ''),
        fields, async (args, signal) => {
          const profile = profiles.getProfile(profileId);
          requireSession(profile);
          const {[idField]: resource, requestId: key, proposalId, ...body} = args;
          const id = String(resource);
          const target = path(id) + (proposing ? '' : '/' + proposalId + '/' + command.toLowerCase());
          const acknowledgement = z.strictObject({
            ...(task ? taskFields : serviceFields), proposalId:uuid, action:z.literal(command),
            status:proposing ? status : z.literal(decisions[command]),
          }).refine(row => {
            if (proposing ? row.proposalId === body.expectedLastProposalId : row.proposalId !== proposalId) return false;
            if ('taskId' in row) {
              return row.taskId === id && row.taskVersion >= Number(body.expectedTaskVersion)
                && row.engagementVersion >= Number(body.expectedEngagementVersion)
                && (row.status !== 'ACCEPTED' || (row.taskState === 'CANCELLED' && row.engagementState === 'CANCELLED'));
            }
            return row.serviceRequestId === id && row.quoteVersion === body.expectedQuoteVersion
              && row.orderVersion >= Number(body.expectedOrderVersion)
              && (row.status !== 'ACCEPTED' || row.orderState === 'STOPPING' || row.orderState === 'CLOSED');
          });

          return mutate(profiles, profile, name, target, String(key), body, () =>
            api.request(target, {method:'POST', auth:'controller-session', headers:{'Idempotency-Key':String(key)},
              body, signal, allowStatus:[200]}), {
            // Only check new commands. An uncertain POST may already have changed the work or proposal.
            prepare: async () => {
              const view = await read(id, signal);
              const matches = 'taskId' in view
                ? view.taskVersion === body.expectedTaskVersion && view.engagementVersion === body.expectedEngagementVersion
                : view.quoteVersion === body.expectedQuoteVersion && view.orderVersion === body.expectedOrderVersion;
              if (!matches || (view.proposal?.proposalId ?? null) !== (proposing ? body.expectedLastProposalId : proposalId)) {
                throw cancellationConflict('cancellation_stale');
              }
              if (!proposing && view.proposal && (command === 'WITHDRAW') !== (view.role === view.proposal.proposerRole)) {
                throw new MarketplaceApiError('AUTHORIZATION_DENIED', 'Only the proposer can withdraw. Only the other participant can accept or decline.', 403);
              }
              if (!view.allowedActions.includes(command)) {
                if (proposing && view.proposal?.status === 'PENDING') throw cancellationConflict('cancellation_pending');
                if (!proposing && (view.proposal?.status !== 'PENDING' || !view.allowedActions.length)) throw cancellationConflict('cancellation_stale');
                if (view.blockedReason === null) {
                  throw new MarketplaceApiError('AUTHORIZATION_DENIED', 'This controller cannot perform that action. Check the current allowedActions.', 403);
                }
                throw cancellationConflict(view.blockedReason);
              }
              if (task && consenting) {
                const attempt = view.milestones.find(row => row.state === 'OPEN')?.submissionId ?? undefined;
                if (attempt !== body.unfinishedSubmissionId) {
                  throw new MarketplaceApiError('UNFINISHED_SUBMISSION', 'Review the OPEN position. Supply unfinishedSubmissionId only for its exact submission with explicit agreement that it is unfinished.');
                }
              }
            },
            pendingResultIdentity: canonicalJson(body),
            resultIdentityFields: ['action', 'status'],
            validateResult: value => {
              if (!acknowledgement.safeParse(value).success) {
                throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Invalid cancellation acknowledgement. Keep the original requestId and inputs for recovery.');
              }
            },
          });
        }, {destructive:consenting, idempotent:true}, true);
    }
  }
}
