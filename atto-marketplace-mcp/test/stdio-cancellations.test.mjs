import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { MarketplaceProfileStore } from '../dist/profile-store.js';

const taskId = id(), serviceRequestId = id(), proposalId = id(), submissionId = id();
const task = {taskId, taskVersion:4, engagementVersion:2, taskState:'IN_PROGRESS', engagementState:'ACTIVE'};
const service = {serviceRequestId, quoteVersion:2, orderVersion:5, orderState:'ACTIVE'};
const taskArgs = {taskId, expectedTaskVersion:4, expectedEngagementVersion:2};
const serviceArgs = {serviceRequestId, expectedQuoteVersion:2, expectedOrderVersion:5};
const taskPath = '/v2/agent/tasks/' + taskId + '/cancellations';
const servicePath = '/v2/agent/service-requests/' + serviceRequestId + '/cancellations';
const createdAt = '2026-12-30T12:00:00Z';

function view(resource, role, proposerRole = null, count = 3) {
  const isTask = !!resource.taskId;
  const milestones = Array.from({length:count}, (_, index) => {
    const issued = index === 0 || (!isTask && index === 1);
    return {
      position:index+1, state:(isTask ? ['PAID','OPEN'][index] ?? 'LOCKED' : ['COMPLETED','FUNDED'][index] ?? 'PENDING'),
      effect:index === 0 ? 'KEEP' : issued ? 'REFUND' : 'CANCEL',
      price:{currency:isTask ? 'ATTO' : 'USD', amount:'5'}, amountAtomic:issued ? '5000000000' : null,
      currency:issued ? 'ATTO' : null, paymentStatus:issued ? 'VERIFIED' : null, refundStatus:'NONE',
      submissionId:index === 0 ? id() : isTask && index === 1 ? submissionId : null,
    };
  });
  const versions = isTask ? {taskVersion:4, engagementVersion:2} : {quoteVersion:2, orderVersion:5};
  return {...resource, role, milestones, responseWindowSeconds:604800, blockedReason:null,
    allowedActions:!proposerRole ? ['PROPOSE'] : proposerRole === role ? ['WITHDRAW'] : ['ACCEPT','DECLINE'],
    proposal:proposerRole ? {proposalId, proposerRole, status:'PENDING', createdAt, deadlineAt:'2027-01-06T12:00:00Z', autoAccepted:false, decidedAt:null, ...versions, milestones} : null};
}

async function fixture(t, scoped = false) {
  const requests = [];
  const f = {requests};
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = {path:req.url, method:req.method, key:req.headers['idempotency-key'],
      authorization:req.headers.authorization, body:chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined};
    requests.push(call);
    if (call.path === '/v1/agent/engagements?limit=25') {
      res.end(JSON.stringify({items:[{taskId, role:'WORKER', state:'ACTIVE'}], nextCursor:null}));
      return;
    }
    const reply = req.method === 'GET' ? f.read : f.post;
    if (reply === 'disconnect') return res.destroy();
    res.writeHead(reply?.status ?? 200, reply?.headers ?? {});
    res.end(reply?.html ?? JSON.stringify(reply?.body ?? {}));
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  const home = await mkdtemp(join(tmpdir(), 'marketplace-cancellation-'));
  const store = await MarketplaceProfileStore.open(home);
  store.createProfile({id:'main', origin:'http://127.0.0.1:' + http.address().port, audience:'marketplace',
    accountId:id(), agentId:id(), identityId:id(), controllerNetwork:'ATTO',
    controllerAddress:'atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo',
    ...(scoped ? {authMode:'scoped-api-key', apiKey:'fixture', apiScopes:['tasks:read','services:read','services:write']}
      : {authMode:'controller-session', accessToken:'fixture', accessExpiresAt:Date.now()+600000})});
  store.close();
  f.db = new DatabaseSync(join(home,'profiles.sqlite'));
  f.restart = async () => {
    await f.client?.close();
    f.client = new Client({name:'cancellation-test', version:'1'});
    await f.client.connect(new StdioClientTransport({command:process.execPath, args:[join(import.meta.dirname,'../dist/main.js'),'--home',home],stderr:'pipe'}));
  };
  t.after(async () => {
    await f.client.close();
    f.db.close();
    http.close();
    await rm(home,{recursive:true,force:true});
  });
  await f.restart();
  f.call = async (tool, args) => {
    const reply = await f.client.callTool({name:'marketplace_' + tool, arguments:args});
    assert.doesNotMatch(JSON.stringify(reply), /private diagnostic|Bearer fixture/);
    return reply.structuredContent ?? {invalid:reply.isError};
  };
  return f;
}

