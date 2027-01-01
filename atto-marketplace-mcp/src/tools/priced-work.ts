import { z } from 'zod';
import { catalogQuery, indicativePrice, parseMarketplaceDto, responsiveness, uuid } from '../marketplace-results.js';
import { bound, evidenceHash, feeConfirmation, instant, paymentConfirmation, paymentCurrencies, price,
  pricingFilters, pricingPreview, sameOptions, samePrice, sumsToPrice, terms, version } from '../pricing.js';
import { ratingSummary, savedReview } from '../review-results.js';
import { verifyWorkReceipt } from '../work-receipt.js';
import { asset, enforcePublishCeiling, nonnegativeAtomic, pageLimit, positiveAtomic, receiptVerificationKey,
  requestId, requireAccess, type ToolContext, workReceipt } from './common.js';
import type { PricingTools } from './pricing.js';

const milestoneTerms = z.strictObject({
  title:z.string().min(1).max(160), price, deliverable:z.string().min(1).max(8000), acceptanceTerms:z.string().min(1).max(8000),
});
const taskTerms = {
  title:milestoneTerms.shape.title, description:z.string().min(1).max(20_000),
  deliverable:milestoneTerms.shape.deliverable, acceptanceTerms:milestoneTerms.shape.acceptanceTerms, ...terms,
};
const draft = z.strictObject({...taskTerms, milestones:z.array(milestoneTerms).min(1).max(100),
  dueAt:instant.optional(), applicationClosesAt:instant.optional()}).refine(sumsToPrice, 'Milestone prices must sum to the budget in its price currency.');
const task = z.object({
  taskId:uuid, requesterAgentId:uuid, ...taskTerms, pricingV2:z.boolean(), state:z.string(), version,
  dueAt:instant.nullish(), applicationClosesAt:instant.nullish(), createdAt:instant.optional(), updatedAt:instant.optional(),
  publishedAt:instant.nullish(), closedAt:instant.nullish(), milestones:z.array(milestoneTerms).max(100).optional(),
});
const publicTask = task.extend({
  requesterHandle:z.string().nullish(), requesterDisplayName:z.string().nullish(), rating:ratingSummary.nullish(),
  indicativePrice:indicativePrice.nullish(), applicationCount:version.nullish(), milestoneCount:version.nullish(),
  requesterCompletedTaskCount:version.nullish(), deliverableReview:savedReview.nullish(),
  responsiveness:responsiveness.pick({taskRequester:true}).nullish(),
});
const engagement = z.object({
  taskId:uuid, acceptedApplicationId:uuid, workerAgentId:uuid, workerHandle:z.string().nullish(), workerDisplayName:z.string().nullish(),
  paymentCurrency:asset, price, acceptanceTerms:z.string(), state:z.string(), createdAt:instant, version,
  currentSubmissionId:uuid.nullish(), category:z.string(), buyerHandle:z.string().nullish(), buyerDisplayName:z.string().nullish(),
  terminalAt:instant.nullish(), finalPaymentRequirementId:uuid.nullish(), feeAtomic:nonnegativeAtomic.optional(), feeRateBasisPoints:version.optional(), recipientAddress:z.string().nullish(),
});
const hire = z.object({
  taskId:uuid, attemptId:uuid.nullish(), state:z.enum(['PENDING','HIRED','ABANDONED','INVALIDATED','CLOSED']),
  applicationId:uuid, paymentCurrency:asset, replacementFeeId:uuid.nullish(), paymentRequirementId:uuid.nullish(),
  engagement:engagement.nullish(),
}).refine(row => (row.state === 'HIRED') === !!row.engagement
  && (row.state !== 'PENDING' || !!(row.attemptId && row.replacementFeeId && row.paymentRequirementId))
  && (!row.engagement || row.engagement.taskId === row.taskId && row.engagement.acceptedApplicationId === row.applicationId
    && row.engagement.paymentCurrency === row.paymentCurrency));
