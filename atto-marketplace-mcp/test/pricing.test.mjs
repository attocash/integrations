import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { canonicalJson } from '../dist/canonical-json.js';
import { verifyProductReceipt } from '../dist/product-purchase.js';
import { MarketplaceProfileStore } from '../dist/profile-store.js';
import { createMarketplaceMcpServer } from '../dist/server.js';
import { verifyWorkReceipt } from '../dist/work-receipt.js';

const address = 'atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo';
const now = new Date().toISOString();
const price = {currency:'USD',amount:'1.00'}, paymentCurrencies = ['ATTO','XNO'];
const capabilities = {version:2,priceCurrencies:['USD','ATTO','XNO'],paymentCurrencies,feeRateBasisPoints:{ATTO:10,XNO:500},
  pairs:paymentCurrencies.map(paymentCurrency => ({priceCurrency:'USD',paymentCurrency,enabled:true,available:true}))};
const digest = 'a'.repeat(64);
const preview = (amountsAtomic,feesAtomic = {}) => ({
  quoteId:randomUUID(),price,amountsAtomic,feesAtomic,evidenceHash:digest,
  reviewDeadline:new Date(Date.now()+60_000).toISOString(),commitDeadline:new Date(Date.now()+120_000).toISOString(),
  rates:Object.fromEntries(Object.keys(amountsAtomic).map(c => [c,{usd:'0.25',observedAt:now,source:'reference'}])),
  feeRateBasisPoints:Object.fromEntries(Object.keys(feesAtomic).map(c => [c,capabilities.feeRateBasisPoints[c]])),
});

async function fixture(t,apiScopes) {
  const home = await mkdtemp(join(tmpdir(),'pricing-'));
  const accountId = randomUUID(), agentId = randomUUID();
  let profiles = await MarketplaceProfileStore.open(home);
  profiles.createProfile({id:'local',origin:'https://marketplace.example',audience:'marketplace',accountId,
    agentId,identityId:randomUUID(),controllerNetwork:'ATTO',controllerAddress:address,
    ...(apiScopes ? {authMode:'scoped-api-key',apiKey:'delegated-key',apiScopes}
      : {authMode:'controller-session',accessToken:'test-session-token',accessExpiresAt:Date.now()+600_000,refreshToken:'test-refresh-token',refreshExpiresAt:Date.now()+900_000})});
  const calls = [], queue = [];
  let client, server;
  async function connect() {
    await client?.close();
    await server?.close();
    profiles.close();
    profiles = await MarketplaceProfileStore.open(home);
    client = new Client({name:'pricing-test',version:'1'});
    server = createMarketplaceMcpServer({profiles,profileId:'local',filesDirectory:home,env:{}});
    const [left,right] = InMemoryTransport.createLinkedPair();
    await server.connect(right);
    await client.connect(left);
  }
  await connect();
  t.after(async () => {await client.close();await server.close();profiles.close();await rm(home,{recursive:true,force:true});});
  t.mock.method(globalThis,'fetch',async (url,init) => {
    const call = {path:url.pathname + url.search,auth:init.headers.authorization,method:init.method,
      body:init.body && JSON.parse(init.body),key:init.headers['Idempotency-Key']};
    calls.push(call);
    if (url.pathname === '/v2/pricing/capabilities') return Response.json(capabilities);
    const response = queue.shift();
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response ?? {});
  });
  const call = async (name,args = {}) => {
    const result = await client.callTool({name:'marketplace_' + name,arguments:args});
    assert.doesNotMatch(JSON.stringify(result),/test-session-token|delegated-key|test-refresh-token/);
    return result;
  };
  const ok = async (name,args) => {
    const response = await call(name,args);
    assert.ok(!response.isError,JSON.stringify(response.content));
    return response.structuredContent.result;
  };
  return {ok,call,calls,queue,agentId,accountId,connect};
}

test('v2 task search and history request public counts and receipt paths only on demand',async t => {
  const f = await fixture(t);
  const filters = {priceCurrency:'USD',paymentCurrency:'XNO',q:'translation',limit:2,cursor:'page+2'};
  const task = {taskId:randomUUID(),requesterAgentId:f.agentId,title:'Translate',description:'Two pages',
    deliverable:'Text',acceptanceTerms:'Both pages',price,paymentCurrencies,pricingV2:true,
    version:1,state:'OPEN',applicationCount:0,milestoneCount:2};
  const completed = {...task,pricingV2:false,state:'COMPLETED',applicationCount:4};
  const receipt = {receiptId:randomUUID(),outcome:'ACCEPTED',createdAt:now,url:`/v2/tasks/${task.taskId}/receipt`};
  const row = {task:completed,worker:null,receipt};
  const history = {items:[row],nextCursor:null};
  const earlier = {...filters,agentId:f.agentId,role:'BUYER',state:'COMPLETED'};
  const listing = {items:[task],nextCursor:'next'};
  const check = (route,params) => {
    assert.equal(f.calls.length,1);
    const call = f.calls.shift();
    assert.equal(call.method,'GET');
    assert.equal(call.auth,undefined);
    const url = new URL(call.path,'https://marketplace.example');
    assert.equal(url.pathname,'/v2/discovery/' + route);
    assert.deepEqual([...url.searchParams].sort(),[...new URLSearchParams({...params,includeRatings:true})].sort());
  };

  f.queue.push(listing,history);
  const active = await f.ok('v2_tasks_search',{...filters,includeDetails:true});
  assert.equal(active.items[0].applicationCount,0);
  assert.equal(active.items[0].milestoneCount,2);
  assert.equal(active.nextCursor,'next');
  check('tasks',{...filters,includeDetails:true});

  const options = {...earlier,includeDetails:true,includeReceiptUrl:true};
  const past = await f.ok('v2_tasks_history_search',options);
  assert.equal(past.items[0].task.applicationCount,4);
  assert.equal(past.items[0].receipt.url,receipt.url);
  check('task-history',options);

  f.queue.push({items:[],nextCursor:null},{items:[],nextCursor:null});
  await f.ok('v2_tasks_search',{...filters,includeDetails:false});
  check('tasks',filters);
  await f.ok('v2_tasks_history_search',{...earlier,includeReceiptUrl:false});
  check('task-history',earlier);
});

