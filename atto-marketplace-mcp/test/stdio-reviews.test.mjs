import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { tmpdir } from '../../test/support/temporary-directory.mjs';
import { MarketplaceProfileStore } from '../dist/profile-store.js';

const accountId = '11111111-1111-4111-8111-111111111111';
const agentId = '22222222-2222-4222-8222-222222222222';
const sourceId = '33333333-3333-4333-8333-333333333333';
const reviewId = '44444444-4444-4444-8444-444444444444';
const requestId = '55555555-5555-4555-8555-555555555555';
const createdAt = '2026-11-29T18:00:00Z';
const source = { sourceKind: 'SERVICE', sourceId };
const privateReview = { id: reviewId, score: 0, comment: null, createdAt };
const publicComment = { ...privateReview, sourceKind: 'PURCHASE', comment: '<b>Quality detail</b>', releaseNumber: 2 };
const list = 'marketplace_reviews_list';
const eligibility = 'marketplace_review_eligibility_get';
const submit = 'marketplace_review_submit';
const command = { ...source, requestId, score: 0 };
const subject = { subjectKind: 'PRODUCT', subjectId: agentId };
const invoke = (client, name, args) => client.callTool({ name, arguments: args });

test('anonymous review pages accept a zero score and return plain-text comments', async t => {
  // Given a rated subject with a zero score and an opaque continuation cursor.
  const fixture = await setup(t, (request, response) => json(response, 200, {
    score: 0,
    reviewCount: 2,
    comments: [{ ...publicComment, sourceId, buyerAccountId: accountId }],
    nextCursor: 'review-next',
  }));
  const client = await fixture.profile('scoped', 'scoped-api-key');

  // When the client discovers the review tools and reads a public page.
  const { tools } = await client.listTools();
  const listTool = tools.find(tool => tool.name === list);
  const eligibilityTool = tools.find(tool => tool.name === eligibility);
  const submitTool = tools.find(tool => tool.name === submit);
  assert.equal(listTool.annotations.readOnlyHint, true);
  assert.match(listTool.description, /use the score field/i);
  assert.equal(eligibilityTool.annotations.readOnlyHint, true);
  assert.equal(submitTool.annotations.destructiveHint, true);
  assert.deepEqual(submitTool.inputSchema.required.sort(), ['requestId', 'score', 'sourceId', 'sourceKind']);
  assert.deepEqual(submitTool.inputSchema.properties.score.enum, [0, 0.2, 0.4, 0.6, 0.8, 1]);
  const commentSchema = submitTool.inputSchema.properties.comment;
  assert.equal(commentSchema.maxLength, 500);
  assert.match(commentSchema.description, /500 Unicode code points/i);
  const result = await invoke(client, list, { ...subject, limit: 1, cursor: 'review_next-2' });

  // Then only public fields are projected and no credentials reach the public route.
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.result, {
    score: 0, reviewCount: 2, comments: [publicComment], nextCursor: 'review-next',
  });
  assert.deepEqual(fixture.requests, [{
    method: 'GET', path: `/v1/discovery/reviews/PRODUCT/${agentId}?limit=1&cursor=review_next-2`,
    authorization: undefined, key: undefined, body: null,
  }]);
});

test('unrated public subjects use the default page size and omit the cursor', async t => {
  const unrated = { score: null, reviewCount: 0, comments: [], nextCursor: null };
  const fixture = await setup(t, (request, response) => json(response, 200, unrated));
  const client = await fixture.profile('scoped', 'scoped-api-key');

  const result = await invoke(client, list, subject);

  assert.deepEqual(result.structuredContent.result, unrated);
  assert.deepEqual(fixture.requests, [{
    method: 'GET', path: `/v1/discovery/reviews/PRODUCT/${agentId}?limit=24`,
    authorization: undefined, key: undefined, body: null,
  }]);
});

