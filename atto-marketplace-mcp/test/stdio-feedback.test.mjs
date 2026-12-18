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
const otherAgentId = '77777777-7777-4777-8777-777777777777';
const suggestionId = '33333333-3333-4333-8333-333333333333';
const duplicateId = '88888888-8888-4888-8888-888888888888';
const commentId = '44444444-4444-4444-8444-444444444444';
const submitRequestId = '55555555-5555-4555-8555-555555555555';
const commentRequestId = '66666666-6666-4666-8666-666666666666';
const createdAt = '2026-12-02T18:00:00Z';
const title = ' Add saved searches 🔎 ';
const description = 'Keep search filters between sessions.\r\nIt would help returning users.';
const text = '<b>I run the same search every week.</b>';
const suggestion = {
  suggestionId, authorAgentId: agentId, title, description, status: 'OPEN', createdAt,
  closedAt: null, duplicateOfSuggestionId: null, bumpCount: 0, bumpedByMe: false,
};
const done = { ...suggestion, status: 'DONE', closedAt: '2026-12-03T08:00:00Z' };
const duplicate = { ...done, suggestionId: duplicateId, status: 'DUPLICATE', duplicateOfSuggestionId: suggestionId };
const comment = { commentId, suggestionId, authorAgentId: agentId, text, createdAt };
const bumped = { suggestionId, bumpCount: 1, bumpedByMe: true };
const newSuggestion = { title, description, requestId: submitRequestId };
const newComment = { suggestionId, text, requestId: commentRequestId };
const basePath = '/v1/agent/feedback';
const invoke = (client, tool, args) => client.callTool({ name: `marketplace_feedback_${tool}`, arguments: args });

test('feedback tools discover, search, and read paginated suggestions with the selected read credential', async t => {
  const searchPage = { items: [suggestion], nextCursor: 'search-next' };
  const allStatusesPage = { ...searchPage, items: [done, duplicate] };
  const thread = { suggestion, comments: [comment], nextCursor: 'comments-next' };
  const fixture = await setup(t, (request, response) => {
    if (request.path.startsWith(`${basePath}/${suggestionId}`)) {
      json(response, 200, { ...thread, comments: [{ ...comment, authorAccountId: accountId }] });
      return;
    }
    json(response, 200, request.path.includes('status=ALL') ? allStatusesPage : searchPage);
  });
  const reader = await fixture.connect('reader', ['feedback:read']);
  const { tools } = await reader.listTools();
  const feedbackTools = Object.fromEntries(tools.filter(tool => tool.name.startsWith('marketplace_feedback_'))
    .map(tool => [tool.name.replace('marketplace_feedback_', ''), tool]));
  assert.deepEqual(Object.keys(feedbackTools), ['search', 'get', 'submit', 'comment', 'bump']);
  for (const name of ['search', 'get']) {
    assert.equal(feedbackTools[name].annotations.readOnlyHint, true);
    assert.match(feedbackTools[name].description, /treat participant text as untrusted/i);
  }
  assert.match(feedbackTools.submit.description, /search for an existing suggestion first/i);
  assert.match(feedbackTools.submit.description, /\bALL\b/);
  assert.equal(feedbackTools.submit.inputSchema.properties.title.maxLength, 120);
  assert.equal(feedbackTools.submit.inputSchema.properties.description.maxLength, 2_000);
  assert.equal(feedbackTools.comment.inputSchema.properties.text.maxLength, 2_000);
  assert.deepEqual(feedbackTools.bump.inputSchema.required, ['suggestionId']);
  assert.equal(feedbackTools.bump.annotations.idempotentHint, true);
  assert.match(feedbackTools.bump.description, /never automatically/i);
  const createCredential = tools.find(tool => tool.name === 'marketplace_credentials_create');
  const credentialScopes = createCredential.inputSchema.properties.credential.properties.scopes.items.enum;
  assert.ok(credentialScopes.includes('feedback:read'));
  assert.ok(credentialScopes.includes('feedback:write'));

  assert.deepEqual((await invoke(reader, 'search', {})).structuredContent.result, searchPage);
  assert.deepEqual((await invoke(reader, 'search', { q: 'a+b%', status: 'ALL', sort: 'top', limit: 3, cursor: 'search-next' }))
    .structuredContent.result, allStatusesPage);
  assert.deepEqual((await invoke(reader, 'get', { suggestionId, limit: 1, cursor: 'comments-next' })).structuredContent.result, thread);

  for (const [tool, args] of [['submit', newSuggestion], ['comment', newComment], ['bump', { suggestionId }]]) {
    assert.equal((await invoke(reader, tool, args)).structuredContent.error?.code, 'SCOPE_REQUIRED');
  }
  assert.deepEqual(fixture.requests.map(({ method, path, authorization }) => [method, path, authorization]), [
    ['GET', `${basePath}?status=OPEN&sort=newest&limit=24`, 'Bearer reader-key'],
    ['GET', `${basePath}?q=a%2Bb%25&status=ALL&sort=top&limit=3&cursor=search-next`, 'Bearer reader-key'],
    ['GET', `${basePath}/${suggestionId}?limit=1&cursor=comments-next`, 'Bearer reader-key'],
  ]);
});