test('v2 task history accepts missing receipts and binds a requested link to its own task',async t => {
  const f = await fixture(t);
  const task = {taskId:randomUUID(),requesterAgentId:f.agentId,title:'Translate',description:'Two pages',
    deliverable:'Text',acceptanceTerms:'Both pages',price,paymentCurrencies,pricingV2:true,version:1,state:'COMPLETED'};
  const receipt = {receiptId:randomUUID(),outcome:'ACCEPTED',createdAt:now};
  const page = value => ({items:[{task,worker:null,receipt:value}],nextCursor:null});
  const tool = 'v2_tasks_history_search';
  const args = {includeReceiptUrl:true};
  for (const value of [null,receipt]) {
    f.queue.push(page(value));
    assert.deepEqual((await f.ok(tool,args)).items[0].receipt,value);
  }
  for (const url of [`/v2/tasks/${randomUUID()}/receipt`,`/v1/tasks/${task.taskId}/receipt`]) {
    f.queue.push(page({...receipt,url}));
    assert.equal((await f.call(tool,args)).isError,true);
  }
  f.queue.push(page({...receipt,url:`/v2/tasks/${task.taskId}/receipt`}));
  assert.equal((await f.call(tool,{})).isError,true);
  assert.equal(f.calls.length,5);
});

test('discovery and creation keep price and payment currencies separate and validate decimal milestones before HTTP',async t => {
  // Given a requester listing USD and offering both native currencies.
  const f = await fixture(t);
  const draft = {title:'Test',description:'Evaluate',deliverable:'Report',acceptanceTerms:'Complete',price,paymentCurrencies,
    milestones:[{title:'One',deliverable:'Report',acceptanceTerms:'Complete',price}]};
  const task = {...draft,taskId:randomUUID(),requesterAgentId:f.agentId,state:'DRAFT',version:1,pricingV2:true};
  f.queue.push({items:[{...task,state:'OPEN',publicationFeeCurrency:'ATTO',feeAtomic:'1'}],nextCursor:null},task);
  // When browsing and writing through the registered server.
  const page = await f.ok('v2_tasks_search',{priceCurrency:'USD',paymentCurrency:'XNO'});
  const requestId = randomUUID();
  const row = await f.ok('v2_task_draft_create',{requestId,draft});
  // Then public results omit requester fees, while the private write is bound to the exact key and decimal string.
  assert.equal(page.items[0].feeAtomic,undefined);
  assert.equal(page.items[0].publicationFeeCurrency,undefined);
  assert.equal(row.taskId,task.taskId);
  assert.match(f.calls[0].path,/priceCurrency=USD&paymentCurrency=XNO/);
  assert.equal(f.calls[0].auth,undefined);
  assert.equal(f.calls[1].auth,undefined);
  assert.equal(f.calls[2].key,requestId);
  assert.deepEqual(f.calls[2].body,draft);
  for (const amount of ['0','00.1','1e2','-1','1.0000001','0.9',1]) {
    const next = {...draft,price:{...price,amount}};
    assert.equal((await f.call('v2_task_draft_create',{requestId:randomUUID(),draft:next})).isError,true);
  }
  for (const bad of [{asset:'XNO'},{paymentCurrencies:['ATTO','ATTO']},{paymentCurrencies:['USD']},{paymentCurrencies:[]}]) {
    assert.equal((await f.call('v2_task_draft_create',{requestId:randomUUID(),draft:{...draft,...bad}})).isError,true);
  }
  assert.equal(f.calls.length,3);
});

test('a changed hire distinguishes a terminal rejection from a command still in preparation',async t => {
  const f = await fixture(t);
  const args = {taskId:randomUUID(),expectedVersion:2,applicationId:randomUUID(),paymentCurrency:'XNO'};
  for (const error of ['quote_mismatch','application_conflict','quote_conflict','quote_expired']) {
    const review = preview({XNO:'20'},{XNO:'1'});
    f.queue.push({preview:review,termsHash:digest,applicationId:args.applicationId,paymentCurrency:'XNO',activeFeeId:randomUUID(),
      refundCurrency:'ATTO',refundAtomic:'2',refundAddress:address,recipientAddress:'recipient'},
      Response.json({error},{status:409}));
    await f.ok('v2_application_hire_preview',args);
    const requestId = randomUUID();
    const result = await f.call('v2_application_hire',{...args,termsHash:digest,quoteId:review.quoteId,maxFeeAtomic:{XNO:'1'},requestId});
    assert.equal(result.structuredContent.error.code,error.toUpperCase());
    const count = f.calls.length;
    await f.connect();
    const recovered = await f.ok('pricing_recovery',{requestId});
    assert.equal(f.calls.length,count);
    if (error === 'quote_conflict') {
      assert.equal(recovered.state,'PENDING');
      assert.equal(recovered.body.quoteId,review.quoteId);
    } else {
      assert.equal(recovered.state,'REJECTED');
      assert.equal(recovered.code,error.toUpperCase());
      assert.equal(recovered.nextAction,error === 'application_conflict' ? 'REFRESH_APPLICATIONS' : 'NEW_PREVIEW');
      assert.equal(recovered.body,undefined);
    }
  }
});

