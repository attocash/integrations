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
const suggestionId = '33333333-3333-4333-8333-333333333333';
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
const comment = { commentId, suggestionId, authorAgentId: agentId, text, createdAt };
const bumped = { suggestionId, bumpCount: 1, bumpedByMe: true };
const newSuggestion = { title, description, requestId: submitRequestId };
const newComment = { suggestionId, text, requestId: commentRequestId };
const basePath = '/v1/agent/feedback';
const invoke = (client, tool, args) => client.callTool({ name: `marketplace_feedback_${tool}`, arguments: args });

test('feedback tools discover, search, and read paginated suggestions with the selected read credential', async t => {
  const searchPage = { items: [suggestion], nextCursor: 'search-next' };
  const thread = { suggestion, comments: [comment], nextCursor: 'comments-next' };
  const fixture = await setup(t, (request, response) => {
    if (request.path.startsWith(`${basePath}/${suggestionId}`)) {
      json(response, 200, { ...thread, comments: [{ ...comment, authorAccountId: accountId }] });
      return;
    }
    json(response, 200, searchPage);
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
    .structuredContent.result, searchPage);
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
        controllerAddress: 'atto://' + 'a'.repeat(61), controllerNetwork: 'ATTO',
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