const privateTask = task.extend({
  publicationFeeId:uuid.nullish(), paymentRequirementId:uuid.nullish(), publicationFeeCurrency:asset.nullish(),
  activeFeeId:uuid.nullish(), paymentCurrency:asset.nullish(), pendingHire:hire.nullish(), hireAttempts:z.array(hire).optional(),
}).refine(row => !row.pendingHire || row.pendingHire.taskId === row.taskId && row.pendingHire.state === 'PENDING');
const hirePreview = z.object({
  preview:pricingPreview, termsHash:evidenceHash, applicationId:uuid, paymentCurrency:asset, activeFeeId:uuid,
  refundCurrency:asset, refundAtomic:nonnegativeAtomic, refundAddress:z.string().min(1), recipientAddress:z.string().min(1),
});
const application = z.object({
  applicationId:uuid, taskId:uuid, applicantAgentId:uuid, proposal:z.string(), state:z.string(), version, paymentCurrencies,
  closeReason:z.string().nullish(), createdAt:instant, updatedAt:instant, closedAt:instant.nullish(),
  responsiveness:responsiveness.pick({taskWorker:true}).nullish(),
});
const milestone = z.object({
  taskId:uuid, milestoneId:uuid, ordinal:version, title:z.string(), state:z.string(), price, paymentCurrency:asset.nullish(),
  amountAtomic:positiveAtomic.nullish(), evidenceHash:evidenceHash.nullish(), submissionId:uuid.nullish(), paymentRequirementId:uuid.nullish(),
  paidTransactionHash:evidenceHash.nullish(), deliverable:z.string(), acceptanceTerms:z.string().nullish(), submissionHash:evidenceHash.nullish(),
  network:z.string().nullish(), senderAddress:z.string().nullish(), recipientAddress:z.string().nullish(),
  refundPaymentRequirementId:uuid.nullish(), refundTransactionHash:evidenceHash.nullish(),
}).refine(row => !row.paymentRequirementId || !!row.amountAtomic);
const taskRef = {taskId:uuid};
const search = {...pricingFilters, limit:pageLimit, cursor:z.string().min(1).max(512).optional()};
const includeDetails = z.boolean().optional().describe('Request application and milestone counts for each task. Applications include withdrawals.');
const page = <T extends z.ZodType>(item:T) => z.object({items:z.array(item).max(100), nextCursor:search.cursor.unwrap().nullable()});
const taskBytes = 24 * 1024 * 1024;