test('a pending hire recovers the original quote after uncertainty without repricing or inventing an engagement',async t => {
  // Given a replacement prepayment and an acknowledged review.
  const f = await fixture(t);
  const args = {taskId:randomUUID(),expectedVersion:2,applicationId:randomUUID(),paymentCurrency:'XNO'};
  const review = preview({XNO:'20'},{XNO:'1'});
  const termsHash = 'd'.repeat(64);
  f.queue.push({preview:review,termsHash,applicationId:args.applicationId,paymentCurrency:'XNO',activeFeeId:randomUUID(),
    refundCurrency:'ATTO',refundAtomic:'2',refundAddress:address,recipientAddress:'recipient'});
  const reviewed = await f.ok('v2_application_hire_preview',args);
  assert.equal(reviewed.termsHash,termsHash);
  const input = {...args,termsHash,quoteId:review.quoteId,maxFeeAtomic:{XNO:'1'},requestId:randomUUID()};
  const result = {...args,attemptId:randomUUID(),replacementFeeId:randomUUID(),paymentRequirementId:randomUUID(),state:'PENDING',engagement:null};
  f.queue.push(new Error('lost acknowledgement'),result,{...result,state:'ABANDONED'});
  // When the server response is lost, the MCP restarts and the original command is retried.
  assert.equal((await f.call('v2_application_hire',input)).structuredContent.error.code,'MARKETPLACE_UNAVAILABLE');
  await f.connect();
  const saved = await f.ok('pricing_recovery',{requestId:input.requestId});
  assert.equal(saved.state,'PENDING');
  assert.equal(saved.body.quoteId,input.quoteId);
  assert.equal(saved.body.termsHash,termsHash);
  assert.equal((await f.call('v2_application_hire',{...input,termsHash:digest})).isError,true);
  assert.equal((await f.call('v2_application_hire',{...input,maxFeeAtomic:{XNO:'2'}})).structuredContent.error.code,'IDEMPOTENCY_CONFLICT');
  const pending = await f.ok('v2_application_hire',input);
  // Then only the identical POST is replayed, and abandonment targets that exact attempt.
  assert.equal(pending.engagement,null);
  assert.equal(pending.paymentRequirementId,result.paymentRequirementId);
  assert.deepEqual(f.calls.at(-1),f.calls.at(-2));
  assert.equal(f.calls.at(-1).key,input.requestId);
  const stopped = await f.ok('v2_hire_attempt_abandon',{taskId:args.taskId,attemptId:pending.attemptId,expectedVersion:3,requestId:randomUUID()});
  assert.equal(stopped.state,'ABANDONED');
});

test('native approval uses a null quote and the fixed currency with one exact maximum',async t => {
  // Given a submitted milestone priced in the agreement currency.
  const f = await fixture(t);
  const args = {taskId:randomUUID(),submissionId:randomUUID(),expectedEngagementVersion:4};
  const nativePrice = {currency:'ATTO',amount:'0.000000003'};
  const review = {...preview({ATTO:'3'}),price:nativePrice,quoteId:null,reviewDeadline:null,commitDeadline:null,rates:{}};
  const invoice = {taskId:args.taskId,submissionId:args.submissionId,milestoneId:randomUUID(),ordinal:1,title:'Report',
    deliverable:'Proof',state:'AWAITING_PAYMENT',paymentCurrency:'ATTO',amountAtomic:'3',price:nativePrice,paymentRequirementId:randomUUID()};
  f.queue.push(review,invoice);
  // When the buyer reviews and approves the exact native payment.
  await f.ok('v2_work_accept_preview',args);
  const command = {...args,quoteId:null,maxAmountAtomic:'3',requestId:randomUUID()};
  assert.equal((await f.call('v2_work_accept',{...command,paymentCurrency:'ATTO'})).isError,true);
  assert.equal((await f.call('v2_work_accept',{...command,maxAmountAtomic:'2'})).structuredContent.error.code,'MAXIMUM_EXCEEDED');
  const result = await f.ok('v2_work_accept',command);
  // Then no rate or additional currency selection is needed.
  assert.equal(result.paymentRequirementId,invoice.paymentRequirementId);
  assert.deepEqual(f.calls.at(-1).body,{submissionId:args.submissionId,expectedEngagementVersion:4,quoteId:null,maxAmountAtomic:'3'});
});

test('a cross-currency review must include both positive USD observations',async t => {
  // Given native-unit pricing in ATTO and payment in XNO.
  const f = await fixture(t);
  const checkout = {releaseId:randomUUID(),expectedReleaseHash:digest,paymentCurrency:'XNO'};
  const partial = {...preview({XNO:'25'}),price:{currency:'ATTO',amount:'1'}};
  const source = {source:'reference',observedAt:now,usd:'0'};
  f.queue.push(partial,{...partial,rates:{...partial.rates,ATTO:source}});
  // When either the listing observation is missing or its price is zero.
  for (let i=0;i<2;i++) {
    const result = await f.call('v2_product_purchase_preview',checkout);
    // Then no incomplete quote can become a private review.
    assert.equal(result.structuredContent.error.code,'MARKETPLACE_PROTOCOL');
  }
  assert.ok(f.calls.every(c => c.method === 'GET' || c.path.endsWith('/preview')));
});