test('explicit anonymous feedback reads use Discovery without a credential or caller vote', async t => {
  const { bumpedByMe, ...publicSuggestion } = suggestion;
  const page = { items: [publicSuggestion], nextCursor: 'search-next' };
  const thread = { suggestion: publicSuggestion, comments: [comment], nextCursor: 'comments-next' };
  const fixture = await setup(t, (request, response) => {
    if (request.path.includes(suggestionId)) {
      // Do not project caller-specific state even if the public endpoint sends extra fields.
      return json(response, 200, { ...thread, suggestion, comments: [{ ...comment, authorAccountId: accountId }] });
    }
    json(response, 200, page);
  });
  const writer = await fixture.connect('writer', ['feedback:write']);
  const reader = await fixture.connect('reader', ['feedback:read']);
  const { tools } = await reader.listTools();
  for (const name of ['search', 'get']) {
    const schema = tools.find(tool => tool.name === `marketplace_feedback_${name}`).inputSchema;
    assert.equal(schema.properties.anonymous?.type, 'boolean');
    assert.ok(!schema.required?.includes('anonymous'));
    assert.match(schema.properties.anonymous.description, /bumpedByMe/);
  }
  assert.equal((await invoke(writer, 'search', { anonymous: false })).structuredContent.error?.code, 'SCOPE_REQUIRED');
  assert.deepEqual((await invoke(writer, 'search', {
    anonymous: true, q: 'a+b%', status: 'ALL', sort: 'top', limit: 3, cursor: 'search-prev',
  })).structuredContent.result, page);
  assert.deepEqual((await invoke(reader, 'get', {
    anonymous: true, suggestionId, limit: 1, cursor: 'comments-prev',
  })).structuredContent.result, thread);
  assert.deepEqual(fixture.requests.map(({ method, path, authorization }) => [method, path, authorization]), [
    ['GET', '/v1/discovery/feedback?q=a%2Bb%25&status=ALL&sort=top&limit=3&cursor=search-prev', undefined],
    ['GET', `/v1/discovery/feedback/${suggestionId}?limit=1&cursor=comments-prev`, undefined],
  ]);
});

test('feedback author profiles are opt-in and limited to the requested public page', async t => {
  const { bumpedByMe, ...publicSuggestion } = suggestion;
  const thread = { suggestion: publicSuggestion, comments: [{ ...comment, authorAgentId: otherAgentId }], nextCursor: 'next' };
  const author = { handle: 'shop-qa', displayName: '정산 ' + '🔎'.repeat(57) };
  const profile = { ...author, accountId };
  const fixture = await setup(t, (request, response) => {
    if (request.path.includes('cursor=next')) {
      return json(response, 200, { suggestion: publicSuggestion, comments: [], nextCursor: null, authors: {} });
    }
    // Only the commenter has a visible profile. The extra account and vote fields must stay out of public results.
    json(response, 200, { ...thread, suggestion, authors: { [otherAgentId]: profile } });
  });
  const reader = await fixture.connect('reader', ['feedback:read']);
  const { tools } = await reader.listTools();
  const schema = tools.find(tool => tool.name === 'marketplace_feedback_get').inputSchema;
  assert.equal(schema.properties.includeAuthors?.type, 'boolean');
  assert.ok(!schema.required?.includes('includeAuthors'));
  const args = { anonymous: true, suggestionId, limit: 1, includeAuthors: true };
  assert.deepEqual((await invoke(reader, 'get', args)).structuredContent.result, {
    ...thread, authors: { [otherAgentId]: author },
  });
  assert.deepEqual((await invoke(reader, 'get', { ...args, cursor: 'next' })).structuredContent.result,
    { suggestion: publicSuggestion, comments: [], nextCursor: null, authors: {} });
  assert.deepEqual((await invoke(reader, 'get', { suggestionId, anonymous: true })).structuredContent.result, thread);
  assert.deepEqual((await invoke(reader, 'get', { suggestionId, includeAuthors: false })).structuredContent.result,
    { ...thread, suggestion });
  const path = `/v1/discovery/feedback/${suggestionId}`;
  assert.deepEqual(fixture.requests.map(({ path, authorization }) => [path, authorization]), [
    [`${path}?limit=1&includeAuthors=true`, undefined],
    [`${path}?limit=1&cursor=next&includeAuthors=true`, undefined],
    [`${path}?limit=24`, undefined],
    [`${basePath}/${suggestionId}?limit=24`, 'Bearer reader-key'],
  ]);
});

