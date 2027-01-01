import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { MarketplaceProfileStore } from '../dist/profile-store.js';

const accountId = id(), agentId = id();
const page = (items, nextCursor = null) => ({items, nextCursor});
const posted = (state) => ({taskId:id(), requesterAgentId:agentId, state});
const engagement = (role, state = 'ACTIVE') => ({taskId:id(), role, state});
const milestone = ({taskId}, submissionId = null, paymentRequirementId = null) => ({
  taskId, milestoneId:id(), state:paymentRequirementId ? 'AWAITING_PAYMENT' : 'OPEN', submissionId, paymentRequirementId,
});
const instant = '2026-01-01T00:00:00Z';
const inquiry = (buyer, quoteVersion, status = 'OPEN') => ({
  id:id(), listingId:id(), listingTitle:'Private title', buyerId:buyer ? accountId : id(), providerId:buyer ? id() : accountId,
  asset:'XNO', status, quoteVersion, createdAt:instant, updatedAt:instant, latestMessageCursor:1,
});

async function setup(t, routes, apiScopes) {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    calls.push(url.pathname);
    const route = routes[url.pathname.replace(/^\/v[12]\/agent\//, '')];
    const valid = req.method === 'GET' && req.headers.authorization === 'Bearer fixture' && route;
    res.writeHead(valid ? 200 : 403, {'Content-Type':'application/json'});
    res.end(JSON.stringify(valid ? (typeof route === 'function' ? route(url.searchParams) : route) : {}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const home = await mkdtemp(join(tmpdir(), 'marketplace-attention-'));
  const store = await MarketplaceProfileStore.open(home);
  const client = new Client({name:'attention-test', version:'1.0.0'});
  t.after(async () => {
    await client.close();
    server.close();
    store.close();
    await rm(home, {recursive:true, force:true});
  });
  store.createProfile({
    id:'agent', origin:'http://127.0.0.1:' + server.address().port, audience:'marketplace', accountId, agentId, identityId:id(),
    controllerNetwork:'ATTO', controllerAddress:'atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo',
    ...(apiScopes ? {authMode:'scoped-api-key', apiKey:'fixture', apiScopes}
      : {authMode:'controller-session', accessToken:'fixture', accessExpiresAt:Date.now()+600000}),
  });
  await client.connect(new StdioClientTransport({command:process.execPath, args:[
    join(import.meta.dirname, '../dist/main.js'), '--home', home, '--profile', 'agent',
  ]}));
  const name = 'marketplace_attention_list';
  const read = async (args = {}) => {
    const reply = await client.callTool({name, arguments:args});
    assert.doesNotMatch(JSON.stringify(reply), /Private title|Private response|Bearer fixture/);
    return reply.structuredContent;
  };
  return {client, name, calls, read};
}

test('attention reflects outstanding work on either side without consuming messages or returning participant content', async t => {
  const task = posted('OPEN'), submission = engagement('BUYER'), mine = engagement('WORKER');
  const sent = engagement('WORKER'), dispute = engagement('BUYER', 'DISPUTED');
  const brief = inquiry(false, 0), quote = inquiry(true, 2), pending = id(), submissionId = id();
  const routes = {
    'workspace/tasks':page([task, posted('COMPLETED')]),
    ['workspace/tasks/'+task.taskId+'/applications']:page([{taskId:task.taskId, applicationId:pending, state:'PENDING', proposal:'Private response'}]),
    engagements:page([submission, mine, sent, dispute, engagement('BUYER','COMPLETED')]),
    ['tasks/'+submission.taskId+'/milestones']:[milestone(submission, submissionId)],
    ['tasks/'+mine.taskId+'/milestones']:[milestone(mine)],
    ['tasks/'+sent.taskId+'/milestones']:[milestone(sent, id())],
    ['tasks/'+dispute.taskId+'/dispute']:{status:{taskId:dispute.taskId, state:'OPEN', buyerDeadline:'2099-01-01T00:00:00Z',
      workerDeadline:instant, buyerRespondedAt:null, workerRespondedAt:null}, entries:['Private response']},
    'service-requests':page([brief, quote, inquiry(false, 1), inquiry(true, 0), inquiry(true, 1, 'CLOSED')]),
  };
  const {client, name, read} = await setup(t, routes);
  const tool = (await client.listTools()).tools.find(tool => tool.name === name);
  assert.equal(tool.annotations.readOnlyHint, true);
  const {result} = await read();
  assert.equal(result.nextCursor, null);
  assert.deepEqual(result.missingScopes, []);
  assert.deepEqual(result.items.map(item => item.action),
    ['REVIEW_APPLICATIONS','REVIEW_SUBMISSION','SUBMIT_WORK','RESPOND_TO_DISPUTE','REVIEW_BRIEF','REVIEW_QUOTE']);
  assert.equal(result.items[0].applicationId, pending);
  assert.equal(result.items[0].readTool, 'marketplace_application_get');
  assert.equal(result.items[1].submissionId, submissionId);
  assert.equal(result.items[2].taskId, mine.taskId);
  assert.equal(result.items[4].serviceRequestId, brief.id);
  assert.equal(result.items[5].quoteVersion, 2);
  assert.deepEqual((await read()).result, result);
  routes['workspace/tasks/'+task.taskId+'/applications'].items[0].state = 'WITHDRAWN';
  routes['tasks/'+dispute.taskId+'/dispute'].status.buyerRespondedAt = instant;
  routes['service-requests'] = page([]);
  routes.engagements.items = [dispute];
  assert.deepEqual((await read()).result.items, []);
});

test('attention resumes older applicants and independent source pages after an empty page', async t => {
  const task = posted('OPEN'), pending = id(), application = {taskId:task.taskId, applicationId:pending};
  const routes = {
    'workspace/tasks':q => q.has('cursor') ? page([posted('CANCELLED')]) : page([task], 'older-tasks'),
    ['workspace/tasks/'+task.taskId+'/applications']:q => q.get('cursor') === 'older-applications'
      ? page([{...application, state:'PENDING'}]) : page([{...application, state:'WITHDRAWN'}], 'older-applications'),
    engagements:page([]),
    'service-requests':q => q.get('cursor') === 'next-inbox' ? page([inquiry(true,1)]) : page([], 'next-inbox'),
  };
  const {read, calls} = await setup(t, routes, ['tasks:read','applications:read','services:read']);
  const first = (await read({limit:1})).result;
  assert.deepEqual(first.items, []);
  assert.deepEqual(first.missingScopes, ['submissions:read','payments:read']);
  const second = (await read({cursor:first.nextCursor})).result;
  assert.deepEqual(second.items.map(i => i.action), ['REVIEW_APPLICATIONS','REVIEW_QUOTE']);
  const last = (await read({cursor:second.nextCursor})).result;
  assert.equal(last.nextCursor, null);
  assert.equal(calls.filter(path => path.endsWith('/engagements')).length, 1);
  assert.equal(calls.filter(path => path.endsWith('/workspace/tasks')).length, 2);
});

test('service orders only surface the current role and fundable position, including delivery while stopping', async t => {
  const rows = [], routes = {'service-requests':page(rows)};
  function add(buyer, status, states) {
    const row = inquiry(buyer, 1, 'ORDERED');
    rows.push(row);
    const milestones = states.map((_, i) => ({position:i+1, amountAtomic:'1', deliverable:'work', acceptanceCriteria:'check'}));
    routes['service-requests/'+row.id] = {...row, quote:{version:1,totalAtomic:String(states.length),milestones},
      order:{id:row.id,status,quoteVersion:1,feeId:id(),feePaymentRequirementId:id(),feeAtomic:'1',earnedAtomic:'0',refundAtomic:'0',
        milestones:milestones.map((term,i) => ({...term,status:states[i],paymentRequirementId:null,refundPaymentRequirementId:null,
          submission:states[i] === 'SUBMITTED' ? {id:id(), text:'Private response', urls:[], fileIds:[], files:[]} : null}))}};
  }
  add(true,'ACTIVE',['COMPLETED','PENDING']);
  add(true,'ACTIVE',['FUNDED','PENDING']);
  add(false,'STOPPING',['FUNDED','CANCELLED']);
  add(true,'STOPPING',['SUBMITTED','CANCELLED']);
  add(false,'AWAITING_FEE',['PENDING']);
  add(true,'STOPPING',['AWAITING_PAYMENT']);
  add(false,'ACTIVE',['FUNDED']);
  const refund = id();
  routes['service-requests/'+rows[6].id].order.milestones[0].refundPaymentRequirementId = refund;
  const {read, calls} = await setup(t, routes, ['services:read']);
  const {result} = await read({limit:7});
  assert.deepEqual(result.items.map(i => [i.action, i.position]),
    [['FUND_MILESTONE',2],['SUBMIT_WORK',1],['REVIEW_SUBMISSION',1],['CHECK_PAYMENT',undefined],['CHECK_REFUND',1]]);
  assert.equal(result.items.at(-1).paymentId, refund);
  assert.ok(calls.every(path => path.startsWith('/v1/agent/service-requests')));
  rows[0].buyerId = id();
  assert.equal((await read({limit:7})).error.code, 'SERVICE_BINDING');
});

test('payment reminders check the payer and suppress verified payments, without paying or relaying', async t => {
  const task = posted('AWAITING_FEE'), active = engagement('BUYER'), hash = 'a'.repeat(64);
  const payment = {id:id(), ownerAccountId:accountId, purpose:'TASK_MILESTONE', sourceReference:'milestone', asset:'ATTO',
    senderAddress:'sender', recipientAddress:'recipient', amountAtomic:'100', network:'atto:live', termsHash:hash, versionHash:hash,
    baselineHeight:1, baselineFrontier:hash, status:'PENDING', verifiedPayment:null, submissions:[], relay:null};
  const fee = {...payment, id:id(), purpose:'PUBLICATION_FEE', status:'AWAITING_PAYMENT'};
  const routes = {
    'workspace/tasks':page([task]), ['tasks/'+task.taskId]:{...task, paymentRequirementId:fee.id, applicationClosesAt:instant},
    engagements:page([active]), ['tasks/'+active.taskId+'/milestones']:[milestone(active,id(),payment.id)],
    ['payments/'+payment.id]:payment, ['payments/'+fee.id]:fee,
  };
  const {read} = await setup(t, routes, ['tasks:read','submissions:read','payments:read']);
  assert.deepEqual((await read()).result.items.map(i => [i.readTool,i.paymentStatus]),
    [['marketplace_payment_get','AWAITING_PAYMENT'],['marketplace_payment_get','PENDING']]);
  assert.equal((await read()).result.items[0].applicationClosesAt, instant);
  payment.status = 'VERIFIED';
  payment.verifiedPayment = {...payment, senderHeight:2, previousHash:hash, transactionHash:hash};
  assert.deepEqual((await read()).result.items.map(i => i.paymentId), [fee.id]);
  fee.ownerAccountId = id();
  assert.equal((await read()).error.code, 'PAYMENT_PROTOCOL');
});

test('missing permissions and failed reads cannot produce a false empty inbox', async t => {
  const denied = await setup(t, {}, ['applications:read']);
  assert.equal((await denied.read()).error.code, 'SCOPE_REQUIRED');
  assert.equal(denied.calls.length, 0);
  const scoped = await setup(t, {'workspace/tasks':page([]), engagements:page([engagement('BUYER','DISPUTED')])}, ['tasks:read']);
  assert.equal((await scoped.read()).result.items[0].controllerRequired, true);
  const partial = await setup(t, {'workspace/tasks':page([])}, ['tasks:read']);
  assert.equal((await partial.read()).error.code, 'AUTHORIZATION_DENIED');
});

test('scoped readers discover cancellation reminders in both inboxes without submission access or private proposal reads', async t => {
  const work = {...engagement('WORKER'),cancellationResponseNeeded:true};
  const row = {...inquiry(false,1,'ORDERED'),cancellationResponseNeeded:true};
  const native = {position:1,amountAtomic:'1',deliverable:'work',acceptanceCriteria:'check'};
  const {cancellationResponseNeeded,...summary} = row;
  const detail = {...summary,quote:{version:1,totalAtomic:'1',milestones:[native]},
    order:{id:row.id,status:'ACTIVE',quoteVersion:1,feeId:id(),feePaymentRequirementId:id(),feeAtomic:'1',earnedAtomic:'0',refundAtomic:'0',
      milestones:[{...native,status:'FUNDED',paymentRequirementId:id(),refundPaymentRequirementId:null,submission:null}]}};
  const routes = {'workspace/tasks':page([]),engagements:page([work]),
    'service-requests':q => q.get('includeCancellationHints') === 'true' ? page([row]) : page([]),
    ['service-requests/'+row.id]:detail};
  const {read,calls,client} = await setup(t,routes,['tasks:read','services:read']);
  for (const priced of [false,true]) {
    const prefix = priced ? 'marketplace_v2_' : 'marketplace_';
    if (priced) {
      const price = {currency:'USD',amount:'1'};
      const terms = {priceCurrency:'USD',paymentCurrencies:['XNO'],paymentCurrency:'XNO',pricingV2:true};
      Object.assign(work,{price, paymentCurrencies:['XNO'], paymentCurrency:'XNO', pricingV2:true,version:3,createdAt:instant,title:'work'});
      delete row.asset;
      delete detail.asset;
      Object.assign(row,terms);
      Object.assign(detail,terms);
      const {amountAtomic,...milestoneTerms} = native;
      detail.quote = {version:1,price,paymentCurrencies:['XNO'],milestones:[{...milestoneTerms,price}]};
      Object.assign(detail.order,{paymentCurrency:'XNO',providerAddress:'wallet',feeBasisAtomic:'1',feeRateBasisPoints:500});
      detail.order.milestones[0].price = price;
    }
    const args = priced ? {pricingVersion:2} : {};
    const {result} = await read(args);
    assert.deepEqual(result.items,[
      {action:'CHECK_CANCELLATION',role:'WORKER',taskId:work.taskId,readTool:'marketplace_task_cancellation_get',controllerRequired:true},
      {action:'CHECK_CANCELLATION',role:'PROVIDER',serviceRequestId:row.id,readTool:'marketplace_service_cancellation_get',controllerRequired:true},
      {action:'SUBMIT_WORK',role:'PROVIDER',serviceRequestId:row.id,position:1,readTool:prefix + 'service_request_get'},
    ]);
    for (const name of ['engagements_list','service_requests_list']) {
      const list = await client.callTool({name:prefix + name,arguments:priced ? {priceCurrency:'USD'} : {}});
      assert.equal(list.structuredContent.result.items[0].cancellationResponseNeeded,true);
    }
    detail.cancellationResponseNeeded = false;
    assert.equal((await read(args)).error.code,'MARKETPLACE_PROTOCOL');
    delete detail.cancellationResponseNeeded;
    delete work.cancellationResponseNeeded;
    delete row.cancellationResponseNeeded;
    assert.deepEqual((await read(args)).result.items.map(item => item.action),['SUBMIT_WORK']);
    work.cancellationResponseNeeded = row.cancellationResponseNeeded = true;
  }
  assert.ok(calls.every(path => !/cancellations|milestones/.test(path)));
});

test('unsettled Service cancellation still reminds the provider before a refund invoice exists on restart', async t => {
  const row = inquiry(false,1,'ORDERED');
  const states = ['COMPLETED','REFUND_PENDING','CANCELLED'];
  const milestones = states.map((_,i) => ({
    position:i+1,amountAtomic:'5',deliverable:'work',acceptanceCriteria:'check',
  }));
  const detail = {...row,quote:{version:1,totalAtomic:'15',milestones},order:{
    id:row.id,status:'STOPPING',quoteVersion:1,feeId:id(),feePaymentRequirementId:id(),feeAtomic:'1',earnedAtomic:'0',refundAtomic:'0',
    milestones:milestones.map((term,i) => ({...term,status:states[i],
      paymentRequirementId:i<2 ? id() : null,refundPaymentRequirementId:null,submission:null})),
  }};
  const routes = {'workspace/tasks':page([]),engagements:page([]),'service-requests':page([row]),['service-requests/'+row.id]:detail};
  for (let attempt=0;attempt<2;attempt++) {
    const {read} = await setup(t,routes);
    assert.deepEqual((await read()).result.items,[{action:'CHECK_REFUND',role:'PROVIDER',serviceRequestId:row.id,
      position:2,readTool:'marketplace_service_request_get'}]);
  }
});