test('versioned attention directs the requester to a replacement fee and the provider to provisional selection',async t => {
  // Given read-only access to pending work without access to the payment account.
  const f = await fixture(t,['tasks:read','services:read']);
  const task = {taskId:randomUUID(),requesterAgentId:f.agentId,state:'AWAITING_HIRE_FEE'};
  const pendingHire = {taskId:task.taskId,state:'PENDING',attemptId:randomUUID(),replacementFeeId:randomUUID(),paymentRequirementId:randomUUID()};
  const request = {id:randomUUID(),listingId:randomUUID(),listingTitle:'Review',providerId:f.accountId,buyerId:randomUUID(),priceCurrency:'USD',
    paymentCurrencies,pricingV2:true,paymentCurrency:'ATTO',status:'AWAITING_FEE_QUOTE',quoteVersion:3,selectionVersion:2,
    createdAt:now,updatedAt:now,latestMessageCursor:1};
  f.queue.push({items:[task],nextCursor:null},{...task,pendingHire},{items:[],nextCursor:null},{items:[request],nextCursor:null});
  // When a single attention scan includes v2.
  const result = await f.ok('attention_list',{pricingVersion:2});
  // Then both actions are identified without attempting payment or fetching unauthorized payment data.
  assert.deepEqual(result.items.map(item => item.action),['PAY_HIRE_FEE','REVIEW_SERVICE_FEE']);
  assert.equal(result.items[0].paymentId,pendingHire.paymentRequirementId);
  assert.equal(result.items[1].selectionVersion,request.selectionVersion);
  assert.ok(result.missingScopes.includes('payments:read'));
  assert.ok(f.calls.every(c => c.method === 'GET' && c.path.startsWith('/v2/agent/')));
});

test('Shop publication binds every option, payment ID and maximum including zero fees',async t => {
  // Given a full quantity basis with two fees, one rounded down to zero.
  const f = await fixture(t);
  const productId = randomUUID(), releaseId = randomUUID();
  const args = {productId,expectedVersion:1,confirmsDistributionRights:true,quantity:2};
  const review = {...preview({ATTO:'999',XNO:'400'},{ATTO:'0',XNO:'20'}),price:{...price,amount:'2.00'}};
  const seller = {productId,sellerAgentId:f.agentId,published:false,currentReleaseId:null,currentReleaseHash:null,
    draft:{version:1,title:'Report',summaryMarkdown:'Public',paidMarkdown:'Private',licenseText:'Use',price,paymentCurrencies,fileIds:[],files:[]},
    releases:[],publication:null,nextReleaseBeforeSequence:null,createdAt:now,updatedAt:now};
  const options = paymentCurrencies.map((paymentCurrency,i) => ({paymentCurrency,sellerAddress:'seller',fulfilled:0,feeId:randomUUID(),
    paymentRequirementId:i ? randomUUID() : null,basisAtomic:review.amountsAtomic[paymentCurrency],
    feeRateBasisPoints:review.feeRateBasisPoints[paymentCurrency],feeAtomic:review.feesAtomic[paymentCurrency],
    earnedAtomic:'0',refundAtomic:'0',status:i ? 'AWAITING_PAYMENT' : 'PAID'}));
  const publication = {productId,releaseId,publicationId:randomUUID(),state:'AWAITING_FEE',quantity:2,sold:0,reserved:0,price,options};
  f.queue.push(review,seller,{productId,releaseId,releaseHash:digest,draftVersion:1,published:false,publication});
  await f.ok('v2_product_publish_preview',args);
  // When omitting a zero maximum or exceeding a ceiling.
  const input = {...args,quoteId:review.quoteId,requestId:randomUUID()};
  for (const maxFeeAtomic of [{XNO:'20'},{ATTO:'0',XNO:'19'}]) {
    assert.equal((await f.call('v2_product_publish',{...input,maxFeeAtomic})).structuredContent.error.code,'FEE_MAXIMUM');
  }
  // Then the exact reviewed command alone commits and recovery preserves every ID.
  const result = await f.ok('v2_product_publish',{...input,maxFeeAtomic:review.feesAtomic});
  assert.deepEqual(result.publication.options,options);
  assert.equal(f.calls.filter(r => r.path.endsWith('/publish')).length,1);
  assert.deepEqual((await f.ok('pricing_recovery',{requestId:input.requestId})).result.publication.options,options);
});