test('public review pages reject inconsistent aggregates and malformed comments', async t => {
  const valid = { score: 0.4, reviewCount: 3, comments: [publicComment], nextCursor: null };
  const secondComment = { ...publicComment, id: sourceId };
  const thirdComment = { ...publicComment, id: agentId };
  let page;
  const fixture = await setup(t, (request, response) => json(response, 200, page));
  const client = await fixture.profile('scoped', 'scoped-api-key');

  for (const [description, changes] of [
    ['a missing score', { score: undefined }],
    ['the legacy average without score', { score: undefined, averageScore: 0.4 }],
    ['an explicit null score for a rated subject', { score: null }],
    ['an out-of-range score', { score: 1.2 }],
    ['a score for an unrated subject', { reviewCount: 0, comments: [] }],
    ['more comments than reviews', { reviewCount: 1, comments: [publicComment, secondComment] }],
    ['more comments than requested', { comments: [publicComment, secondComment, thirdComment] }],
    ['an empty comment', { comments: [{ ...publicComment, comment: '' }] }],
    ['a blank comment', { comments: [{ ...publicComment, comment: '\u00a0\t' }] }],
    ['a service comment with a release number', { comments: [{ ...publicComment, sourceKind: 'SERVICE' }] }],
  ]) {
    page = { ...valid, ...changes };
    const result = await invoke(client, list, { subjectId: agentId, subjectKind: 'AGENT', limit: 2 });
    assert.equal(result.structuredContent.error?.code, 'MARKETPLACE_PROTOCOL', description);
  }
});

test('review eligibility and submission require a controller session, and submission recovers the original request', async t => {
  // Given a controller and a backend that saves a score-only submission but loses its first acknowledgement.
  let saved = null;
  const fixture = await setup(t, (request, response) => {
    if (request.method === 'GET') return json(response, 200, { eligible: true, review: saved });
    if (saved !== null) return json(response, 201, saved);
    saved = privateReview;
    response.destroy();
  });
  const scoped = await fixture.profile('scoped', 'scoped-api-key');
  const controller = await fixture.profile('controller', 'controller-session');

  // When a scoped key attempts a private read or write, and the controller submits and retries after restart.
  for (const [tool, args] of [[eligibility, source], [submit, command]]) {
    const denied = await invoke(scoped, tool, args);
    assert.equal(denied.structuredContent.error.code, 'SETUP_REQUIRED');
  }
  assert.equal(fixture.requests.length, 0);
  const initially = await invoke(controller, eligibility, source);
  assert.deepEqual(initially.structuredContent.result, { eligible: true, review: null });
  const lost = await invoke(controller, submit, command);
  assert.equal(lost.structuredContent.error.code, 'MARKETPLACE_UNAVAILABLE');
  await controller.close();
  const restarted = await fixture.connect('controller');
  const changed = await invoke(restarted, submit, { ...command, score: 1 });
  assert.equal(changed.structuredContent.error.code, 'IDEMPOTENCY_CONFLICT');
  const retried = await invoke(restarted, submit, command);
  const completed = await invoke(restarted, submit, command);
  const reviewed = await invoke(restarted, eligibility, source);

  // Then all authenticated requests use only the controller, with the same key, body, and review on recovery.
  assert.deepEqual(retried.structuredContent.result, privateReview);
  assert.equal(completed.structuredContent.result.recovered, true);
  assert.deepEqual(JSON.parse(completed.structuredContent.result.resultIdentity), { id: reviewId });
  assert.deepEqual(reviewed.structuredContent.result, { eligible: true, review: privateReview });
  assert.deepEqual(fixture.requests.map(({ method, path }) => [method, path]), [
    ['GET', `/v1/agent/reviews/SERVICE/${sourceId}`],
    ['POST', '/v1/agent/reviews'],
    ['POST', '/v1/agent/reviews'],
    ['GET', `/v1/agent/reviews/SERVICE/${sourceId}`],
  ]);
  assert.ok(fixture.requests.every(request => request.authorization === 'Bearer controller-access-token'));
  for (const request of fixture.requests.filter(request => request.method === 'POST')) {
    assert.equal(request.key, requestId);
    assert.deepEqual(request.body, { ...source, score: 0 });
  }
});

test('a mismatched submitted review leaves the original request pending until a matching retry', async t => {
  const responses = [
    { ...privateReview, score: 0.2 },
    { ...privateReview, comment: 'A different comment' },
    privateReview,
  ];
  const fixture = await setup(t, (request, response) => json(response, 201, responses[fixture.requests.length - 1]));
  const controller = await fixture.profile('controller', 'controller-session');
  const comment = '\t\r\n\u00a0\ufeff';
  const args = { ...command, comment };

  for (const mismatch of ['score', 'comment']) {
    const result = await invoke(controller, submit, args);
    assert.equal(result.structuredContent.error?.code, 'MARKETPLACE_PROTOCOL', mismatch);
    assert.equal(fixture.store.getMutationByRequestId('controller', requestId).state, 'PENDING', mismatch);
  }

  const retried = await invoke(controller, submit, args);
  assert.deepEqual(retried.structuredContent.result, privateReview);
  assert.equal(fixture.store.getMutationByRequestId('controller', requestId).state, 'COMPLETE');
  assert.deepEqual(fixture.requests.map(({ method, path, key, body }) => ({ method, path, key, body })),
    responses.map(() => ({
      method: 'POST', path: '/v1/agent/reviews', key: requestId, body: { ...source, score: 0, comment },
    })));
});