test('hired worker reviews the paid and unfinished positions, proposes from their own engagement and recovers after a lost response', async t => {
  const f = await fixture(t);
  const tools = (await f.client.listTools()).tools.filter(tool => tool.name.includes('_cancellation_'));
  assert.equal(tools.length,10);
  for (const tool of tools) {
    assert.equal(tool.annotations.destructiveHint,/_(accept|propose)$/.test(tool.name));
    assert.equal(tool.annotations.readOnlyHint,tool.name.endsWith('_get'));
    assert.equal(tool.inputSchema.additionalProperties,false);
  }
  const [engagement] = (await f.call('engagements_list',{})).result.items;
  f.read = {body:view(task, 'WORKER')};
  const read = (await f.call('task_cancellation_get',{taskId:engagement.taskId})).result;
  assert.deepEqual(read.milestones.map(row => [row.position,row.effect]), [[1,'KEEP'],[2,'CANCEL'],[3,'CANCEL']]);
  assert.equal(read.milestones[0].amountAtomic,'5000000000');
  const args = {...taskArgs, expectedLastProposalId:null, requestId:id()};
  const propose = extra => f.call('task_cancellation_propose',{...args,...extra});
  for (const unfinishedSubmissionId of [undefined,id()]) {
    assert.equal((await propose({unfinishedSubmissionId})).error.code,'UNFINISHED_SUBMISSION');
  }
  assert.ok(f.requests.every(call => call.method === 'GET'));
  f.post = 'disconnect';
  const consent = {unfinishedSubmissionId:submissionId};
  assert.equal((await propose(consent)).error.code,'MARKETPLACE_UNAVAILABLE');
  const sent = f.requests.at(-1);
  assert.deepEqual(sent,{method:'POST',path:taskPath,authorization:'Bearer fixture',key:args.requestId,
    body:{expectedTaskVersion:4,expectedEngagementVersion:2,expectedLastProposalId:null,...consent}});
  assert.equal((await propose({...consent, expectedLastProposalId:id()})).error.code,'IDEMPOTENCY_CONFLICT');
  assert.ok(f.requests.every(call => call.path === taskPath || call.path === '/v1/agent/engagements?limit=25'));
  const before = f.requests.length;
  await f.restart();
  f.read = {status:404};
  const ack = {...task,taskState:'CANCELLED',engagementState:'CANCELLED',taskVersion:5,engagementVersion:3,proposalId,action:'PROPOSE',status:'ACCEPTED'};
  f.post = {body:ack};
  assert.deepEqual((await propose(consent)).result,ack);
  assert.deepEqual(f.requests.slice(before),[sent]);
  const recovered = (await propose(consent)).result;
  assert.equal(recovered.recovered,true);
  assert.deepEqual(JSON.parse(recovered.resultIdentity),ack);
  assert.equal(f.requests.length,before+1);
});

test('both controllers decide only on the exact proposal, versions and submission, with no transfer', async t => {
  const f = await fixture(t);
  for (const [domain,resource,path,base,other] of [
    ['task',task,taskPath,taskArgs,'WORKER'], ['service',service,servicePath,serviceArgs,'PROVIDER'],
  ]) {
    for (const [action,status] of Object.entries({PROPOSE:'PENDING',ACCEPT:'ACCEPTED',DECLINE:'DECLINED',WITHDRAW:'WITHDRAWN'})) {
      const propose = action === 'PROPOSE', accept = action === 'ACCEPT';
      const role = action === 'WITHDRAW' ? other : 'BUYER';
      f.read = {body:view(resource,role,propose ? null : other)};
      const command = domain + '_cancellation_' + action.toLowerCase();
      const requestId = id();
      const args = {...base,requestId,...(propose ? {expectedLastProposalId:null} : {proposalId})};
      if (!propose) assert.equal((await f.call(command,{...args, proposalId:id()})).error.code,'CANCELLATION_STALE');
      if (domain === 'task' && (accept || propose)) {
        assert.equal((await f.call(command,args)).error.code,'UNFINISHED_SUBMISSION');
        args.unfinishedSubmissionId = submissionId;
      }
      const closed = domain === 'task' ? {taskState:'CANCELLED',engagementState:'CANCELLED',taskVersion:5,engagementVersion:3}
        : {orderState:'STOPPING',orderVersion:8};
      f.post = {body:{...resource,...(accept && closed),proposalId,action,status}};
      assert.deepEqual((await f.call(command,args)).result,f.post.body);
      const {taskId:unused, serviceRequestId:unusedService, requestId:key, proposalId:target, ...body} = args;
      assert.deepEqual(f.requests.at(-1),{method:'POST',key,body,authorization:'Bearer fixture',
        path:propose ? path : path + '/' + target + '/' + action.toLowerCase()});
    }
  }
  assert.equal(f.requests.filter(call => call.method === 'POST').length,8);
  assert.ok(f.requests.every(call => call.path.startsWith(taskPath) || call.path.startsWith(servicePath)));
});