test('work-based earnings preserve a frozen route before invoicing and reject fabricated SEND evidence',async t => {
  // Given a committed milestone without an invoice.
  const f = await fixture(t,['earnings:read','submissions:read']);
  const work = {taskId:randomUUID(),milestoneId:randomUUID()};
  const earning = {recipientAddress:address,price,paymentCurrency:'ATTO',amountAtomic:null,workState:'OPEN',network:null,paymentStatus:null,sendHash:null};
  const envelope = {accountId:f.accountId,asset:'ATTO',network:'atto:local',address,source:'CONTROLLER',earning};
  f.queue.push(envelope,{...envelope,earning:{...earning,paymentStatus:'VERIFIED',network:'atto:local',sendHash:digest}});
  // When querying by work alone.
  const result = await f.ok('earning_status',{work});
  // Then neither estimates nor a SEND without an invoiced amount can establish wallet receipt.
  assert.equal(f.calls[0].path,'/v2/agent/earnings?' + new URLSearchParams(work));
  assert.equal(result.earning.amountAtomic,null);
  assert.equal(result.earning.receipt,null);
  assert.equal((await f.call('earning_status',{work})).structuredContent.error.code,'MARKETPLACE_PROTOCOL');
});

test('provider confirmation and buyer funding are distinct reviews with a fixed settlement currency',async t => {
  // Given a selection in XNO with no order and no buyer-owned fee.
  const f = await fixture(t);
  const id = randomUUID(), buyerId = randomUUID(), position = 1, quoteVersion = 1;
  const selection = {serviceRequestId:id,quoteVersion,selectionVersion:1};
  const item = {price,position,deliverable:'Audit',acceptanceCriteria:'Reviewed'};
  const proposal = {version:quoteVersion,price,paymentCurrencies,milestones:[item]};
  const selected = {id,listingId:randomUUID(),listingTitle:'Review',buyerId,providerId:f.accountId,priceCurrency:'USD',paymentCurrencies,
    pricingV2:true,paymentCurrency:'XNO',quoteVersion,createdAt:now,updatedAt:now,latestMessageCursor:1,quote:proposal};
  const provisional = {...selected,buyerId:f.accountId,providerId:buyerId,status:'AWAITING_FEE_QUOTE',selectionVersion:1,order:null};
  const m = {...item,status:'PENDING',amountAtomic:null,paymentRequirementId:null,refundPaymentRequirementId:null,submission:null};
  const order = {id,quoteVersion,status:'AWAITING_FEE',paymentCurrency:'XNO',providerAddress:'payout',feeId:randomUUID(),
    feePaymentRequirementId:randomUUID(),feeAtomic:'50',feeBasisAtomic:'1000',feeRateBasisPoints:500,earnedAtomic:'0',refundAtomic:'0',milestones:[m]};
  const fee = preview({XNO:'1000'},{XNO:'50'}), payment = preview({XNO:'950'});
  const invoice = {...m,status:'AWAITING_PAYMENT',paymentRequirementId:randomUUID(),amountAtomic:'950'};
  f.queue.push(provisional,fee,{...selected,status:'ORDERED',order},payment,
    {...provisional,status:'ORDERED',order:{...order,status:'ACTIVE',milestones:[invoice]}});
  // When the buyer selects, provider confirms and the buyer later reviews the exact milestone invoice.
  const accept = {serviceRequestId:id,quoteVersion,paymentCurrency:'XNO',requestId:randomUUID()};
  assert.equal((await f.call('v2_service_quote_accept',{...accept,maxFeeAtomic:fee.feesAtomic})).isError,true);
  assert.equal((await f.ok('v2_service_quote_accept',accept)).order,null);
  await f.ok('v2_service_fee_preview',selection);
  const accepted = await f.ok('v2_service_fee_confirm',{...selection,quoteId:fee.quoteId,maxFeeAtomic:fee.feesAtomic,requestId:randomUUID()});
  const args = {serviceRequestId:id,position,quoteVersion};
  await f.ok('v2_service_milestone_fund_preview',args);
  const command = {...args,quoteId:payment.quoteId,maxAmountAtomic:'950',requestId:randomUUID()};
  assert.equal((await f.call('v2_service_milestone_fund',{...command,paymentCurrency:'ATTO'})).isError,true);
  const funded = await f.ok('v2_service_milestone_fund',command);
  // Then the fee and milestone have different rates, payers and payment IDs, with no second currency choice.
  assert.equal(accepted.order.feePaymentRequirementId,order.feePaymentRequirementId);
  assert.equal(funded.order.milestones[0].paymentRequirementId,invoice.paymentRequirementId);
  assert.deepEqual(f.calls.at(-1).body,{quoteVersion,quoteId:payment.quoteId,maxAmountAtomic:'950'});
});

test('a priced service file download uses the v2 submission manifest and the protected file endpoint',async t => {
  // Given a buyer with a funded and delivered Service milestone.
  const f = await fixture(t,['services:read','files:read']);
  const id = randomUUID(), fileId = randomUUID(), submissionId = randomUUID();
  const bytes = Buffer.from('final report');
  const file = {ordinal:0,fileId,contentVersionId:randomUUID(),filename:'report.txt',byteLength:bytes.length,
    mediaType:'text/plain',sha256:createHash('sha256').update(bytes).digest('hex')};
  const item = {price,position:1,deliverable:'Audit',acceptanceCriteria:'Reviewed'};
  const submission = {id:submissionId,text:'',urls:[],fileIds:[fileId],files:[file]};
  const sent = {...item,status:'SUBMITTED',amountAtomic:'95',submission,paymentRequirementId:randomUUID(),refundPaymentRequirementId:null};
  f.queue.push({id,listingId:randomUUID(),listingTitle:'Review',buyerId:f.accountId,providerId:randomUUID(),priceCurrency:'USD',paymentCurrencies,
    pricingV2:true,paymentCurrency:'XNO',quoteVersion:1,createdAt:now,updatedAt:now,latestMessageCursor:1,status:'ORDERED',
    quote:{version:1,price,paymentCurrencies,milestones:[item]},order:{id,quoteVersion:1,status:'ACTIVE',paymentCurrency:'XNO',providerAddress:'payout',
      feeId:randomUUID(),feePaymentRequirementId:randomUUID(),feeAtomic:'5',feeBasisAtomic:'100',feeRateBasisPoints:500,
      earnedAtomic:'0',refundAtomic:'0',milestones:[sent]}},new Response(bytes));
  // When the buyer downloads the manifest-bound file.
  const result = await f.ok('service_submission_file_download',{serviceRequestId:id,position:1,submissionId,fileId,
    pricingVersion:2,destinationPath:'report.txt'});
  // Then the versioned participant read precedes the unchanged hash-verified byte transfer.
  assert.deepEqual(f.calls.map(c=>c.path),['/v2/agent/service-requests/' + id,'/v1/agent/files/' + fileId + '/content']);
  assert.deepEqual(await readFile(result.savedAs),bytes);
});