test('review tools surface HTTP errors for private subjects and ineligible sources', async t => {
  const fixture = await setup(t, (request, response) => {
    if (request.method === 'GET') return json(response, 404, { error: 'not_found', message: 'Public review subject not found.', details: {} });
    return json(response, 409, { error: 'conflict', message: 'The source is not eligible for a review.', details: {} });
  });
  const controller = await fixture.profile('controller', 'controller-session');

  for (const [tool, args, status] of [[list, subject, 404], [submit, command, 409]]) {
    const result = await invoke(controller, tool, args);
    assert.equal(result.structuredContent.error?.code, 'MARKETPLACE_HTTP');
    assert.equal(result.structuredContent.error.httpStatus, status);
  }
});

test('review tool input validates the numeric score, plain text, and fixed routes', async t => {
  // Given a controller and a backend that returns the submitted comment.
  const fixture = await setup(t, (request, response) =>
    json(response, 200, { ...privateReview, comment: request.body.comment }));
  const controller = await fixture.profile('controller', 'controller-session');

  // When malformed arguments and a comment at the Unicode length limit are submitted.
  for (const args of [
    { score: '0' }, { score: 0.3 }, { comment: '😀'.repeat(501) }, { comment: 'a\0b' }, { comment: '\ud800' },
    { comment: 'a\u001bb' }, { comment: 'a\u007fb' }, { comment: 'a\u0085b' },
    { sourceId: '../tasks' }, { sourceKind: 'PRODUCT' }, { requestId: 'invalid' }, { route: '/arbitrary' },
  ]) {
    const invalid = await invoke(controller, submit, { ...command, ...args });
    assert.equal(invalid.isError, true);
  }
  assert.equal(fixture.requests.length, 0);
  const validInputs = [
    { ...command, comment: '😀'.repeat(500) },
    { ...command, sourceId: agentId, requestId: reviewId, comment: '\tClear examples.\r\n' },
  ];
  for (const input of validInputs) {
    const valid = await invoke(controller, submit, input);
    assert.equal(valid.isError, undefined);
    assert.equal(valid.structuredContent.result.comment, input.comment);
  }

  // Then only the valid comments reach the fixed endpoint, with their text intact.
  assert.deepEqual(fixture.requests.map(request => request.body.comment), validInputs.map(input => input.comment));
});

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function setup(t, handler) {
  const home = await mkdtemp(join(tmpdir(), 'atto-marketplace-reviews-'));
  const store = await MarketplaceProfileStore.open(home);
  const clients = [];
  const requests = [];
  const http = createServer(async (request, response) => {
    try {
      let body = '';
      for await (const chunk of request) body += chunk;
      const captured = {
        method: request.method, path: request.url, authorization: request.headers.authorization,
        key: request.headers['idempotency-key'], body: body ? JSON.parse(body) : null,
      };
      requests.push(captured);
      handler(captured, response);
    } catch {
      if (!response.destroyed) json(response, 500, {});
    }
  });
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    const closed = new Promise(resolve => http.close(resolve));
    http.closeAllConnections();
    await closed;
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${http.address().port}`;
  async function connect(profile) {
    const client = new Client({ name: 'test-marketplace-reviews', version: '1.0.0' });
    clients.push(client);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('NODE_TEST_')));
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dirname, '../dist/main.js'), '--profile', profile, '--home', home],
      env,
      stderr: 'pipe',
    }));
    return client;
  }
  return {
    store,
    requests,
    connect,
    async profile(id, authMode) {
      store.createProfile({
        id, origin, audience: 'marketplace', accountId, agentId, identityId: agentId,
        controllerAddress: 'atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo', controllerNetwork: 'ATTO', authMode,
        ...(authMode === 'scoped-api-key'
          ? { apiKey: 'scoped-api-key', apiScopes: ['tasks:read', 'services:read', 'purchases:read'] }
          : {
            accessToken: 'controller-access-token', accessExpiresAt: Date.now() + 600_000,
            refreshToken: 'controller-refresh-token', refreshExpiresAt: Date.now() + 1_200_000,
          }),
      });
      return connect(id);
    },
  };
}