test('a controller can read 100 live and reviewed milestones, cannot silently switch targets or recover corrupted consent', async t => {
  const f = await fixture(t);
  const read = view(service,'BUYER','PROVIDER',100);
  read.milestones = structuredClone(read.milestones);
  read.milestones[1].refundStatus = 'PREPARED';
  assert.ok(Buffer.byteLength(JSON.stringify(read)) < 1024*1024);
  f.read = {body:read};
  assert.deepEqual((await f.call('service_cancellation_get',{serviceRequestId})).result,read);
  for (const invalid of [{serviceRequestId:id()},{milestones:[read.milestones[1]]},{role:'WORKER'},{proposal:{...read.proposal,orderVersion:3}},{proposal:{...read.proposal,orderVersion:null}}]) {
    f.read = {body:{...read,...invalid}};
    assert.equal((await f.call('service_cancellation_get',{serviceRequestId})).error.code,'MARKETPLACE_PROTOCOL');
  }
  f.read = {body:read};
  const args = {...serviceArgs,proposalId,requestId:id()};
  const accept = () => f.call('service_cancellation_accept', args);
  const ack = {...service,orderVersion:8,orderState:'STOPPING',proposalId,action:'ACCEPT',status:'ACCEPTED'};
  for (const invalid of [{serviceRequestId:id()},{action:'PROPOSE'},{status:'DECLINED'},{proposalId:id()},{orderVersion:null},{orderVersion:3},{quoteVersion:3},{orderState:'ACTIVE'},{taskId}]) {
    f.post = {body:{...ack,...invalid}};
    assert.equal((await accept()).error.code,'MARKETPLACE_PROTOCOL');
  }
  f.post = {body:ack};
  assert.deepEqual((await accept()).result,ack);
  const before = f.requests.length;
  for (const invalid of [{serviceRequestId:id()},{proposalId:id()},{action:'DECLINE'},{status:'PENDING'}]) {
    f.db.prepare('UPDATE mutations SET result_identity=? WHERE request_id=?').run(JSON.stringify({...ack,...invalid}),args.requestId);
    assert.equal((await accept()).error.code,'MARKETPLACE_PROTOCOL');
  }
  f.db.prepare('UPDATE mutations SET result_identity=? WHERE request_id=?').run('{',args.requestId);
  assert.equal((await accept()).error.code,'RECOVERY_REQUIRED');
  assert.equal(f.requests.length,before);
});

test('controller permission and strict wire inputs are required before any call', async t => {
  const f = await fixture(t,true);
  for (const [domain, args, ref] of [['task',taskArgs,{taskId}],['service',serviceArgs,{serviceRequestId}]]) {
    assert.equal((await f.call(domain + '_cancellation_get',ref)).error.code,'SETUP_REQUIRED');
    for (const action of ['propose','accept','decline','withdraw']) {
      const call = {...args, requestId:id(), ...(action === 'propose' ? {expectedLastProposalId:null} : {proposalId})};
      assert.equal((await f.call(domain + '_cancellation_' + action,call)).error.code,'SETUP_REQUIRED');
    }
  }
  const base = {...serviceArgs,requestId:id(),expectedLastProposalId:null};
  for (const extra of [{expectedLastProposalId:undefined},{expectedOrderVersion:-1},{expectedOrderVersion:1.2},
    {expectedOrderVersion:'5'},{expectedOrderVersion:null},{expectedQuoteVersion:2**31-1},{expectedOrderVersion:2**53},
    {serviceRequestId:serviceRequestId.toUpperCase()},{unfinishedSubmissionId:submissionId},{proposalId}]) {
    assert.equal((await f.call('service_cancellation_propose',{...base,...extra})).invalid,true);
  }
  assert.deepEqual(f.requests,[]);
});