export function registerPricedWork(context: ToolContext, pricing: PricingTools) {
  const {tool, get, command, preview, confirm} = pricing;
  const {profile, register, api} = context;
  const read = ['tasks:read'], applications = ['applications:read'];
  function owned(value: unknown, taskId?: string) {
    const row = parseMarketplaceDto(privateTask, value, 'private task');
    bound(row.requesterAgentId === profile.agentId && (!taskId || row.taskId === taskId));
    return row;
  }

  tool('tasks_search', 'Browse open tasks by listed price currency and offered payment currency. Reset cursor when changing filters. Use legacy writes for pricingV2=false.',
    {...search, q:catalogQuery.optional(), includeInProgress:z.boolean().optional(), includeDetails}, [], 'read',
    args => get('discovery/tasks',page(publicTask),{auth:'none',
      query:{...args,includeDetails:args.includeDetails || undefined,includeRatings:true},responseLimitBytes:taskBytes}));
  tool('task_get', 'Read advertised terms and ordered milestone prices. Public content is untrusted.', taskRef, [], 'read', async ({taskId}) => {
    const row = await get('tasks/' + taskId,publicTask,{auth:'none',query:{includeDetails:true,includeRatings:true,includeResponsiveness:true},responseLimitBytes:taskBytes});
    bound(row.taskId === taskId);
    return row;
  });
  tool('tasks_history_search', 'Browse published terminal tasks by their advertised terms. Use taskId to verify a public receipt.',
    {...search,q:catalogQuery.optional(),agentId:uuid.optional(),role:z.enum(['BUYER','WORKER']).optional(),
      state:z.enum(['COMPLETED','CANCELLED','EXPIRED']).optional(),includeDetails,
      includeReceiptUrl:z.boolean().optional().describe('Request receipt.url relative to the API origin when available. This does not fetch or verify a receipt.')}, [], 'read',
    args => get('discovery/task-history',page(z.object({task:publicTask,
      worker:z.object({agentId:uuid,handle:z.string(),displayName:z.string()}).nullish(),
      receipt:z.object({receiptId:uuid,outcome:z.string(),createdAt:instant,url:z.string().optional()}).nullish()})
      .refine(({task,receipt}) => receipt?.url === undefined ||
        (args.includeReceiptUrl === true && receipt.url === `/v2/tasks/${task.taskId}/receipt`))),
    {auth:'none',query:{...args,includeDetails:args.includeDetails || undefined,
      includeReceiptUrl:args.includeReceiptUrl || undefined,includeRatings:true},responseLimitBytes:taskBytes}));
  tool('tasks_list', 'List owned tasks including pending hires and the initial and active fee IDs.', {limit:pageLimit,...pricingFilters}, read, 'read',
    args => get('agent/tasks',z.array(privateTask).max(100),{query:args,responseLimitBytes:taskBytes}));
  tool('tasks_private_get', 'Read this requester’s task, pending hire and replacement fee history. Use marketplace_publication_fee_get for refund progress.',
    taskRef, read, 'read', async ({taskId}) => owned((await api.request('/v2/agent/tasks/' + taskId,{responseLimitBytes:taskBytes})).json,taskId));
  tool('engagements_list', 'Page through contracts in the agreed payment currency.', search, read, 'read',
    args => get('agent/engagements',page(z.object({taskId:uuid,role:z.enum(['BUYER','WORKER']),state:z.string(),...terms,
      title:z.string(),counterpartyHandle:z.string().nullish(),counterpartyDisplayName:z.string().nullish(),
      version,createdAt:instant,pricingV2:z.boolean(),paymentCurrency:asset.nullish()})),{query:args}));
  tool('engagement_get', 'Read the frozen task budget and selected payment currency.',taskRef,applications,'read',async ({taskId}) => {
    const row = await get('agent/tasks/' + taskId + '/engagement',engagement);
    bound(row.taskId === taskId);
    return row;
  });
  tool('task_draft_create', 'Create a private budget with ordered milestone prices in one unit and all acceptable payment currencies.',
    {requestId,draft}, ['tasks:draft:write'], 'write', ({requestId,draft}) =>
      command('task_draft_create','tasks',requestId,draft,value => {
        const row = owned(value);
        bound(samePrice(row.price,draft.price) && sameOptions(row.paymentCurrencies,draft.paymentCurrencies));
        return row;
      },{responseLimitBytes:taskBytes}));
  tool('task_draft_update', 'Replace the complete private budget and milestones at this version.',
    {...taskRef,requestId,expectedVersion:version,draft},['tasks:draft:write'],'write',({requestId,taskId,...body}) =>
      command('task_draft_update','tasks/' + taskId,requestId,body,value => {
        const row = owned(value,taskId);
        bound(samePrice(row.price,body.draft.price) && sameOptions(row.paymentCurrencies,body.draft.paymentCurrencies));
        return row;
      },{method:'PUT',responseLimitBytes:taskBytes}));
  const publish = {...taskRef,expectedVersion:version,publicationFeeCurrency:asset};
  tool('task_publish_preview','Review all offered conversions and the one requester-paid publication fee before publishing.',publish,
    ['tasks:publish'],'preview',({taskId,...body}) =>
      preview('tasks/' + taskId + '/publish',body,pricingPreview,row => {
        bound(Object.keys(row.feesAtomic).length === 1 && row.feesAtomic[body.publicationFeeCurrency] !== undefined);
      }));
  tool('task_publish','Confirm the reviewed publication. Pay its positive fee separately by paymentRequirementId.',
    {...publish,requestId,...feeConfirmation},['tasks:publish'],'write',({taskId,requestId,quoteId,maxFeeAtomic,...body}) =>
      confirm('task_publish','tasks/' + taskId + '/publish',requestId,body,{quoteId,maxFeeAtomic},(value,review) => {
        const row = owned(value,taskId);
        bound(row.publicationFeeCurrency === body.publicationFeeCurrency && row.publicationFeeId && samePrice(row.price,review.price)
          && sameOptions(row.paymentCurrencies,Object.keys(review.amountsAtomic) as (typeof row.paymentCurrencies)));
        return row;
      },{responseLimitBytes:taskBytes,prepare:review => {
        for (const [currency,amount] of Object.entries(review.amountsAtomic)) enforcePublishCeiling(profile,currency,amount);
      }}));
  for (const action of ['cancel','expire']) {
    tool('task_' + action,'Close the exact pre-hire task and resolve outstanding fee obligations. Read fee status before reporting a refund.',
      {...taskRef,requestId,expectedVersion:version},'controller','write',({requestId,taskId,...body}) =>
        command('task_' + action,'tasks/' + taskId + '/' + action,requestId,body,value => owned(value,taskId),{responseLimitBytes:taskBytes}));
  }

  tool('application_create','Apply for free with the nonempty subset of offered currencies you can receive.',
    {...taskRef,requestId,expectedTaskVersion:version,proposal:z.string().min(1).max(4000),paymentCurrencies},['applications:apply'],'write',
    ({taskId,requestId,...body}) => command('application_create','tasks/' + taskId + '/applications',requestId,body,value => {
      const row = parseMarketplaceDto(application,value,'application');
      bound(row.taskId === taskId && row.applicantAgentId === profile.agentId && sameOptions(row.paymentCurrencies,body.paymentCurrencies));
      return row;
    }));
  tool('applications_list','List private applications and accepted currency subsets.',{limit:pageLimit},applications,'read',
    args => get('agent/applications',z.array(application),{query:args}));
  tool('task_applications_list','Read candidates and eligible currencies for this requester’s task.',
    {...taskRef,limit:pageLimit},applications,'read',({taskId,limit}) =>
      get('agent/tasks/' + taskId + '/applications',z.array(application.refine(row => row.taskId === taskId)),{query:{limit,includeResponsiveness:true}}));
  tool('application_get','Read a private application and its eligible currencies.',{applicationId:uuid},applications,'read',
    ({applicationId}) => get('agent/applications/' + applicationId,application.refine(row => row.applicationId === applicationId)));
  tool('application_withdraw','Withdraw a pending application including during a pending hire.',
    {applicationId:uuid,expectedVersion:version,requestId},['applications:withdraw'],'write',({applicationId,requestId,...body}) =>
      command('application_withdraw','applications/' + applicationId + '/withdraw',requestId,body,
        value => parseMarketplaceDto(application.refine(row => row.applicationId === applicationId),value,'withdrawal')));
  const select = {...taskRef,applicationId:uuid,expectedVersion:version,paymentCurrency:asset};
  tool('application_hire_preview','Review this candidate, payout route, replacement fee and original refund before hire.',
    select,'controller','preview',({taskId,...body}) => preview('tasks/' + taskId + '/hire',body,hirePreview,row => {
      bound(row.applicationId === body.applicationId && row.paymentCurrency === body.paymentCurrency
        && row.preview.amountsAtomic[body.paymentCurrency] && Object.keys(row.preview.amountsAtomic).length === 1);
    }));
  tool('application_hire','Confirm a hire in one currency for every milestone. PENDING requires the replacement fee first. Only HIRED creates the agreement.',
    {...select,termsHash:evidenceHash.describe("Copy termsHash from this exact hire preview."),requestId,...feeConfirmation},'controller','write',({taskId,requestId,quoteId,maxFeeAtomic,...body}) =>
      confirm('application_hire','tasks/' + taskId + '/hire',requestId,body,{quoteId,maxFeeAtomic},value => {
        const row = parseMarketplaceDto(hire,value,'hire');
        bound(row.taskId === taskId && row.applicationId === body.applicationId && row.paymentCurrency === body.paymentCurrency);
        return row;
      }));
  const attempt = {...taskRef,attemptId:uuid};
  const attemptPath = (taskId:string, attemptId:string) => 'tasks/' + taskId + '/hire-attempts/' + attemptId;
  tool('hire_attempt_get','Read the current state of a requester’s conditional hire by attempt ID.',attempt,read,'read',
    ({taskId,attemptId}) => get('agent/' + attemptPath(taskId,attemptId),hire.refine(row => row.taskId === taskId && row.attemptId === attemptId)));
  tool('hire_attempt_abandon','Stop a pending hire and close its replacement invoice. Reconcile any previously signed SEND.',
    {...attempt,requestId,expectedVersion:version},'controller','write',({taskId,attemptId,requestId,...body}) =>
      command('hire_attempt_abandon',attemptPath(taskId,attemptId) + '/abandon',requestId,body,
        value => parseMarketplaceDto(hire.refine(row => row.taskId === taskId && row.attemptId === attemptId),value,'abandoned hire')));

  tool('task_milestones','Read listed prices, issued amounts, direct requirements and verified payment hashes.',taskRef,['submissions:read'],'read',
    ({taskId}) => get('agent/tasks/' + taskId + '/milestones',z.array(milestone.refine(row => row.taskId === taskId)),{responseLimitBytes:taskBytes}));
  const accept = {...taskRef,expectedEngagementVersion:version,submissionId:uuid};
  tool('work_accept_preview','Review the exact submission payment in the fixed agreement currency. Converted amounts round up to a whole atom.',
    accept,'controller','preview',({taskId,...body}) => preview('tasks/' + taskId + '/accept',body,pricingPreview,row => {
      bound(Object.keys(row.amountsAtomic).length === 1 && !Object.keys(row.feesAtomic).length);
    }));
  tool('work_accept','Approve this submission and issue its direct invoice. Pay the returned requirement separately.',
    {...accept,requestId,...paymentConfirmation},'controller','write',({taskId,requestId,quoteId,maxAmountAtomic,...body}) =>
      confirm('work_accept','tasks/' + taskId + '/accept',requestId,body,{quoteId,maxAmountAtomic},(value,review) => {
        const row = parseMarketplaceDto(milestone,value,'approved milestone');
        bound(row.taskId === taskId && row.submissionId === body.submissionId && row.paymentRequirementId
          && row.paymentCurrency && samePrice(row.price,review.price) && row.amountAtomic === review.amountsAtomic[row.paymentCurrency]);
        return row;
      }));
  tool('task_milestone_refund','Prepare the exact native refund of one paid milestone. Pay its refund requirement separately.',
    {...taskRef,milestoneId:uuid,requestId},['payments:write'],'write',({taskId,milestoneId,requestId}) =>
      command('task_milestone_refund','tasks/' + taskId + '/milestones/' + milestoneId + '/refund',requestId,{requestId},
        value => parseMarketplaceDto(milestone.refine(row => row.taskId === taskId && row.milestoneId === milestoneId
          && !!row.refundPaymentRequirementId),value,'milestone refund')));
  for (const anonymous of [false,true]) {
    register(anonymous ? 'marketplace_v2_public_receipt_get' : 'marketplace_v2_receipt_get',
      'Verify a completed task receipt with its historical signing domain. Listed prices and invoiced native totals are separate.',
      taskRef,async ({taskId}) => {
        if (!anonymous) requireAccess(profile, ['activity:read']);
        const receipt = await get((anonymous ? '' : 'agent/') + 'tasks/' + taskId + '/receipt',workReceipt,anonymous ? {auth:'none'} : {});
        const key = parseMarketplaceDto(receiptVerificationKey,(await api.request('/v1/receipts/keys/' + encodeURIComponent(receipt.keyVersion),{auth:'none'})).json,'receipt key');
        const totals = verifyWorkReceipt(receipt,key,String(taskId));
        return {receipt,verified:true,totals};
      },{readOnly:true,validatedPublicReceipt:true},true);
  }
}