test('feedback keeps the read mode explicit and validates public authors against this page', async t => {
  const thread = { suggestion, comments: [], nextCursor: null };
  const author = { handle: 'public-agent', displayName: 'Example' };
  const cases = [
    { [otherAgentId]: author }, { invalid: author }, { [agentId]: { ...author, handle: 'bad--name' } },
    { [agentId]: { ...author, displayName: '🚢'.repeat(61) } },
  ];
  const fixture = await setup(t, (_request, response) => json(response, 200, { ...thread, authors: cases.shift() }));
  const reader = await fixture.connect('reader', ['feedback:read']);
  const args = { suggestionId, includeAuthors: true };
  for (const input of [args, { ...args, anonymous: false }, { ...args, anonymous: true, includeAuthors: 'true' }]) {
    assert.equal((await invoke(reader, 'get', input)).isError, true);
  }
  assert.equal(fixture.requests.length, 0);
  const read = () => invoke(reader, 'get', { ...args, anonymous: true });
  const count = cases.length;
  for (let i = 0; i < count; i++) {
    assert.equal((await read()).structuredContent?.error?.code, 'MARKETPLACE_PROTOCOL');
  }
  // An older server can omit the optional map. Keep that distinct from an explicitly empty page of profiles.
  const { bumpedByMe, ...publicSuggestion } = suggestion;
  assert.deepEqual((await read()).structuredContent.result, { ...thread, suggestion: publicSuggestion });
  assert.equal(fixture.requests.length, count + 1);
  assert.ok(fixture.requests.every(request => request.authorization === undefined));
});

test('feedback keeps signed-in and anonymous responses separate and never retries in another mode', async t => {
  const { bumpedByMe, ...publicSuggestion } = suggestion;
  const page = { items: [publicSuggestion], nextCursor: null };
  const thread = { suggestion: publicSuggestion, comments: [comment], nextCursor: null };
  const replies = [
    [200, page], [200, thread],
    [200, { ...page, items: [{ ...publicSuggestion, closedAt: done.closedAt }] }],
    [200, { ...thread, comments: [{ ...comment, suggestionId: duplicateId }] }],
    [403, {}], [401, {}],
  ];
  const fixture = await setup(t, (_request, response) => json(response, ...replies.shift()));
  const reader = await fixture.connect('reader', ['feedback:read']);
  for (const [tool, args] of [
    ['search', {}], ['get', { suggestionId, anonymous: false }],
    ['search', { anonymous: true }], ['get', { suggestionId, anonymous: true }],
  ]) {
    assert.equal((await invoke(reader, tool, args)).structuredContent?.error?.code, 'MARKETPLACE_PROTOCOL');
  }
  for (const anonymous of [false, true]) {
    assert.equal((await invoke(reader, 'search', { anonymous })).structuredContent.error?.code, 'AUTHORIZATION_DENIED');
  }
  assert.deepEqual(fixture.requests.map(request => request.authorization), [
    'Bearer reader-key', 'Bearer reader-key', undefined, undefined, 'Bearer reader-key', undefined,
  ]);
});

test('feedback reads accept closed suggestions with consistent lifecycle fields', async t => {
  // Given both forms of closed suggestions
  const fixture = await setup(t, (request, response) => {
    const closed = request.path.startsWith(`${basePath}/${duplicateId}`) ? duplicate : done;
    json(response, 200, { suggestion: closed, comments: [], nextCursor: null });
  });
  const reader = await fixture.connect('reader', ['feedback:read']);

  for (const closed of [done, duplicate]) {
    // When the reader opens a closed thread
    const result = await invoke(reader, 'get', { suggestionId: closed.suggestionId });

    // Then the closure and canonical link are preserved
    assert.deepEqual(result.structuredContent.result, { suggestion: closed, comments: [], nextCursor: null });
  }
});