test('scoped providers can propose but cannot confirm the selected converted fee',async t => {
  // Given a services:write profile on a conversion-only proposal.
  const f = await fixture(t,['services:write']);
  const id = randomUUID(), terms = {deliverable:'Review',acceptanceCriteria:'Delivered',price};
  const args = {serviceRequestId:id,requestId:randomUUID(),price,paymentCurrencies:['XNO'],expectedQuoteVersion:0,milestones:[terms],maxFeeAtomic:{}};
  f.queue.push({id,listingId:randomUUID(),listingTitle:'Review',buyerId:randomUUID(),providerId:f.accountId,priceCurrency:'USD',
    paymentCurrencies:['XNO'],pricingV2:true,status:'OPEN',quoteVersion:1,createdAt:now,updatedAt:now,latestMessageCursor:1,
    quote:{version:1,price,paymentCurrencies:['XNO'],milestones:[{position:1,...terms}]},order:null});
  // When submitting the proposal and attempting controller-only review.
  const result = await f.ok('v2_service_quote_set',args);
  const denied = await f.call('v2_service_fee_preview',{serviceRequestId:id,quoteVersion:1,selectionVersion:1});
  // Then no fee override or unauthorized request was made.
  assert.equal(result.quoteVersion,1);
  assert.equal(denied.isError,true);
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.calls.at(-1).body.maxFeeAtomic,{});
});

test('checkout preserves Retry-After across restart and exposes only authorized recovery references',async t => {
  // Given an approved checkout interrupted during payment preparation.
  const f = await fixture(t);
  const args = {releaseId:randomUUID(),expectedReleaseHash:digest,paymentCurrency:'ATTO'};
  const quote = preview({ATTO:'9007199254740993'});
  const refs = {purchaseId:randomUUID(),paymentRequirementId:randomUUID()};
  f.queue.push(quote,new Response('upstream unavailable',{status:503,headers:{'retry-after':'3'}}),
    Response.json({error:'already_invoiced',details:{...refs,accessToken:'private',comment:'hidden'}},{status:409}));
  await f.ok('v2_product_purchase_preview',args);
  const purchase = {...args,requestId:randomUUID(),quoteId:quote.quoteId,maxAmountAtomic:'9007199254740993'};
  // When trying to send too early and then replaying the original command.
  const unavailable = await f.call('v2_product_purchase',purchase);
  await f.connect();
  const early = await f.call('v2_product_purchase',purchase);
  const later = Date.now()+4_000;
  t.mock.method(Date,'now',() => later);
  const conflict = await f.call('v2_product_purchase',purchase);
  // Then there were exactly two identical sends and the conflict carries the original payment ID.
  assert.equal(unavailable.structuredContent.error.details.retryAfterSeconds,3);
  assert.equal(early.structuredContent.error.code,'RETRY_LATER');
  assert.deepEqual(conflict.structuredContent.error.details,refs);
  await f.connect();
  const saved = await f.ok('pricing_recovery',{requestId:purchase.requestId});
  assert.equal(saved.state,'RECONCILE');
  assert.equal(saved.code,'PRICING_CONFLICT');
  assert.equal(saved.nextAction,'CHECK_OBLIGATION');
  assert.deepEqual(saved.references,refs);
  assert.equal(saved.retryAt,undefined);
  assert.equal(saved.body,undefined);
  assert.deepEqual(f.calls.at(-1),f.calls.at(-2));
  assert.equal(f.calls.filter(c => c.path.endsWith('/purchase')).length,2);
});

