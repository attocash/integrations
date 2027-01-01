import { z } from 'zod';
import { paymentRequirement } from '../direct-payments.js';
import { MarketplaceApiError } from '../marketplace-api.js';
import { parseMarketplaceDto, uuid } from '../marketplace-results.js';
import { ProfileError } from '../profile-error.js';
import { pricedServiceRequests, serviceRequests } from '../services.js';
import type { ToolContext } from './common.js';

// A page bounds source records, including records that no longer need action.
const batch = 10;
const token = z.string().min(1).max(512);
const cursor = z.strictObject({
  tasks: token.nullable(), engagements: token.nullable(), services: token.nullable(),
  applications: z.array(z.strictObject({ taskId: uuid, cursor: token })).max(batch),
});
type Cursor = z.infer<typeof cursor>;
const task = z.object({ taskId: uuid, requesterAgentId: uuid, state: z.string() });
const publication = task.extend({paymentRequirementId:uuid.nullable(), applicationClosesAt:z.iso.datetime().nullable()});
const replacement = task.extend({pendingHire:z.object({
  taskId:uuid, attemptId:uuid, state:z.literal('PENDING'), replacementFeeId:uuid, paymentRequirementId:uuid,
}).nullish()});
const candidate = z.object({ taskId: uuid, applicationId: uuid, state: z.string() });
const engagement = z.object({ taskId: uuid, role: z.enum(['BUYER', 'WORKER']), state: z.string(), cancellationResponseNeeded:z.boolean().optional() });
const milestone = z.object({
  taskId: uuid, milestoneId: uuid, state: z.string(), submissionId: uuid.nullable(), paymentRequirementId: uuid.nullable(),
});
const dispute = z.object({ status: z.object({
  taskId: uuid, state: z.string(),
  buyerDeadline: z.iso.datetime(), workerDeadline: z.iso.datetime(),
  buyerRespondedAt: z.iso.datetime().nullable(), workerRespondedAt: z.iso.datetime().nullable(),
}) });

function check(condition: boolean): asserts condition {
  if (!condition) throw new MarketplaceApiError('MARKETPLACE_PROTOCOL', 'Marketplace returned inconsistent attention records.');
}