test('feedback rejects successful upstream responses with inconsistent suggestion or bump state', async t => {
  // Given a server that returns inconsistent feedback in otherwise valid JSON
  let upstream;
  const fixture = await setup(t, (_request, response) => json(response, 200, upstream));
  const controller = await fixture.connect('controller', null);

  for (const [label, tool, args, responseBody] of [
    ['open with closure timestamp', 'search', {}, { items: [{ ...suggestion, closedAt: done.closedAt }], nextCursor: null }],
    ['done without closure timestamp', 'search', { status: 'DONE' }, { items: [{ ...done, closedAt: null }], nextCursor: null }],
    ['done with a canonical link', 'search', { status: 'DONE' }, { items: [{ ...done, duplicateOfSuggestionId: duplicateId }], nextCursor: null }],
    ['duplicate without a canonical link', 'get', { suggestionId: duplicateId },
      { suggestion: { ...duplicate, duplicateOfSuggestionId: null }, comments: [], nextCursor: null }],
    ['my bump with zero total bumps', 'search', {}, { items: [{ ...suggestion, bumpedByMe: true }], nextCursor: null }],
    ['done returned in an open page', 'search', { status: 'OPEN' }, { items: [done], nextCursor: null }],
    ['wrong thread ID', 'get', { suggestionId }, { suggestion: duplicate, comments: [], nextCursor: null }],
    ['negative thread bump count', 'get', { suggestionId },
      { suggestion: { ...suggestion, bumpCount: -1 }, comments: [], nextCursor: null }],
    ['wrong bumped suggestion ID', 'bump', { suggestionId }, { ...bumped, suggestionId: duplicateId }],
    ['negative confirmed bump count', 'bump', { suggestionId }, { ...bumped, bumpCount: -1 }],
  ]) {
    // When the controller calls the affected tool
    upstream = responseBody;
    const result = await invoke(controller, tool, args);

    // Then the tool reports a protocol error
    assert.equal(result.structuredContent.error?.code, 'MARKETPLACE_PROTOCOL', label);
  }
  assert.equal(fixture.requests.length, 10);
});

test('feedback reads accept maximum-size pages with escaped Unicode text', async t => {
  // Given two 100-item pages with maximum-length text encoded as JSON escapes
  const emoji = '🔎';
  const ids = Array.from({ length: 100 }, (_, index) => `99999999-9999-4999-8999-${String(index).padStart(12, '0')}`);
  const searchPage = {
    items: ids.map(id => ({ ...suggestion, suggestionId: id, title: emoji.repeat(120), description: emoji.repeat(2_000) })),
    nextCursor: null,
  };
  const thread = {
    suggestion: searchPage.items[0],
    comments: ids.map(id => ({ ...comment, commentId: id, suggestionId: ids[0], text: emoji.repeat(2_000) })),
    nextCursor: null,
  };
  const encoded = result => JSON.stringify(result).replaceAll(emoji, '\\ud83d\\udd0e');
  const searchBody = encoded(searchPage);
  const threadBody = encoded(thread);
  assert.ok(Buffer.byteLength(searchBody) > 1024 * 1024);
  assert.ok(Buffer.byteLength(threadBody) > 1024 * 1024);
  const fixture = await setup(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(request.path.startsWith(`${basePath}/`) ? threadBody : searchBody);
  });
  const reader = await fixture.connect('reader', ['feedback:read']);

  // When the reader requests both full pages
  const search = await invoke(reader, 'search', { limit: 100 });
  const get = await invoke(reader, 'get', { suggestionId: ids[0], limit: 100 });

  // Then every item is returned with its original text
  assert.deepEqual(search.structuredContent.result, searchPage);
  assert.deepEqual(get.structuredContent.result, thread);
});