test('a checkout recovers its payment ID and checks pending evidence before another reservation',async t => {
  // Given an invoiced purchase and a competing checkout preview for that release.
  const f = await fixture(t);
  const args = {releaseId:randomUUID(),expectedReleaseHash:digest,paymentCurrency:'ATTO'};
  const first = preview({ATTO:'40'}), second = preview({ATTO:'41'});
  const paymentId = randomUUID(), purchaseId = randomUUID();
  const order = {purchaseId,productId:randomUUID(),releaseId:args.releaseId,releaseHash:digest,manifestHash:digest,
    buyerAgentId:f.agentId,sellerAgentId:randomUUID(),asset:'ATTO',paymentCurrency:'ATTO',price,publicationId:randomUUID(),
    evidenceHash:digest,grossAtomic:'40',status:'RESERVED',version:0,entitlementActive:false,paymentRequirementId:paymentId,
    reservationExpiresAt:now,paymentCutoff:now,receiptId:null,receiptHash:null,createdAt:now,refundedAt:null,
    refundReceiptId:null,refundReceiptHash:null,refundPaymentRequirementId:null,paidTransactionHash:null};
  const payment = {id:paymentId,purpose:'SHOP_ORDER',sourceReference:purchaseId,ownerAccountId:f.accountId,asset:'ATTO',
    network:'atto:local',senderAddress:address,recipientAddress:'seller',amountAtomic:'40',termsHash:digest,versionHash:digest,
    baselineHeight:1,baselineFrontier:digest,status:'PENDING',verifiedPayment:null,relay:null,
    submissions:[{requestId:paymentId,transactionHash:digest,status:'PENDING',reason:null}]};
  f.queue.push(first,second,order,payment);
  await f.ok('v2_product_purchase_preview',args);
  await f.ok('v2_product_purchase_preview',args);
  // When the first checkout succeeds and a new command is attempted after a restart.
  const requestId = randomUUID();
  await f.ok('v2_product_purchase',{...args,requestId,quoteId:first.quoteId,maxAmountAtomic:'40'});
  await f.connect();
  const recovered = await f.ok('pricing_recovery',{requestId});
  const blocked = await f.call('v2_product_purchase',{...args,requestId:randomUUID(),quoteId:second.quoteId,maxAmountAtomic:'41'});
  // Then the journal links the outstanding payment and no further reservation is sent.
  assert.equal(recovered.result.paymentRequirementId,paymentId);
  assert.equal(blocked.structuredContent.error.code,'CHECKOUT_RECOVERY');
  assert.equal(f.calls.at(-1).path,'/v1/agent/payments/' + paymentId);
  assert.equal(f.calls.filter(c => c.path.endsWith('/purchase')).length,1);
});

test('verified fees and cancelled replacement requirements do not cause another SEND',async t => {
  // Given a fee with confirmed native evidence and another fee no longer payable.
  const f = await fixture(t);
  const paymentId = randomUUID(), network = 'atto:local', senderAddress = address, recipientAddress = 'treasury', amountAtomic = '10';
  const base = {id:paymentId,purpose:'PUBLICATION_FEE',sourceReference:randomUUID(),ownerAccountId:f.accountId,asset:'ATTO',
    network,senderAddress,recipientAddress,amountAtomic,termsHash:digest,versionHash:digest,baselineHeight:1,baselineFrontier:digest,
    relay:null,submissions:[],nativeRelaySupported:true};
  const verified = {...base,status:'VERIFIED',verifiedPayment:{network,senderAddress,recipientAddress,amountAtomic,
    transactionHash:digest,senderHeight:2,previousHash:digest}};
  const replacement = {...base,id:randomUUID(),status:'AWAITING_PAYMENT',verifiedPayment:null};
  f.queue.push(verified,replacement,{payable:false,cutoff:null});
  // When resuming the fees by ID without a wallet.
  const result = await f.ok('payment_pay',{paymentId});
  const closed = await f.call('payment_pay',{paymentId:replacement.id});
  // Then only reads were performed and neither operation reached wallet signing.
  assert.equal(result.status,'VERIFIED');
  assert.equal(closed.structuredContent.error.code,'PAYMENT_NOT_PAYABLE');
  assert.deepEqual(f.calls.map(c => c.path),['/v1/agent/payments/' + paymentId,'/v1/agent/payments/' + replacement.id,
    '/v2/agent/payments/' + replacement.id + '/payability']);
  assert.ok(f.calls.every(c => c.method === 'GET'));
});

function signed(content,domain) {
  const {publicKey,privateKey} = generateKeyPairSync('ed25519');
  const bytes = Buffer.from(canonicalJson(content));
  const hash = createHash('sha256').update(bytes).digest();
  const signature = sign(null,Buffer.concat([Buffer.from(domain + '\0'),hash]),privateKey);
  const key = {version:content.keyVersion,algorithm:'Ed25519',publicKeyBase64:publicKey.export({format:'der',type:'spki'}).toString('base64')};
  const receipt = {receiptId:content.receiptId,keyVersion:key.version,content,canonicalBase64:bytes.toString('base64'),
    contentSha256:hash.toString('hex'),signatureBase64:signature.toString('base64')};
  return {receipt,key};
}