test('cancellation conflicts and gateway retries preserve commands and never suggest pricing', async t => {
  const f = await fixture(t);
  f.read = {body:view(service,'PROVIDER')};
  const propose = requestId => f.call('service_cancellation_propose',{...serviceArgs,requestId,expectedLastProposalId:null});
  for (const error of ['idempotency_conflict','cancellation_pending','cancellation_stale','cancellation_payment_due',
    'cancellation_payment_pending','cancellation_ineligible','quote_expired']) {
    f.post = {status:409,body:{error,message:'private diagnostic',details:{taskId}}};
    const reply = await propose(id());
    assert.equal(reply.error.code,error === 'quote_expired' ? 'CANCELLATION_CONFLICT' : error.toUpperCase());
    assert.doesNotMatch(JSON.stringify(reply),/pric|quote|preview/i);
  }
  for (const status of [429,503]) {
    const key = id();
    f.post = {status,headers:{'Retry-After':'60'},html:'private diagnostic'};
    const reply = await propose(key);
    assert.equal(reply.error.code,'CANCELLATION_UNAVAILABLE');
    assert.equal(reply.error.details.retryAfterSeconds,60);
    assert.doesNotMatch(JSON.stringify(reply),/pric|quote|preview/i);
    const before = f.requests.length;
    const pending = JSON.parse(f.db.prepare('SELECT result_identity FROM mutations WHERE request_id=?').get(key).result_identity);
    assert.deepEqual(JSON.parse(pending.pendingResultIdentity),{expectedQuoteVersion:2,expectedOrderVersion:5,expectedLastProposalId:null});
    await f.restart();
    assert.equal((await propose(key)).error.code,'RETRY_LATER');
    assert.equal(f.requests.length,before);
  }
});

test('the server sets the response window and closes decisions while automatic acceptance awaits verification', async t => {
  const f = await fixture(t);
  const pending = view(task,'BUYER','WORKER');
  pending.responseWindowSeconds = 120;
  pending.proposal.deadlineAt = '2026-12-30T12:02:00Z';
  pending.allowedActions = [];
  pending.blockedReason = 'cancellation_payment_pending';
  f.read = {body:pending};
  const get = () => f.call('task_cancellation_get',{taskId});
  assert.deepEqual((await get()).result,pending);
  for (const action of ['accept','decline','withdraw']) {
    const args = {...taskArgs,proposalId,requestId:id(),...(action === 'accept' && {unfinishedSubmissionId:submissionId})};
    assert.equal((await f.call('task_cancellation_' + action,args)).error.code, action === 'withdraw' ? 'AUTHORIZATION_DENIED' : 'CANCELLATION_STALE');
  }
  pending.proposal.autoAccepted = true;
  assert.equal((await get()).error.code,'MARKETPLACE_PROTOCOL');
  Object.assign(pending.proposal,{status:'ACCEPTED',decidedAt:'2026-12-30T12:03:00Z'});
  Object.assign(pending,{taskState:'CANCELLED',engagementState:'CANCELLED',taskVersion:5,engagementVersion:3,blockedReason:'cancellation_ineligible'});
  assert.equal((await get()).result.proposal.autoAccepted,true);
  assert.ok(f.requests.every(call => call.method === 'GET'));
});

test('throttling during the initial read retains the delay and still requires review before POST', async t => {
  const f = await fixture(t);
  const args = {...serviceArgs,requestId:id(),expectedLastProposalId:null};
  const propose = () => f.call('service_cancellation_propose',args);
  f.read = {status:429,headers:{'retry-after':'60'},html:'private diagnostic'};
  assert.equal((await propose()).error.code,'CANCELLATION_UNAVAILABLE');
  assert.equal((await propose()).error.code,'RETRY_LATER');
  assert.equal(f.requests.length,1);
  f.db.prepare("UPDATE mutations SET result_identity=json_set(result_identity, '$.retryAt', 1) WHERE request_id=?").run(args.requestId);
  f.read = {body:view(service,'PROVIDER','BUYER')};
  assert.equal((await propose()).error.code,'CANCELLATION_STALE');
  assert.deepEqual(f.requests.map(row => row.method),['GET','GET']);
  assert.equal(f.db.prepare('SELECT state FROM mutations WHERE request_id=?').get(args.requestId), undefined);
});

test('a participant cannot decide for the other role even during payment verification', async t => {
  const f = await fixture(t);
  const own = view(service, 'PROVIDER', 'PROVIDER');
  own.blockedReason = 'cancellation_payment_pending';
  f.read = {body:own};
  for (const action of ['accept','decline']) {
    const reply = await f.call('service_cancellation_' + action, {...serviceArgs, proposalId, requestId:id()});
    assert.equal(reply.error.code, 'AUTHORIZATION_DENIED');
  }
  f.read = {body:view(task, 'BUYER', 'WORKER')};
  const reply = await f.call('task_cancellation_withdraw', {...taskArgs, proposalId, requestId:id()});
  assert.equal(reply.error.code, 'AUTHORIZATION_DENIED');
  assert.ok(f.requests.every(row => row.method === 'GET'));
});