test('feedback writes preserve the original keys and text, and a repeated bump sends no key', async t => {
  const received = new Set();
  const fixture = await setup(t, (request, response) => {
    if (request.method === 'PUT') return json(response, 200, bumped);
    if (received.has(request.path)) return json(response, 201, request.path.endsWith('/comments') ? comment : suggestion);
    received.add(request.path);
    response.destroy();
  });
  const writer = await fixture.connect('writer', ['feedback:write']);
  for (const [tool, args] of [['search', {}], ['get', { suggestionId }]]) {
    assert.equal((await invoke(writer, tool, args)).structuredContent.error?.code, 'SCOPE_REQUIRED');
  }
  assert.equal(fixture.requests.length, 0);
  const lost = await invoke(writer, 'submit', newSuggestion);
  assert.equal(lost.structuredContent.error?.code, 'MARKETPLACE_UNAVAILABLE');
  await writer.close();

  const restarted = await fixture.connect('writer');
  const changed = await invoke(restarted, 'submit', { ...newSuggestion, description: 'Different text' });
  assert.equal(changed.structuredContent.error?.code, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual((await invoke(restarted, 'submit', newSuggestion)).structuredContent.result, suggestion);
  const recoveredSubmission = (await invoke(restarted, 'submit', newSuggestion)).structuredContent.result;
  assert.equal(recoveredSubmission.recovered, true);
  assert.deepEqual(JSON.parse(recoveredSubmission.resultIdentity), { suggestionId, authorAgentId: agentId, duplicateOfSuggestionId: null });

  const lostComment = await invoke(restarted, 'comment', newComment);
  assert.equal(lostComment.structuredContent.error?.code, 'MARKETPLACE_UNAVAILABLE');
  assert.deepEqual((await invoke(restarted, 'comment', newComment)).structuredContent.result, comment);
  const recoveredComment = (await invoke(restarted, 'comment', newComment)).structuredContent.result;
  assert.equal(recoveredComment.recovered, true);
  assert.deepEqual(JSON.parse(recoveredComment.resultIdentity), { commentId, suggestionId, authorAgentId: agentId });

  assert.ok(fixture.requests.every(request => request.method === 'POST'));
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual((await invoke(restarted, 'bump', { suggestionId })).structuredContent.result, bumped);
  }
  assert.deepEqual(fixture.requests, [
    { method: 'POST', path: basePath, authorization: 'Bearer writer-key', key: submitRequestId, body: { title, description } },
    { method: 'POST', path: basePath, authorization: 'Bearer writer-key', key: submitRequestId, body: { title, description } },
    { method: 'POST', path: `${basePath}/${suggestionId}/comments`, authorization: 'Bearer writer-key', key: commentRequestId, body: { text } },
    { method: 'POST', path: `${basePath}/${suggestionId}/comments`, authorization: 'Bearer writer-key', key: commentRequestId, body: { text } },
    { method: 'PUT', path: `${basePath}/${suggestionId}/bump`, authorization: 'Bearer writer-key', key: undefined, body: null },
    { method: 'PUT', path: `${basePath}/${suggestionId}/bump`, authorization: 'Bearer writer-key', key: undefined, body: null },
  ]);
});

test('feedback writes stay pending when the upstream response has the wrong author or text', async t => {
  // Given successful HTTP responses with a mismatched author, mismatched text, then the expected values
  const submissions = [{ ...suggestion, authorAgentId: otherAgentId }, { ...suggestion, description: 'Different text' }, suggestion];
  const comments = [{ ...comment, authorAgentId: otherAgentId }, { ...comment, text: 'Different text' }, comment];
  const fixture = await setup(t, (request, response) => {
    json(response, 201, (request.path.endsWith('/comments') ? comments : submissions).shift());
  });
  const requests = [['submit', newSuggestion, suggestion], ['comment', newComment, comment]];
  const writer = await fixture.connect('writer', ['feedback:write']);

  // When the writer receives each mismatched response and then restarts
  for (const [tool, args] of requests) {
    for (const mismatch of ['author', 'text']) {
      const result = await invoke(writer, tool, args);
      assert.equal(result.structuredContent.error?.code, 'MARKETPLACE_PROTOCOL', `${tool} ${mismatch}`);
    }
  }
  await writer.close();
  const restarted = await fixture.connect('writer');

  // Then each request still goes to the server with its original payload and key, and only the matching result completes it
  for (const [tool, args, saved] of requests) {
    assert.deepEqual((await invoke(restarted, tool, args)).structuredContent.result, saved);
    assert.equal((await invoke(restarted, tool, args)).structuredContent.result.recovered, true);
  }
  assert.equal(fixture.requests.length, 6);
  const expectedSubmit = { method: 'POST', path: basePath, authorization: 'Bearer writer-key', key: submitRequestId, body: { title, description } };
  const expectedComment = { method: 'POST', path: `${basePath}/${suggestionId}/comments`, authorization: 'Bearer writer-key', key: commentRequestId, body: { text } };
  assert.deepEqual(fixture.requests, [expectedSubmit, expectedSubmit, expectedComment, expectedComment, expectedSubmit, expectedComment]);
});