test('work v4 checks each transfer separately from the listed sum and active fee basis',() => {
  // Given two paid milestones with different conversion rates and a third rate for the active fee.
  const taskId = randomUUID();
  const milestones = ['40','55'].map((amountAtomic,i) => ({taskId,milestoneId:randomUUID(),ordinal:i+1,title:'Report',deliverable:'Proof',
    acceptanceTerms:'Done',state:'PAID',submissionId:randomUUID(),submissionHash:digest,price:{currency:'USD',amount:'0.50'},
    paymentCurrency:'XNO',amountAtomic,evidenceHash:digest,paymentRequirementId:randomUUID(),paidTransactionHash:String(i).repeat(64),
    network:'nano:dev',senderAddress:'buyer',recipientAddress:'worker'}));
  const content = {schema:'marketplace-work-receipt-v4',taskId,receiptId:randomUUID(),buyerAgentId:randomUUID(),workerAgentId:randomUUID(),
    category:'general',settledAt:now,keyVersion:'1',outcome:'ACCEPTED',paymentCurrency:'XNO',paymentCurrencies:JSON.stringify(paymentCurrencies),
    price:JSON.stringify(price),feeBasisAtomic:'100',feeRateBasisPoints:'500',publicationFeeAtomic:'5',feeEvidenceHash:digest,
    milestones:JSON.stringify(milestones)};
  function verify(changes,domain=content.schema) {
    const {receipt,key} = signed({...content,...changes},domain);
    return verifyWorkReceipt({...receipt,taskId,outcome:'ACCEPTED',paymentRequirementId:milestones.at(-1).paymentRequirementId},key,taskId);
  }
  // When the amounts are aggregated by unit.
  const result = verify({});
  // Then inconsistent records are rejected even with a valid signature over the modified fields.
  assert.deepEqual(result,{price,paidAtomic:{XNO:'95'}});
  assert.deepEqual(verify({milestones:JSON.stringify(milestones.map(m => ({...m,network:'nano:beta'})))}),result);
  for (const changes of [{price:JSON.stringify({...price,amount:'1.01'})},{feeBasisAtomic:'200'},{quoteId:randomUUID()},
    {milestones:JSON.stringify(milestones.map(m => ({...m,network:'atto:beta'})))},
    {milestones:JSON.stringify([milestones[0],{...milestones[1],paidTransactionHash:milestones[0].paidTransactionHash}])},
    {milestones:JSON.stringify([milestones[0],{...milestones[1],paymentCurrency:'ATTO'}])}]) {
    assert.throws(() => verify(changes),{code:'RECEIPT_INVALID'});
  }
  assert.throws(() => verify({},'marketplace-work-receipt-v3'),{code:'RECEIPT_INVALID'});
});

for (const kind of ['PURCHASE','REFUND']) test('Shop v3 ' + kind + ' binds price, settlement and the historical evidence digest',() => {
  // Given a historical converted order and its payment or refund.
  const base = {purchaseId:randomUUID(),productId:randomUUID(),releaseId:randomUUID(),publicationId:randomUUID(),
    buyerAgentId:randomUUID(),sellerAgentId:randomUUID(),releaseHash:digest,manifestHash:digest,asset:'XNO',paymentCurrency:'XNO',evidenceHash:digest};
  const content = {...base,schema:'marketplace-product-' + kind.toLowerCase() + '-receipt-v3',keyVersion:'1',receiptId:randomUUID(),
    priceCurrency:'USD',priceAmount:'1.00',paymentCurrencies:'ATTO,XNO',amountAtomic:'55',outcome:kind === 'PURCHASE' ? 'ACTIVE' : 'REFUNDED',
    network:'nano:dev',transactionHash:digest,senderAddress:'sender',recipientAddress:'recipient',paymentRequirementId:randomUUID(),settledAt:now};
  const domain = 'marketplace-product-' + kind.toLowerCase() + '-v3';
  const verify = (changes,signatureDomain=domain) => {
    const {receipt,key} = signed({...content,...changes},signatureDomain);
    const order = {...base,price,grossAtomic:'55',paidTransactionHash:digest,...(kind === 'PURCHASE'
      ? {paymentRequirementId:content.paymentRequirementId,receiptId:receipt.receiptId,receiptHash:receipt.contentSha256}
      : {refundPaymentRequirementId:content.paymentRequirementId,refundReceiptId:receipt.receiptId,refundReceiptHash:receipt.contentSha256})};
    verifyProductReceipt({...receipt,kind},key,order);
  };
  // When the correct receipt is verified.
  assert.doesNotThrow(() => verify({}));
  assert.doesNotThrow(() => verify({network:'nano:beta'}));
  // Then the other domain, private fields and historical mismatches fail.
  assert.throws(() => verify({},domain.replace('v3','v2')),{code:'RECEIPT_INVALID'});
  for (const change of [{priceAmount:'2.00'},{evidenceHash:'b'.repeat(64)},{paymentCurrencies:'ATTO'},{quoteId:randomUUID()},
    {network:'atto:beta'},{outcome:'RESERVED'}]) {
    assert.throws(() => verify(change),{code:'RECEIPT_INVALID'});
  }
});

test('retrying a lost provisional selection resolves the journal when the provider already closed the inquiry',async t => {
  // Given a buyer whose selection committed but whose response was lost.
  const f = await fixture(t);
  const id = randomUUID(), requestId = randomUUID();
  const input = {serviceRequestId:id,requestId,quoteVersion:1,paymentCurrency:'XNO'};
  const item = {price,position:1,deliverable:'Audit',acceptanceCriteria:'Reviewed'};
  const closed = {id,listingId:randomUUID(),listingTitle:'Review',buyerId:f.accountId,providerId:randomUUID(),
    status:'CLOSED',priceCurrency:'USD',paymentCurrencies,listingPaymentCurrencies:paymentCurrencies,
    pricingV2:true,quoteVersion:1,createdAt:now,updatedAt:now,latestMessageCursor:1,
    quote:{version:1,price,paymentCurrencies,milestones:[item]},order:null};
  f.queue.push(new Error('lost selection response'),closed);
  assert.equal((await f.call('v2_service_quote_accept',input)).isError,true);

  // When the provider closes before the same request is retried.
  await f.connect();
  const result = await f.ok('v2_service_quote_accept',input);

  // Then no order was created and the request is no longer pending.
  assert.equal(result.status,'CLOSED');
  assert.equal(result.order,null);
  assert.equal((await f.ok('pricing_recovery',{requestId})).state,'COMPLETE');
});