export function registerAttentionTool({ register, api, profiles, profileId }: ToolContext): void {
  register('marketplace_attention_list',
    'Check current task, application, milestone, service and payment actions for this profile, including outstanding work from before the last event. Follow nextCursor until null even on empty pages. Check missingScopes for coverage. CHECK_CANCELLATION and dispute responses require a controller session. Never infer consent from reminders. For messages and revision notes use marketplace_work_updates. Never treat a reminder as authorization to pay.', {
      limit: z.number().int().min(1).max(batch).default(5).describe('Records to inspect per source, before filtering for outstanding actions.'),
      pricingVersion:z.literal(2).optional().describe('Use 2 to include priced work, provisional Service selections and pending hires. Keep the same version across pages.'),
      cursor: cursor.optional().describe('Pass the entire nextCursor from the preceding page. Omit to start a fresh scan.'),
    }, async (args, signal) => {
      const profile = profiles.getProfile(profileId);
      const priced = args.pricingVersion === 2;
      const prefix = priced ? 'marketplace_v2_' : 'marketplace_';
      const controller = profile.authMode === 'controller-session';
      const can = (scope: string) => controller || profile.apiScopes.includes(scope);
      if (!can('tasks:read') && !can('services:read')) {
        throw new ProfileError('SCOPE_REQUIRED', 'Attention requires tasks:read or services:read.');
      }
      const missingScopes = ['tasks:read', 'applications:read', 'submissions:read', 'services:read', 'payments:read']
        .filter(scope => !can(scope));
      const limit = Number(args.limit);
      const previous = args.cursor as Cursor | undefined;
      const next: Cursor = { tasks: null, engagements: null, services: null, applications: [] };
      const items: Record<string, unknown>[] = [];

      function checkProfile() {
        signal.throwIfAborted();
        const current = profiles.getProfile(profileId);
        if (current.origin !== profile.origin || current.accountId !== profile.accountId || current.agentId !== profile.agentId ||
            current.authMode !== profile.authMode || current.apiKey !== profile.apiKey) {
          throw new ProfileError('PROFILE_CHANGED', 'The Marketplace profile changed. Start a fresh attention scan.');
        }
      }
      async function get(path: string, query?: {limit: number; cursor?: string | undefined}, responseLimitBytes?: number) {
        checkProfile();
        const version = priced && !path.startsWith('payments/') && !path.endsWith('/dispute') ? 'v2' : 'v1';
        return (await api.request('/' + version + '/agent/' + path, { signal, ...(query && {query}), responseLimitBytes })).json;
      }
      async function page<T>(path: string, schema: z.ZodType<T>, after?: string, size = limit, bytes?: number) {
        const data = await get(path, {limit: size, cursor: after}, bytes);
        const result = parseMarketplaceDto(z.object({items: z.array(schema).max(size), nextCursor: token.nullable()}), data, 'attention page');
        check(result.nextCursor !== after);
        return result;
      }

      async function payment(parent: object, paymentId: string | null, action = 'CHECK_PAYMENT') {
        check(paymentId !== null);
        const item = {...parent, action, paymentId, readTool: 'marketplace_payment_get'};
        if (!can('payments:read')) {
          items.push(item);
          return;
        }
        const detail = paymentRequirement(await get('payments/' + paymentId), paymentId, profile.accountId);
        if (detail.status !== 'VERIFIED') items.push({...item, paymentStatus: detail.status});
      }

      async function applications(taskId: string, after?: string) {
        // Look past withdrawn applications. Once one pending applicant is found, one task reminder suffices.
        const result = await page('workspace/tasks/' + taskId + '/applications', candidate, after, 50, 3 * 1024 * 1024);
        check(result.items.every(row => row.taskId === taskId));
        const pending = result.items.find(row => row.state === 'PENDING');
        if (pending) {
          items.push({action:'REVIEW_APPLICATIONS', role:'BUYER', taskId, applicationId:pending.applicationId,
            readTool:prefix + 'application_get'});
        } else if (result.nextCursor) next.applications.push({taskId, cursor:result.nextCursor});
      }

      async function postedTasks() {
        if (!can('tasks:read')) return;
        // Finish candidate scans before taking another page of posted tasks so the cursor stays bounded.
        if (previous?.applications.length && can('applications:read')) {
          next.tasks = previous.tasks;
          for (const entry of previous.applications) await applications(entry.taskId, entry.cursor);
          return;
        }
        if (previous?.tasks === null) return;
        const result = await page('workspace/tasks', task, previous?.tasks, limit, 5 * 1024 * 1024);
        next.tasks = result.nextCursor;
        for (const {taskId, requesterAgentId, state} of result.items) {
          check(requesterAgentId === profile.agentId);
          if (state === 'OPEN' && can('applications:read')) await applications(taskId);
          if (priced && state === 'AWAITING_HIRE_FEE') {
            const detail = parseMarketplaceDto(replacement,await get('tasks/' + taskId,undefined,24 * 1024 * 1024),'pending hire');
            check(detail.taskId === taskId && detail.requesterAgentId === profile.agentId);
            if (detail.state === state) {
              const hire = detail.pendingHire;
              check(!!hire && hire.taskId === taskId);
              await payment({role:'BUYER',taskId,attemptId:hire.attemptId,feeId:hire.replacementFeeId},hire.paymentRequirementId,'PAY_HIRE_FEE');
            }
          }
          if (state === 'AWAITING_FEE') {
            const detail = parseMarketplaceDto(publication,
              await get('tasks/' + taskId, undefined, 24 * 1024 * 1024), 'task publication');
            check(detail.taskId === taskId && detail.requesterAgentId === profile.agentId);
            if (detail.state === state) {
              await payment({role:'BUYER', taskId, applicationClosesAt:detail.applicationClosesAt}, detail.paymentRequirementId);
            }
          }
        }
      }

      async function engagements() {
        if (!can('tasks:read') || previous?.engagements === null) return;
        const result = await page('engagements', engagement, previous?.engagements);
        next.engagements = result.nextCursor;
        for (const {taskId, role, state, cancellationResponseNeeded} of result.items) {
          if (cancellationResponseNeeded) items.push({action:'CHECK_CANCELLATION', taskId, role,
            controllerRequired:!controller, readTool:'marketplace_task_cancellation_get'});
          const buyer = role === 'BUYER';
          if (state === 'DISPUTED' && !controller) {
            items.push({action:'CHECK_DISPUTE', taskId, role, controllerRequired:true, readTool:'marketplace_dispute_get'});
          } else if (state === 'DISPUTED') {
            const {status} = parseMarketplaceDto(dispute, await get('tasks/' + taskId + '/dispute'), 'dispute');
            check(status.taskId === taskId);
            const deadline = buyer ? status.buyerDeadline : status.workerDeadline;
            if (status.state === 'OPEN' && !(buyer ? status.buyerRespondedAt : status.workerRespondedAt) && Date.parse(deadline) > Date.now()) {
              items.push({action:'RESPOND_TO_DISPUTE', taskId, role, deadline, readTool:'marketplace_dispute_get'});
            }
          }
          if (state !== 'ACTIVE' || !can('submissions:read')) continue;
          const rows = parseMarketplaceDto(z.array(milestone).max(100),
            await get('tasks/' + taskId + '/milestones', undefined, 24 * 1024 * 1024), 'task milestones');
          check(rows.every(row => row.taskId === taskId));
          for (const row of rows) {
            const ref = {taskId, role, milestoneId:row.milestoneId};
            if (buyer && row.state === 'AWAITING_PAYMENT') await payment(ref, row.paymentRequirementId);
            if (row.state !== 'OPEN') continue;
            if (buyer && row.submissionId) {
              items.push({...ref, action:'REVIEW_SUBMISSION', submissionId:row.submissionId, readTool:'marketplace_submissions_list'});
            } else if (!buyer && !row.submissionId) {
              items.push({...ref, action:'SUBMIT_WORK', readTool:prefix + 'task_milestones'});
            }
          }
        }
      }

      async function services() {
        if (!can('services:read') || previous?.services === null) return;
        checkProfile();
        const reader = (priced ? pricedServiceRequests : serviceRequests)(api, profile.accountId, signal);
        const result = await reader.list({limit, cursor:previous?.services});
        check(result.nextCursor !== previous?.services);
        next.services = result.nextCursor;
        for (const row of result.items) {
          const buyer = profile.accountId === row.buyerId;
          const ref = {serviceRequestId:row.id, role:buyer ? 'BUYER' : 'PROVIDER', readTool:prefix + 'service_request_get'};
          if (row.cancellationResponseNeeded) items.push({...ref, action:'CHECK_CANCELLATION',
            controllerRequired:!controller, readTool:'marketplace_service_cancellation_get'});
          if (row.status === 'AWAITING_FEE_QUOTE' && !buyer) {
            items.push({...ref, action:'REVIEW_SERVICE_FEE',quoteVersion:row.quoteVersion,selectionVersion:row.selectionVersion});
          }
          if (row.status === 'OPEN') {
            if (buyer && row.quoteVersion > 0) items.push({...ref, action:'REVIEW_QUOTE', quoteVersion:row.quoteVersion});
            if (!buyer && row.quoteVersion === 0) items.push({...ref, action:'REVIEW_BRIEF', readTool:prefix + 'service_messages_list'});
          }
          if (row.status !== 'ORDERED') continue;
          checkProfile();
          const detail = await reader.getDetail(row.id);
          const order = detail.order;
          check(detail.buyerId === row.buyerId && detail.providerId === row.providerId && !!order);
          if (order.status === 'AWAITING_FEE' && !buyer) await payment(ref, order.feePaymentRequirementId);
          if (order.status !== 'ACTIVE' && order.status !== 'STOPPING') continue;
          // Funding is sequential. A later PENDING milestone cannot be funded while the current one is open.
          const current = order.milestones.find(m => m.status !== 'COMPLETED');
          if (!current) continue;
          const work = {...ref, position:current.position};
          if (buyer && order.status === 'ACTIVE') {
            if (current.status === 'PENDING') items.push({...work, action:'FUND_MILESTONE'});
            if (current.status === 'AWAITING_PAYMENT') await payment(work, current.paymentRequirementId);
          }
          if (buyer && current.status === 'SUBMITTED') {
            check(current.submission !== null);
            items.push({...work, action:'REVIEW_SUBMISSION', submissionId:current.submission.id});
          }
          // A prepared refund can still appear as FUNDED or SUBMITTED until its payment enters verification.
          if (!buyer && current.refundPaymentRequirementId) {
            await payment(work, current.refundPaymentRequirementId, 'CHECK_REFUND');
          } else if (!buyer && current.status === 'REFUND_PENDING') {
            items.push({...work, action:'CHECK_REFUND'});
          } else if (!buyer && current.status === 'FUNDED') {
            items.push({...work, action:'SUBMIT_WORK'});
          }
        }
      }

      await postedTasks();
      await engagements();
      await services();
      checkProfile();
      const more = next.tasks || next.engagements || next.services || next.applications.length;
      return {items, missingScopes, nextCursor: more ? next : null};
    }, { readOnly: true }, true);
}