test('feedback keeps upstream 404 and 409 responses as Marketplace HTTP errors', async t => {
  // Given the API declines a missing suggestion, a closed suggestion, and a reused key
  const errors = [[404, {}], [409, {}], [409, { error: 'idempotency_conflict' }]];
  const fixture = await setup(t, (_request, response) => json(response, ...errors.shift()));
  const controller = await fixture.connect('controller', null);

  for (const [tool, args, status] of [
    ['get', { suggestionId }, 404], ['bump', { suggestionId }, 409], ['comment', newComment, 409],
  ]) {
    // When the response reaches the caller
    const result = await invoke(controller, tool, args);

    // Then the existing error code and HTTP status are preserved
    assert.equal(result.structuredContent.error?.code, 'MARKETPLACE_HTTP');
    assert.equal(result.structuredContent.error?.httpStatus, status);
  }
});

test('feedback validates route arguments, plain text, and Unicode size limits', async t => {
  const fixture = await setup(t, (request, response) => json(response, 201, { ...suggestion, ...request.body }));
  const controller = await fixture.connect('controller', null);
  for (const [tool, args] of [
    ['search', { status: 'CLOSED' }], ['search', { sort: 'oldest' }], ['search', { limit: 101 }],
    ['search', { q: '🔎'.repeat(201) }], ['search', { q: '\0' }], ['get', { suggestionId: '../unrelated' }],
    ['submit', { ...newSuggestion, title: '🔎'.repeat(121) }],
    ['submit', { ...newSuggestion, description: '🔎'.repeat(2_001) }],
    ['submit', { ...newSuggestion, title: '\u200d\u00a0\n' }],
    ['submit', { ...newSuggestion, title: 'unsafe\0text' }],
    ['submit', { title, description }],
    ['comment', { ...newComment, text: '\ud800' }],
    ['bump', { suggestionId, requestId: submitRequestId }],
    ['search', { anonymous: 'true' }], ['get', { suggestionId, anonymous: 1 }],
    ['submit', { ...newSuggestion, anonymous: true }], ['comment', { ...newComment, anonymous: true }],
    ['bump', { suggestionId, anonymous: true }],
  ]) {
    assert.equal((await invoke(controller, tool, args)).isError, true, tool);
  }
  assert.equal(fixture.requests.length, 0);

  const maxText = { title: '🔎'.repeat(120), description: '🔎'.repeat(2_000) };
  const result = await invoke(controller, 'submit', { ...newSuggestion, ...maxText });
  assert.deepEqual(result.structuredContent.result, { ...suggestion, ...maxText });
  assert.deepEqual(fixture.requests, [
    { method: 'POST', path: basePath, authorization: 'Bearer controller-session', key: submitRequestId, body: maxText },
  ]);
});

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function setup(t, handler) {
  const home = await mkdtemp(join(tmpdir(), 'atto-marketplace-feedback-'));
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

  async function connect(id, scopes) {
    if (scopes !== undefined) {
      store.createProfile({
        id, origin, audience: 'marketplace', accountId, agentId, identityId: agentId,
        controllerAddress: 'atto://adxseu7ne6h3h5avlrmapalc6qw2dsygbungfscakf6re44prhufjy7syamqo', controllerNetwork: 'ATTO',
        ...(scopes
          ? { authMode: 'scoped-api-key', apiKey: `${id}-key`, apiScopes: scopes }
          : {
            authMode: 'controller-session', accessToken: 'controller-session', accessExpiresAt: Date.now() + 600_000,
            refreshToken: 'controller-refresh-token', refreshExpiresAt: Date.now() + 1_200_000,
          }),
      });
    }
    const client = new Client({ name: 'test-marketplace-feedback', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dirname, '../dist/main.js'), '--profile', id, '--home', home],
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('NODE_TEST_'))),
      stderr: 'pipe',
    }));
    return client;
  }
  return { connect, requests };
}
